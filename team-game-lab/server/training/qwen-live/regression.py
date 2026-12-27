import json,sys
from pathlib import Path
import universal as mod
for game,run,index in [('mine','cell-run',3),('lights','universal-run',1)]:
 path=Path('grid')/run/game
 records=list(map(json.loads,(path/'events.jsonl').open()))
 now=records[2*index]['state']
 before=records[2*index-2]['state']
 last=records[2*index-1]['plan']
 p=mod.Planner(dict(name={'mine':'扫雷','lights':'灭灯'}[game],id=game),dict(id='mlx:lumine2'),'观察规则，完成当前关卡或提高得分。','adaptive:web:check')
 p.progress=[dict(hud=before['hud'])]
 p.control=last['control'];p.task=last['task'];p.evidence=last['evidence']
 now.update(recent=[dict(idle=False,input=now['applied'])],sameFrame=False,stalled=0)
 p.update(str(path/f'{index}.png'),json.dumps(now,ensure_ascii=False),sync=True)
 print(game,p.snapshot,p.control)
