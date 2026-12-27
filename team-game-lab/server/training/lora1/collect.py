import json,math,re,hashlib,collections
from pathlib import Path
from mini_demo import parse_action
def read(path):return list(map(json.loads,path.open()))
frames=Path("frames");frames.mkdir(exist_ok=True)
data=[];seen=set()
def store(p):
 b=Path(p).read_bytes();f=frames/(hashlib.sha256(b).hexdigest()+'.png')
 if not f.exists():f.write_bytes(b)
 return str(f)
def add(game,source,i,frame,after,goal,raw,proof):
 a=parse_action(raw)
 f=store(frame);g=store(after)
 if f==g or f in seen:return
 seen.add(f)
 data.append(dict(game=game,source=source,index=i,frame=f,after=g,goal=goal,action=raw,proof=proof))
def encode(dx,dy,keys):
 return '<|action_start|>'+f'{dx} {dy} 0'+''.join('<|action_sep|>'+(' '+k if k else '') for k in (keys+['']*6)[:6])+'<|action_end|>'
mc=read(Path('../mc-20261226-160342/steps.jsonl'))
for i in [11,56,57,61,62,117,168,177,195,196,199]:
 r,b=mc[i:i+2];a=r['result']['action']
 d=math.dist(list(r['state']['pos'].values()),list(b['state']['pos'].values()))
 if d<.35 or a['keys_33ms']!=[['W']]*6 or r['ack']['ignored'] or any(a['mouse'].values()):continue
 add('mc','mc-20261226-160342',i,r['frame'],b['frame'],'当前目标：'+r['task'].split('当前目标：')[-1],r['result']['raw'],dict(displacement=d))
for name in ['optimized/lights','grid/cell-run/lights','trial/lights','new/lights','grid/results/mine','grid/cell-run/mine','grid/universal-run/mine','trial/mine']:
 folder=Path('../qwen-live')/name
 rows=read(folder/'events.jsonl')
 for i in range((len(rows)-1)//2):
    x,y,z=rows[i*2:i*2+3]
    if 'state' not in z:continue
    x=x['state'];y=y['plan'];z=z['state']
    if not z['applied'] or z['ignored'] or 'BOOM' in z['hud']:continue
    a,b=[int(re.search(r'\d+',h['hud'])[0]) for h in [x,z]]
    game=folder.name
    goal='当前目标：'+y['task']
    if game=='lights':
        if a-b!=1 or '联动' in goal:continue
        keys=[k.removeprefix('Arrow') for k in z['applied']]
        if not keys or keys[-1]!='Space' or len(keys)>3:continue
        slices=[]
        for k in keys:slices.extend([k,''])
        raw=encode(0,0,slices)
    else:
        if b-a!=1 or z['applied']!=['LB']:continue
        dx,dy=[round(n-o) for n,o in zip(z['cursor'],x['cursor'])]
        if not dx and not dy:continue
        goal+=f"。当前指针像素位置{x['cursor']}，窗口大小{x['viewport']}"
        raw=encode(dx,dy,['LB'])
    add(game,name,i,folder/f'{i}.png',folder/f'{i+1}.png',goal,raw,dict(before=a,after=b,applied=z['applied'],cursor=x['cursor'],end=z['cursor']))
for g in set(r['game'] for r in data):
 sub=[r for r in data if r['game']==g];sub[-1]['split']='validation'
for r in data:r.setdefault('split','train')
Path('data.jsonl').write_text(''.join(json.dumps(r,ensure_ascii=False)+'\n' for r in data))
print(collections.Counter((r['game'],r['split']) for r in data))
