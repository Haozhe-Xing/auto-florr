import hashlib,math,re,json,collections,os
from pathlib import Path
from PIL import Image
def digest(data):return hashlib.sha256(data).hexdigest()
def read(p):return [json.loads(line) for line in p.read_text().splitlines() if line.strip()]
def encode(dx,dy,keys):
 return '<|action_start|>'+f'{dx} {dy} 0'+''.join('<|action_sep|>'+(' '+k if k else '') for k in (keys+['']*6)[:6])+'<|action_end|>'
def metric(game,hud):
 label,sign={'coord':('HITS',1),'mine':('SAFE',1),'lights':('LIT',-1),'target':('SCORE',1),'dock':('成功停靠',1)}[game]
 if 'BOOM' in hud:return -100
 return sign*int(re.search(label+r'\s+(\d+)',hud)[1])
def acquire(home,training,parse,guard):
 pool=home/'pool';pool.mkdir(exist_ok=True)
 ledger=pool/'records.jsonl'
 seen=set();rows=[];used=set();new=collections.Counter()
 def store(f):
    b=f.read_bytes()
    if len(b)>3000000:raise ValueError('large frame')
    code=digest(b)
    path=pool/(code+'.png')
    if not path.exists():path.write_bytes(b)
    return code
 def pixels(f):
    with Image.open(f) as im:return digest(im.convert('RGB').tobytes())
 def add(x,f,t):
    if not f.is_file() or not t.is_file():return
    k=pixels(f)
    if k in seen or k==pixels(t):return
    if x.get('action'):parse(x['action'])
    if not x.get('goal') or '<|' in x['goal']:return
    guard()
    x=dict(x,frame=store(f),after=store(t),pixel=k,afterPixel=pixels(t))
    if x['split']=='train' and ({k,x['afterPixel']}&used):return
    seen.add(k)
    if x['split']=='validation':used.update([k,x['afterPixel']])
    rows.append(x);new[(x['game'],x['split'])]+=1
    with ledger.open('a') as out:out.write(json.dumps(x,ensure_ascii=False)+'\n')
 if ledger.exists():
    rows=read(ledger)
    seen.update(x['pixel'] for x in rows)
    for x in rows:
        if x['split']=='validation':used.update([x['pixel'],x['afterPixel']])
 else:
    old=training/'lora1'
    for x in sorted(read(old/'dataset.jsonl'),key=lambda r:r['split']!='validation'):
        add(dict(x,kind='legacy'),old/x['frame'],old/x['after'])
 for path in sorted((training/'qwen-live').rglob('events.jsonl')):
    g=path.parent.name
    if g not in ('lights','mine','coord','dock'):continue
    items=read(path)
    for i in range((len(items)-1)//2):
        a,b,c=items[2*i:2*i+3]
        if 'state' not in a or 'state' not in c or 'plan' not in b:continue
        x,z=a['state'],c['state'];keys=z['applied']
        if not keys or z['ignored'] or z.get('blocked') or x['viewport']!=z['viewport']:continue
        if metric(g,z['hud'])-metric(g,x['hud'])!=1:continue
        task=b['plan'].get('task')
        if not task:continue
        raw=None;split='train';kind='converted'
        if g=='dock' and keys==['drag']:
            kind='trajectory';split='archive'
        elif g in ('mine','coord') and keys==['LB']:
            dx,dy=[round(n-o) for n,o in zip(z['cursor'],x['cursor'])]
            if not dx and not dy:continue
            raw=encode(dx,dy,['LB'])
            task+=f"。当前指针像素位置{x['cursor']}，窗口大小{x['viewport']}"
        elif g=='lights' and keys[-1]=='Space' and len(keys)<=3 and keys.count('Space')==1:
            raw=encode(0,0,[s for k in keys for s in (k.removeprefix('Arrow'),'')])
        else:continue
        proof=dict(before=x['hud'],after=z['hud'],cursor=x['cursor'],end=z['cursor'],applied=keys,control=b['plan'].get('control'))
        add(dict(game=g,source=str(path.relative_to(training)),index=i,goal='当前目标：'+task,action=raw,proof=proof,split=split,kind=kind),path.parent/f'{i}.png',path.parent/f'{i+1}.png')
 for path in sorted((home/'runs').glob('*/capture.jsonl')):
    if path.parent.name.isdigit() and not (path.parent/'capture.ok').exists() and not (path.parent/'report.json').exists():continue
    for x in read(path):
        if not x['accepted']:continue
        add(dict(game=x['game'],source=str(path.relative_to(home)),index=x['step'],goal=x['goal'],action=x['result']['raw'],proof=x['proof'],split='train',kind='native'),path.parent/x['frame'],path.parent/x['after'])
 print('collection',new,'total',collections.Counter((x['game'],x['split']) for x in rows),flush=True)
 return rows
