"""Run built-in Ego Lite games, recording only isolated game pages."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import time
import uuid

import ego_driver as ego


def episode(root, game, steps):
    if game not in ego.LOCAL:
        raise ValueError('Only bundled games are supported')
    name = game+'-'+uuid.uuid4().hex[:12]
    space = 'AutoPlay-trace-'+name
    folder = (root/name).resolve()
    folder.mkdir(parents=True,mode=0o700)
    try:
        with ego.local_page(game) as url:
            cfg = dict(name=game, steps=steps, trace=str(folder), url=url)
            js = f"""
const task = await createTaskSpace({json.dumps(space)});
const engine = await import({json.dumps((ego.ASSETS/'local.mjs').as_uri())});
const result = await engine.play(task.page('p1'),{json.dumps(cfg)});
console.log('WEB_RESULT '+JSON.stringify(result));
"""
            proc = subprocess.run([ego.EGO,'nodejs'], input=js, text=True,
                                  capture_output=True, timeout=240)
        lines = (proc.stdout+'\n'+proc.stderr).splitlines()
        def rows(tag):
            return [json.loads(s[len(tag):]) for s in lines if s.startswith(tag)]
        views, trace, summary = rows('VIEW '), rows('TRACE '), rows(ego.PREFIX)
        if proc.returncode or not views or not summary or len(trace)!=summary[0]['steps']:
            raise RuntimeError(next((s[:180] for s in lines if 'Error' in s),'incomplete episode'))
        payload = dict(episode=name, source='ego-local-policy', viewport=views[0],
                       summary=summary[0], transitions=trace, recorded=int(time.time()))
        (folder/'episode.json').write_text(json.dumps(payload,ensure_ascii=False))
        print(name,summary[0],flush=True)
    finally:
        ego.finish(space,os.environ)


if __name__=='__main__':
    cli = argparse.ArgumentParser()
    cli.add_argument('root',type=Path)
    cli.add_argument('--rounds',type=int,default=1)
    cli.add_argument('--steps',type=int,default=24)
    cli.add_argument('--games',nargs='+',choices=sorted(ego.LOCAL),default=sorted(ego.LOCAL))
    args = cli.parse_args()
    if not (1<=args.rounds<=30 and 1<=args.steps<=100):
        cli.error('Use 1–30 rounds of 1–100 steps')
    os.umask(0o077)
    failures = 0
    for _ in range(args.rounds):
        for game in args.games:
            try:
                episode(args.root,game,args.steps)
            except (RuntimeError,OSError,ValueError,subprocess.TimeoutExpired) as exc:
                print(game,'failed',str(exc)[:200],flush=True)
                failures += 1
    raise SystemExit(int(bool(failures)))
