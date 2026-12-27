from engine import *
import models
def compare(m,p,head,ab,rows,guard,log):
    first=mx.load('adapter.safetensors')
    samples=[dict(r,key=str(i)) for i,r in enumerate(rows) if r['split']=='validation']
    games=[dict(r,key=r['game']) for r in map(json.loads,open('matches.jsonl')) if r['step']==0 and r['arm']=='original']
    path=Path('paired.jsonl')
    done={(r['key'],r['arm']) for r in map(json.loads,path.open())} if path.exists() else set()
    for i,r in enumerate(games+samples):
        arms=['fast','lora','conservative']
        arms=arms[i%3:]+arms[:i%3]
        if i<4:arms.insert(i,'original')
        for arm in arms:
            if (r['key'],arm) in done:continue
            guard()
            if arm=='original':
                st=time.monotonic()
                res=models.decide_mlx([str(Path(r['frame']).resolve())],r['goal'],mode='Instant',temperature=0,max_tokens=48)
                res['sec']=round(time.monotonic()-st,3)
            else:
                m.language_model.lm_head=FastHead(head,{'fast':None,'lora':first,'conservative':ab}[arm])
                res=infer(m,p,r['frame'],r['goal'])
            ref=parse_action(r['action']) if 'action' in r else None
            a=res.get('action')
            exact=ref==a if ref is not None else None
            log('paired',key=r['key'],game=r['game'],frame=r['frame'],goal=r['goal'],arm=arm,result=res,exact=exact,reference=ref)
            print('pair',r['key'],arm,res['sec'],exact,str(a)[:130])
