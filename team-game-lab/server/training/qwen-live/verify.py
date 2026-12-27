import json,sys
from pathlib import Path
from importlib import import_module
q=import_module(sys.argv[1])
q.CACHE=Path("verify-cache")
for i in sys.argv[2:]:
 model=dict(id='mlx:lumine2')
 if i=='mc':
    r=json.loads(open('../mc-20261226-160342/steps.jsonl').readline())
    p=q.Planner(dict(name='Minecraft Java',id='preview'),model,'生存收集木头','agent-v1.2:preview')
    p.profile={'game':'Minecraft Java'}
    p.update(r['frame'],json.dumps(r['state']),sync=True)
 else:
    lines=[json.loads(l) for l in open('trial/mine/events.jsonl')]
    p=q.Planner(dict(name='扫雷',id='mine'),model,'观察规则，完成当前关卡或提高得分。','adaptive:web:test')
    p.update('trial/mine/'+i+'.png',json.dumps(lines[2*int(i)]['state'],ensure_ascii=False),sync=True)
 print(i,p.snapshot,p.evidence,p.control)
