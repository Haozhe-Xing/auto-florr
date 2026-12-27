import json,statistics
from pathlib import Path
p=Path(__file__).resolve().parent
for manifest in (p/'prompts').glob('*.manifest'):
 version=manifest.stem
 files=sorted(manifest.parent.glob(version+'-*.jsonl'))
 assert len(files)>=2
 logs=[list(map(json.loads,x.read_text().splitlines())) for x in files]
 n=len(json.loads(manifest.read_text())['cases'])*2
 assert all(len(rows)==n for rows in logs)
 results=[]
 for rows in logs:
    results.append({arm:{'median':statistics.median(x['sec'] for x in rows if x['arm']==arm),'exact':sum(x['exact'] for x in rows if x['arm']==arm),'count':n//2,'idle':sum(1 for x in rows if x['arm']==arm and x['action'] and not any(x['action']['keys_33ms']) and not any(x['action']['mouse'].values()))} for arm in ['original','candidate']})
 keys=['arm','case','game','raw','action','exact']
 equal=sum(all(all(y[k]==x[k] for k in keys) for y in group) for group in zip(*logs) for x in group[:1])
 out=dict(version=version,identical=equal,total=n,runs=results,decision='research only')
 (p/'prompt-check.json').write_text(json.dumps(out,indent=2))
 print(out)
