"""One Mineflayer controller and local actor per bot. Only game views go to Qwen."""
import argparse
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
import team_vision

def plan(views,previous=None):
    facts={k:{name:(view.get('state') or {}).get(name) for name in
             ('pos','health','food','yaw','pitch','travel')} for k,view in views.items()}
    return team_vision.assignments('minecraft',{k:v['path'] for k,v in views.items()},facts,
            game_context.previous('minecraft') if previous is None else previous,
            '团队安全探索。根据当前地形给本人一个可到达的目的地或观测目标。控制器仅支持移动和观察，不破坏方块。无法执行则等待。')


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
        previous=game_context.previous("minecraft")

        def act(k):
            if roles[k]['task']!='play':
                return 0
            prediction=team_vision.predict(k,views[k]['path'],roles[k])
            action=prediction.get('action') or {}
            first=Path(folder)/(k+'-before.png')
            first.write_bytes(Path(views[k]['path']).read_bytes())
            candidates[k]=(prediction,first)
            # An exploration job has no block edits, chat or inventory interactions.
            keys=[[v for v in group if str(v).lower() in ('w','a','s','d','space','shift','ctrl')]
                  for group in action.get('keys_33ms',[])]
            mouse = action.get('mouse') or {}
            sent=bots[k].apply(dict(keys_33ms=keys,mouse={a:mouse.get(a,0) for a in ('dx','dy')}))
            inputs[k]+=len(sent)
            return len(sent)
        def safe_act(k):
            try:
                return act(k)
            except Exception as exc:
                return type(exc).__name__
        views=team_runtime.parallel(slots,capture)
        for _ in range(steps):
            candidates={}
            roles=plan(views,previous)
            receipts=team_runtime.parallel(slots,safe_act)
            previous=[dict(roles=roles,inputs=receipts)]
            team_vision.log(dict(game='minecraft',roles=roles,inputs=receipts))
            views=team_runtime.parallel(slots,capture)
            for k,(r,first) in candidates.items():
                if receipts[k]==0:
                    team_vision.review_sample('minecraft',k,roles[k],r,first,views[k]['path'],False)
        final = views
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
