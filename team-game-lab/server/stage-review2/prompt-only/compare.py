import os,sys,json,hashlib,ast,time,tempfile,urllib.request
from pathlib import Path
sys.path.append('/Applications/AutoPlay.app/Contents/Resources')
import team_plan as t,original
def stripped(f):
 m=ast.parse(Path(f).read_text())
 for node in m.body:
    if isinstance(node,ast.Assign) and getattr(node.targets[0],'id','')=='LIVE_PROMPT':node.value=ast.Constant('')
 return ast.dump(m)
assert stripped('original.py')==stripped('team_plan.py')
s=json.load(urllib.request.urlopen('http://127.0.0.1:8791/api/state'))['background']['florr']
d=next(Path(tempfile.gettempdir()).glob('team-ego-*/0-A.png')).parent
frames={}
for k in 'AB':
 f=Path(k+'.png')
 f.write_bytes((d/('0-'+k+'.png')).read_bytes())
 frames[k]=str(f)
history={'game':'florr','recent':[]}
guide=t.training_guide()
evidence=dict(time=time.time(),model=t.qwen.MODEL,frames={k:hashlib.sha256(Path(v).read_bytes()).hexdigest() for k,v in frames.items()},guide=guide,history=history,live=s['states'])
print(s['states'],t.qwen.MODEL)
for label,module in [('new',t),('old',original)]:
 result=module.live_decision(frames,guide,history)
 print(label,result,flush=True)
 evidence[label]=result
 Path('result.json').write_text(json.dumps(evidence,ensure_ascii=False,indent=2))
