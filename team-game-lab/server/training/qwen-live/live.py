import sys,json,time,os,uuid,importlib,traceback
from pathlib import Path
m=importlib.import_module(sys.argv[1])
sys.modules['qwen_planner']=m
import web_agent as w
base=Path(sys.argv[2]).resolve();base.mkdir(exist_ok=True)
def log(**kw):
 with (folder/'events.jsonl').open('a') as f:f.write(json.dumps(kw,ensure_ascii=False)+'\n')
ask=m.ask
def record(prompt,frame):
 t=time.time();a=ask(prompt,frame);log(plan=a,sec=round(time.time()-t,2));return a
m.ask=record
step=w.browser_step
def capture(space,req,env):
 s=step(space,req,env)
 log(state=s)
 print('HUD',s['hud'][:95].replace('\n',' '),flush=True)
 return s
w.browser_step=capture
for key in sys.argv[3:]:
 folder=base/key; folder.mkdir(exist_ok=True)
 space='AutoPlay-'+uuid.uuid4().hex
 try:
  game=dict(id=key,name=dict(coord='坐标校准',dock='拖拽停靠',lights='灭灯',mine='扫雷',target='精准点击')[key])
  with w.ego.local_page(key) as url:
   result=w.play(game,url,5 if key=='mine' else 3,'',space,os.environ.copy(),folder)
   log(summary=result); print(result)
 except Exception:traceback.print_exc()
 finally:w.ego.finish(space,os.environ.copy())
