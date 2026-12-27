"""Live visual turns. Qwen assigns tasks, the owning actor supplies each input."""
from pathlib import Path

import florr_status
import team_hunt
import team_motion
import team_runtime


def button(path, task):
    import cv2
    state = florr_status.classify(path)
    if task=='ack' and state in ('offline','lost'):
        color = ((150,95,45),(255,190,155))
    elif task=='enter' and state=='lobby':
        color = ((30,155,55),(145,245,160))
    else:
        return None
    img = cv2.imread(str(path))
    h,w = img.shape[:2]
    regions = cv2.connectedComponentsWithStats(cv2.inRange(img,*color))[2][1:]
    candidates = [(int(x+rw//2),int(y+rh//2),int(rw),int(rh))
                  for x,y,rw,rh,area in regions if 55<=rw<=210 and 18<=rh<=70
                  and area>.45*rw*rh and abs(x+rw/2-w/2)<w*.08 and .5*h<y+rh/2<.63*h]
    return candidates[0] if len(candidates)==1 else None


def click_point(action, box, scale=2, scale_y=None):
    if not isinstance(action,dict):
        return None
    slices = action.get('keys_33ms') or []
    if not all(isinstance(part,list) for part in slices):
        return None
    keys = {str(key).upper() for part in slices for key in part}
    mouse = action.get('mouse') or {}
    if keys!={'LB'} or mouse.get('wheel'):
        return None
    dx,dy = mouse.get('dx',0),mouse.get('dy',0)
    x,y,w,h = box
    if type(dx)==type(dy)==int:
        point = (x+round(dx/scale),y+round(dy/(scale_y or scale)))
        if still_inside(point,box):
            return point


def still_inside(point, box):
    if not box:
        return False
    x,y,w,h = box
    return abs(point[0]-x)<w/2-2 and abs(point[1]-y)<h/2-2


def propose(k, path, task, box, scope):
    import cv2
    x,y,_,_ = box
    w,h = {'panel':(225,130),'close':(160,90),'wide':(450,265)}[scope]
    image = cv2.imread(str(path))[y-h:y+h,x-w:x+w]
    focus = Path(path).with_suffix('.focus.png')
    if not cv2.imwrite(str(focus),cv2.resize(image,(900,520))):
        raise OSError('无法保存按钮视图')
    goal = '关闭断线提示，点击确定' if task=='ack' else '进入游客训练场，点击开始'
    result = team_runtime.infer(k,focus,goal+'。光标在视图中心的目标按钮上。现在请按下鼠标左键 LB。',adaptive=True)
    return click_point(result.get('action'),box,450/w,260/h)


def turn(live, frames, plan, capture, click, move):
    roles = plan['roles']
    tasks = {k:r['task'] for k,r in roles.items()}
    live.strategy = plan['strategy']
    live.phase = 'Qwen · '+plan['brief'][:48]
    results = {}
    for k,task in tasks.items():
        text = roles[k]['text'][:48]
        live.feedback[k] = 'Qwen · '+text+' · '+dict(ack='确认断线',enter='重新进入',wait='观察',play='战斗')[task]
        if task in ('ack','enter'):
            results[k] = '等待画面确认'
    if results:
        boxes = {k:button(frames[k],tasks[k]) for k in results}
        candidates = [k for k,b in boxes.items() if b]
        if candidates:
            live.phase = 'Lumine2 · '+','.join(candidates)+' 处理提示'
            points = team_runtime.parallel(candidates,lambda k:propose(
                k,frames[k],tasks[k],boxes[k],roles[k].get('focus','panel')))
            fresh = capture()
            valid = {}
            for k,point in points.items():
                live.stats[k]['calls'] += 1
                results[k] = ('未输出有效点击' if not point else '画面变化，未操作') + ' '+roles[k].get('focus','panel')
                if point and still_inside(point,button(fresh[k],tasks[k])) and (
                        tasks[k]!='ack' or florr_status.panel_bytes(fresh[k])==florr_status.panel_bytes(frames[k])):
                    valid[k] = point
            if valid:
                click(valid)
                for k in valid:
                    results[k] = '已点击，下一帧核实'
        for k,msg in results.items():
            live.feedback[k] += ' · '+msg
    elif plan['strategy']!='hold' and all(t=='play' for t in tasks.values()):
        def playable(images):
            return all(florr_status.classify(p)=='playing' for p in images.values())
        if playable(frames):
            _,_,_,goals = team_hunt.group_goals(frames,cooperate=plan['strategy']=='hunt')
            live.phase += ' · Lumine2'
            commands = team_runtime.parallel(goals,lambda k:team_hunt.suggest(
                k,frames[k],goals[k],live.stats[k]['calls']%2)) if goals else {}
            for k in commands:
                live.stats[k]['calls'] += 1
            fresh = capture()
            if playable(fresh):
                views,_,_,current = team_hunt.group_goals(fresh,cooperate=plan['strategy']=='hunt')
                actions = dict.fromkeys(tasks,'wait')
                for k,cmd in commands.items():
                    if cmd and k in current and team_motion.approaching((cmd['dx'],cmd['dy']),current[k]):
                        actions[k] = cmd
                move(actions,{k:v['size'] for k,v in views.items()})
                results = {k:'移动攻击' if a!='wait' else '原地攻击' for k,a in actions.items()}
    return dict(game='florr',strategy=plan['strategy'],roles=tasks,reason=plan['brief'][:48],
                inputs=results,score={k:live.stats[k].get('xp') for k in tasks})
