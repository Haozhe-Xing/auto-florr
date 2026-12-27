from bindings import *
import desktop_play as d,threading,traceback
from PIL import Image,ImageDraw
from audit import audit
q.CACHE=ROOT/'plans'
q.CACHE.mkdir(exist_ok=True)
d.models.ACT='http://127.0.0.1:8909/act'
model=d.models.get('mlx:lumine2')
goal='从零开始独立通关 Minecraft 原版生存，击败末影龙。'
p=q.Planner(dict(id='mc-survival',name='Minecraft Java 26.1'),model,goal,'agent-v1.2:survival')
def refresh(frame,feedback):
    try:generate(frame,feedback)
    except Exception as e:log('errors',mapping=str(e))
def frame(b):
    path=ROOT/'current.png'
    v=b.render_view(path)
    s=v['state']
    if v['mode']!='offscreen' or not s.get('ui'):raise RuntimeError(str(v.get('reason'))+' no HUD')
    u=s['ui']
    im=Image.open(path).convert('RGB')
    draw=ImageDraw.Draw(im)
    if u['open']:draw.rectangle((42,6,598,340),'#232323')
    draw.text((50,330),f"HP {s['health']} Food {s['food']}  "+str(u.get('held') if u['open'] else s.get('selected')),stroke_width=1,stroke_fill='black')
    for j,a in enumerate(u['slots']):
        x,y=(a['x'],a['y']) if u['open'] else (50+j*60,302)
        draw.rectangle((x,y,x+58,y+(41 if u['open'] else 23)),'#333333',outline='yellow' if not u['open'] and j==u['selected'] else 'gray')
        draw.text((x+2,y+1),str(a['i'] if u['open'] else j+1)+' '+a['t'][:7]+'\n'+a['t'][7:17],font_size=9)
    if u['open']:draw.ellipse((u['x']-3,u['y']-3,u['x']+3,u['y']+3),fill='white')
    im.save(path)
    return str(ROOT/store_frame(path.read_bytes(),'png')),{k:v for k,v in s.items() if k not in ['blocks','entities']}
def play(b):
    recent=[];last=remap=0;prev=None
    while True:
        import urllib.request
        with urllib.request.urlopen('http://127.0.0.1:8791/api/state',timeout=10) as response:
            if json.load(response).get('running'):
                time.sleep(5)
                continue
        f,s=frame(b)
        m=json.loads((ROOT/'map.json').read_text())
        p.update(f,json.dumps(dict(s,recent=recent[-4:],bindings=m),ensure_ascii=False))
        ver,task=p.snapshot
        if not ver:time.sleep(4);continue
        frames=[f];h=[]
        if prev and prev[0]==ver and prev[1]!=f and prev[2]:
            frames.insert(0,prev[1]);h.append(prev[2])
        result=d.decide_with_retry(model,frames,task,h,max_tokens=96,instant=True)
        a=result.get('action') or {}
        ack=b._request(dict(type='input',map=m,action=a),timeout=12)
        log('steps',frame=f,state=s,version=ver,task=task,context=frames,history=h,result=result,ack=ack,bindings=m)
        if ack.get('type')!='inputResult':raise RuntimeError(str(ack)[:200])
        prev=(ver,f,result.get('raw') if not ack['idle'] and not ack['ignored'] else None)
        row=dict(idle=ack['idle'],input=[k for sl in a.get('keys_33ms',[]) for k in sl],mouse=a.get('mouse'),cursor=s.get('cursor'),ignored=ack['ignored'],frame=f,version=ver)
        recent=(recent+[row])[-80:]
        missing=set(ack['ignored'])-{'outside'}
        if missing and time.time()-remap>300:
            threading.Thread(target=refresh,args=(f,f'当前{m} 未识别{missing}。LB左键 MB中键 RB右键。'),daemon=True).start()
            remap=time.time()
while True:
    b=None
    try:
        b=d.mc_controller.start('127.0.0.1',25641,PLAYER)
        play(b)
    except Exception:
        traceback.print_exc()
    finally:
        if b:b.stop()
    time.sleep(15)
