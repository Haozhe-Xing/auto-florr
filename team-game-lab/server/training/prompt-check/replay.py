import json,time,sys
from pathlib import Path
import qwen_planner as q,models
q.CACHE=Path('guides')
samples=[('Minecraft Java','从零生存并击败末影龙',Path('../mc-20261226-160342/initial.png')),('2048','争取更高分','wf-2048-01'),('俄罗斯方块','尽可能多消行','wf-tetris-02'),('Shell Shockers','在对局中提高得分','fps-ingame-01')]
for i,(game,goal,src) in enumerate(samples):
 try:
    frame=str((Path('../../lumine2/runs')/src/'frame-03.png' if i else src).resolve())
    p=q.Planner(dict(id=str(i),name=game),dict(id='mlx:lumine2'),goal,'adaptive:window:test' if i else 'agent-v1.2:test')
    for j in range(2):
        data=dict(stalled=3*j,sameFrame=bool(j),recent=[dict(idle=True,input=[])]*3 if j else [])
        t=time.time()
        p.update(frame,json.dumps(data),sync=True)
        print(game,j,p.snapshot,round(time.time()-t,1))
        if not p.version:break
        if j==0:
            r=models.decide_mlx([frame],p.current,mode='Instant',temperature=1)
            print('Lumine',str(r['action'])[:150])
        with open('report.jsonl','a') as f:
            f.write(json.dumps(dict(game=game,turn=j,frame=frame,profile=p.profile,task=p.task,evidence=p.evidence,mission=p.mission,action=r if not j else None),ensure_ascii=False)+'\n')
 except Exception as e:print(type(e).__name__,str(e)[:150])
