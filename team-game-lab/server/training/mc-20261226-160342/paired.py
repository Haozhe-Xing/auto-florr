import json,models
rows=list(map(json.loads,open('steps.jsonl')))
with open('checks/paired.jsonl','w') as f:
 for j,i in enumerate([12,58,69,118,196,207]):
    r=rows[i-1]
    for n in ([1,2] if j%2==0 else [2,1]):
        res=models.decide_mlx(r['context'][-n:],r['task'],r['history'] if n==2 else [],max_tokens=96,mode='Instant',temperature=1.)
        a=res['action']
        idle=not any(a['keys_33ms']) and not any(a['mouse'].values())
        print(i,n,idle,res['inferSec'])
        f.write(json.dumps(dict(step=i,frames=n,idle=idle,result=res),ensure_ascii=False)+'\n');f.flush()
