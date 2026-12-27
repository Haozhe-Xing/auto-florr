"""Offline metrics, never count an arbitrary mouse movement as a click."""
import csv
import json
from pathlib import Path
import statistics


def keys(action):
    return {key for part in action['keys_33ms'] for key in part}


def measure(row):
    ref,act = row['reference'],row['predicted']
    if not act:
        return dict(invalid=1,idle=0,match=0,direction=0)
    x,y = (act['mouse'][k] for k in ('dx','dy'))
    u,v = (ref['mouse'][k] for k in ('dx','dy'))
    idle = not keys(act) and not (x or y or act['mouse']['wheel'])
    direction = x*u+y*v>0 and (x*u+y*v)**2 >= .5*(x*x+y*y)*(u*u+v*v)
    if 'LB' in keys(ref):
        # Count only gestures of the right type near the reference endpoint.
        hit = keys(act)=={'LB'} and (x-u)**2+(y-v)**2 <= 20**2 and not act['mouse']['wheel']
        if row['game']=='dock':
            hit = hit and all('LB' in group for group in act['keys_33ms'])
    else:
        hit = keys(act)==keys(ref) and not (x or y or act['mouse']['wheel'])
    return dict(invalid=0,idle=int(idle),match=int(hit),direction=int(direction))


def report(folder):
    cohort = None
    for path in sorted(folder.glob('[468]-*.jsonl')):
        rows = [json.loads(line) for line in path.read_text().splitlines()]
        if len(rows)!=13:
            continue
        frames = [(r['frame'],r['reference']) for r in rows]
        if cohort is None:
            cohort = frames
        if frames!=cohort:
            raise ValueError('Mismatched evaluation sets')
        scores = [measure(r) for r in rows]
        yield dict(model=path.stem,frames=len(rows),**{k:sum(s[k] for s in scores) for k in scores[0]},
                   exact=sum(r['predicted']==r['reference'] for r in rows),
                   median_sec=round(statistics.median(r['seconds'] for r in rows),3),
                   peak_GiB=max(r['mlx_peak'] for r in rows),
                   min_available_pct=min(r['available_pct'] for r in rows),
                   max_swap_MiB=max(r['swap_mib'] for r in rows),
                   min_disk_GiB=min(r['disk'] for r in rows))


if __name__=='__main__':
    result=list(report(Path.cwd()))
    if not result:
        raise SystemExit('No complete runs')
    with open('metrics.csv','w',newline='') as output:
        writer = csv.DictWriter(output,fieldnames=list(result[0]))
        writer.writeheader()
        writer.writerows(result)
    print(Path('metrics.csv').read_text())
