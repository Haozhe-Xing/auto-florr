"""One Mineflayer controller and local actor per bot. Only game views go to Qwen."""
import argparse
import base64
from contextlib import ExitStack
import json
import os
from pathlib import Path
import signal
import tempfile

import game_context
import mc_controller
import qwen_planner as qwen
import team_runtime

TASKS = {'climb':'Move forward and jump over the step in Minecraft. Hold W and Space.',
         'explore':'Explore Minecraft. Hold W to walk forward on safe terrain. Avoid drops and lava.',
         'follow':'在视野内寻找同伴并靠近，保持适当距离，避免碰撞。',
         'survey':'Minecraft 第一人称视角。请水平移动鼠标一大段距离，观察侧面的地形，禁止点击。',
         'hold':'原地等待'}


def plan(views):
    if os.getenv('AUTOPLAY_QWEN')=='0':
        raise RuntimeError('MC 团队规划需要 Qwen')
    content = [dict(type='text',text='Minecraft 团队安全探索。最近几轮的本局反馈：'+
                    json.dumps(game_context.previous('minecraft'),ensure_ascii=False))]
    for slot,view in views.items():
        state = view.get('state') or {}
        observation = {k:state.get(k) for k in ('pos','health','food','yaw','pitch')}
        image = base64.b64encode(Path(view['path']).read_bytes()).decode()
        content.extend([dict(type='text',text=slot+' '+view['mode']+' '+json.dumps(observation)),
                        dict(type='image_url',image_url=dict(url='data:image/png;base64,'+image))])
    schema = dict(type='object',properties={k:dict(type='string',enum=list(TASKS)) for k in views},
                  required=list(views),additionalProperties=False)
    roles = qwen.send_plan(dict(model=qwen.MODEL,temperature=.1,stream=False,max_tokens=160,
        enable_thinking=False,response_format=dict(type='json_schema',
        json_schema=dict(name='mc_roles',strict=True,schema=schema)),messages=[
        dict(role='system',content='仅统筹本局 Minecraft。为每名角色分配 explore 平地探索、climb 跳上一格可通行的台阶、follow 跟随、'
             'survey 观察或 hold 等待。前方是安全的一格高土块或草方块且上方有空间时选 climb。单人不选 follow。历史 inputs 为实际操作次数，若为零说明该任务没有产生动作。根据最新画面调整选择，避免重复无效的观察任务。看不清或有危险时观察或等待。只输出任务。'),
        dict(role='user',content=content)]))
    if (not isinstance(roles,dict) or roles.keys()!=views.keys() or
            any(not isinstance(v,str) or v not in TASKS for v in roles.values())):
        raise ValueError('MC 团队计划无效')
    return roles


def run(count,steps,port):
    if not 1<=count<=6 or not 1<=steps<=100 or not 1<=port<=65535:
        raise ValueError('MC 任务参数无效')
    slots='ABCDEF'[:count]
    compact = (Path.home()/'.dsh/team-game/mc-4bit').is_file()
    with team_runtime.session(slots, compact=compact) as workers, tempfile.TemporaryDirectory() as folder, ExitStack() as stack:
        bots = {}
        for k in slots:
            bot=mc_controller.start('127.0.0.1',port,'AutoTeam_'+k)
            stack.callback(bot.stop)
            bots[k]=bot
        inputs = dict.fromkeys(slots,0)
        def capture(k):
            return bots[k].render_view(Path(folder)/(k+'.png'))
        roles = plan(team_runtime.parallel(slots,capture))

        def act(k):
            if roles[k]=='hold':
                return
            view = capture(k)
            task = roles[k]
            prediction = team_runtime.infer(k,view['path'],TASKS[task],adaptive=task!='climb')
            action=prediction.get('action') or {}
            # An exploration job has no block edits, chat or inventory interactions.
            keys=[[v for v in group if str(v).lower() in ('w','a','s','d','space','shift','ctrl')]
                  for group in action.get('keys_33ms',[])]
            mouse = action.get('mouse') or {}
            sent=bots[k].apply(dict(keys_33ms=keys,mouse={a:mouse.get(a,0) for a in ('dx','dy')}))
            inputs[k]+=len(sent)
        for _ in range(steps):
            team_runtime.parallel(slots,act)
        final = team_runtime.parallel(slots,capture)
        travel=[round((final[k].get('state') or {}).get('travel',0),1) for k in slots]
        return dict(game='minecraft',precision='4bit' if compact else 'default',workers=workers,roles=roles,inputs=sum(inputs.values()),
                    perRole=inputs,scoreLabel='移动距离',score=' / '.join(map(str,travel)))


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('--roles',type=int,required=True)
    parser.add_argument('--steps',type=int,required=True)
    parser.add_argument('--port',type=int,required=True)
    args=parser.parse_args()
    def stop(*_):
        raise SystemExit(0)
    signal.signal(signal.SIGTERM,stop)
    try:
        print('WEB_RESULT '+json.dumps(run(args.roles,args.steps,args.port)))
    except Exception as exc:
        print('[error]',str(exc)[:150])
        raise SystemExit(1)
