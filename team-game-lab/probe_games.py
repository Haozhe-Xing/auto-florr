"""Run Lumine2 on recorded game frames, without sending predictions to the browser."""
import argparse
import json
from pathlib import Path
import time

import team_runtime
from team_web import GOALS


def instruction(game, cursor, action):
    if 'drag' in action:
        return GOALS[game]+'。从飞船中心按住左键拖到港口。'
    if 'click' in action:
        return GOALS[game]+f'。当前光标位于 {cursor}，移动并单击一次。'
    return GOALS[game]+'。只按一次键。'


def samples(path):
    data = json.loads(path.read_text())
    game = data['summary']['game']
    cursor = [n//2 for n in data['viewport']]
    for row in data['transitions']:
        action = row['action']
        if not action:
            continue
        yield row, instruction(game,cursor,action), cursor
        cursor = action.get('click',cursor)


def probe(root, limit):
    with team_runtime.session('P') as workers, (root/'predictions.jsonl').open('x') as output:
        print('Local actor',workers,flush=True)
        for game in sorted(GOALS):
            paths = list(root.glob(game+'-*/episode.json'))
            if not paths:
                continue
            first = min(paths,key=lambda p:p.stat().st_mtime)
            for row,prompt,_ in list(samples(first))[:limit]:
                frame = first.parent/(str(row['step'])+'.png')
                start = time.monotonic()
                pred = team_runtime.infer('P',frame,prompt)
                action = pred.get('action') or {}
                mouse = action.get('mouse') or {}
                idle = not any(action.get('keys_33ms',[])) and not any(mouse.get(k) for k in ('dx','dy','wheel'))
                record = dict(frame=str(frame.relative_to(root)),game=game,prompt=prompt,
                              executed=False,mode='Instant',seconds=round(time.monotonic()-start,3),
                              mouse=mouse,keys=action.get('keys_33ms'),idle=idle if action else None,
                              error=pred.get('parseError'))
                output.write(json.dumps(record,ensure_ascii=False)+'\n')
                output.flush()
                print(game,row['step'],record['idle'],record['seconds'],flush=True)


if __name__=='__main__':
    cli = argparse.ArgumentParser()
    cli.add_argument('root',type=Path)
    cli.add_argument('--limit',type=int,default=3)
    args = cli.parse_args()
    probe(args.root.resolve(),args.limit)
