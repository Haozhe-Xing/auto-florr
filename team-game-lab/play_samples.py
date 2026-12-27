"""Record on-policy attempts separately from the scripted demonstrations."""
import argparse
import json
import os
from pathlib import Path
import uuid

import ego_driver as ego
import team_runtime
import team_web as web


def play(root, game, steps):
    if game not in ego.LOCAL:
        raise ValueError(game)
    name = game+'-'+uuid.uuid4().hex[:12]
    folder = (root/'live'/name).resolve()
    folder.mkdir(parents=True, mode=0o700)
    space = 'AutoPlay-live-'+name
    try:
        with ego.local_page(game) as url, (folder/'attempts.jsonl').open('x') as log:
            data = dict(game=game,spaces={'P':space},url=url,start=True,cursors={},commands={},
                        frames={'P':str(folder/'0.png')},module=(ego.ASSETS/'local.mjs').as_uri())
            state = web.turn(data)['P']
            for i in range(steps):
                if state['done']:
                    break
                prompt = web.GOALS[game]+'。只执行一步。当前鼠标位置'+str(state['cursor'])
                result = team_runtime.infer('P',data['frames']['P'],prompt,adaptive=True)
                action = result.get('action') or {}
                cmd = web.command(game,result)
                data.update(start=False,commands={'P':cmd},cursors={'P':state['cursor']},
                            frames={'P':str(folder/f'{i+1}.png')})
                post = web.turn(data)['P']
                row = dict(game=game,step=i,mode='Adaptive Thinking',prompt=prompt,
                           frame=f'{i}.png',next_frame=f'{i+1}.png',before=state,after=post,
                           mouse=action.get('mouse'),keys=action.get('keys_33ms'),command=cmd,
                           error=result.get('parseError'),sent=post['sent'])
                log.write(json.dumps(row,ensure_ascii=False)+'\n')
                log.flush()
                print(game,i,cmd,post['sent'],state['score'],post['score'],flush=True)
                state = post
    finally:
        ego.finish(space,os.environ)


if __name__=='__main__':
    cli = argparse.ArgumentParser()
    cli.add_argument('root',type=Path)
    cli.add_argument('--steps',type=int,default=2)
    args = cli.parse_args()
    if not 1<=args.steps<=100:
        cli.error('Use 1–100 steps')
    os.umask(0o077)
    with team_runtime.session('P'):
        for game in sorted(ego.LOCAL):
            play(args.root,game,args.steps)
