import qwen_planner as q,json,time,record
from pathlib import Path
q.CACHE=Path('checks/guides')
q.CACHE.mkdir(exist_ok=True)
record.ROOT=Path('checks')
rows=list(map(json.loads,open('steps.jsonl')))
p=q.Planner(dict(id='test',name='Minecraft Java 26.1'),dict(id='mlx:lumine2'),'从零开始独立通关 Minecraft 原版生存，击败末影龙。','agent-v1.2:survival')
orig=q.ask
def ask(prompt,frame):
 t=time.time()
 res=orig(prompt,frame)
 record.log('requests',elapsed=time.time()-t,guide='攻略摘要' in prompt,response=res)
 print(round(time.time()-t,1),'guide=', '攻略摘要' in prompt, res)
 return res
q.ask=ask
for n in [0,-1,-1]:
 r=rows[n]
 recent=[] if not n else [dict(idle=x['ack']['idle'],input=sum(x['result']['action']['keys_33ms'],[]),mouse=x['result']['action']['mouse'],cursor=x['state']['cursor']) for x in rows[-5:-1]]
 p.update(r['frame'],json.dumps(dict(r['state'],recent=recent,bindings=r['bindings']),ensure_ascii=False),sync=True)
 if not p.version:break
print('hits', [h[:90] for h in (p.profile or {}).get('hits',[])])
