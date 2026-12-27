import json,time,models,statistics,collections,itertools
rows=list(map(json.loads,open('steps.jsonl')))
pct=lambda l:round(100*sum(l)/len(l),1)
def empty(a):
 return bool(a) and not any(a.get('keys_33ms',[])) and not any((a.get('mouse') or {}).values())
def stats(rr):
 a=[r['result']['action'] for r in rr];t=sorted(r['result']['inferSec'] for r in rr)
 print(dict(count=len(rr),empty=sum(map(empty,a)),null=a.count(None),emptyPct=pct(list(map(empty,a))),mean=round(statistics.mean(t),2),median=statistics.median(t),p95=t[int(len(t)*.95)],totalSec=round(sum(t),1)))
stats(rows)
print('ack idle',sum(r['ack']['idle'] for r in rows),'ignored',sum(bool(r['ack']['ignored']) for r in rows),'frames',len(set(r['frame'] for r in rows)), 'maxIdle',max(len(list(g)) for k,g in itertools.groupby(rows,key=lambda r:r['ack']['idle']) if k))
print('interval',statistics.median(b['ts']-a['ts'] for a,b in zip(rows,rows[1:])), 'inventory',sum(bool(r['state']['inventory']) for r in rows))
print('effects',collections.Counter(k for r in rows for k in set(k for a in r['ack']['applied'] for k in a if k!='i')))
for n in [1,2]:
 rr=[r for r in rows if len(r['context'])==n]
 if rr:print(n);stats(rr)
print('unchanged',sum(r['frame']==s['frame'] for r,s in zip(rows,rows[1:])))
print('ack mismatches',sum(empty(r['result']['action'])!=r['ack']['idle'] for r in rows))
print('runs',len(set(r['version'] for r in rows)))
out=[]
with open('checks/replay.jsonl','w') as f:
 for i in [round(k*(len(rows)-1)/7) for k in range(8)]:
    r=rows[i]
    res=models.decide_mlx(r['context'],r['task'],r['history'],max_tokens=96,mode='Instant',temperature=1.)
    row=dict(step=i+1,result=res,originalIdle=r['ack']['idle'])
    print(i+1,empty(res['action']),r['ack']['idle'],res['inferSec'])
    f.write(json.dumps(row,ensure_ascii=False)+'\n');f.flush();out.append(row)
stats(out)
