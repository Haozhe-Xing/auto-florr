from pathlib import Path
import sys,os,time,hashlib,json,shutil,collections,random
from watch import state,home,write
import main as m
from harvest import acquire,read
from advise import propose,InvalidProposal
from engine import mx,FastHead
runroot=home/'runs'
def pool():
 return acquire(home,m.training,m.parse_action,m.guard)
def count(rows):
 return collections.Counter(x['game'] for x in rows if x['split']=='train')
def replay_pending():
 for p in sorted(runroot.glob('[0-9]*/report.json')):
    n=p.parent.name
    if not any(json.loads(f.read_text())['matched']==json.loads(f.read_text())['total'] and (f.parent/'lora.safetensors').is_file() and hashlib.sha256((f.parent/'lora.safetensors').read_bytes()).digest()==hashlib.sha256((p.parent/'lora.safetensors').read_bytes()).digest() for f in runroot.glob('replay-'+n+'-*/match.json')):
        return n
def compact():
 for f in runroot.glob('replay-*/match.json'):
    orig=runroot/f.parent.name.split('-')[1]
    for name in ['manifest.json','validation.json','lora.safetensors']:
        a,b=orig/name,f.parent/name
        if a.exists() and b.exists() and not a.samefile(b) and a.read_bytes()==b.read_bytes():
            t=b.with_suffix('.dedup')
            t.unlink(missing_ok=True)
            os.link(a,t);os.replace(t,b)
def snapshot(folder):
 files=[*Path(__file__).parent.glob('*.py'),*home.glob('*.py'),m.training/'lora1/engine.py',m.root/'app/ego/adaptive.mjs',*list((m.root/'app/ego/games-local').glob('*.html'))]
 return {str(f.relative_to(m.root)):hashlib.sha256(f.read_bytes()).hexdigest() for f in files}
def diversify(model,processor,frame,goal):
    import engine
    nonce=int.from_bytes(hashlib.sha256((str(Path.cwd().parent.name)+str(frame)+goal).encode()).digest()[:4],'little')
    return sampled(model,processor,frame,goal,nonce)
def sampled(model,processor,frame,goal,nonce):
    import engine
    mx.random.seed(nonce)
    started=time.monotonic()
    temp=(0.85,1.0)[nonce%2]
    out=engine.generate(model,processor,engine.prompt(goal),[engine.image(frame)],temperature=temp,top_p=0.98,max_tokens=48,verbose=False)
    try:a=engine.parse_action(out.text)
    except ValueError:a=None
    return dict(raw=out.text,action=a,sec=round(time.monotonic()-started,3),nonce=nonce,temperature=temp,top_p=0.98)
def collapse(folder):
    # Hard-link only byte-identical capture frames inside this batch.
    seen={}
    for f in folder.rglob('*.png'):
        sha=hashlib.sha256(f.read_bytes()).digest()
        if sha in seen and not f.samefile(seen[sha]):
            t=f.with_suffix('.dedup')
            t.unlink(missing_ok=True)
            os.link(seen[sha],t);os.replace(t,f)
        else:seen[sha]=f
def gather(folder,rows,seed):
 os.chdir(folder)
 state('agent',run=folder.name)
 cfg=propose(home,folder,rows,seed)
 state('prompts',run=folder.name,games=cfg['priority'])
 recent=[json.loads(x.read_text())['feedback']['params']['priority'] for x in sorted(runroot.glob('sample-*/report.json'))[-2:]]
 if len(recent)==2:
    missing=sorted((set(m.play.goals)&set(count(rows)))-set(recent[0])-set(recent[1]))
    if missing and missing[0] not in cfg['priority']:
        cfg=dict(cfg,priority=[cfg['priority'][0],missing[0]])
 write(folder/'coverage.json',dict(recent=recent,selection=cfg['priority']))
 prefixes=m.prefixes(cfg,m.select(rows))
 for g in cfg['priority']:
    text=json.loads((folder/(g+'.response.json')).read_text())['prefix']
    prefixes[g]=m.q.clean(text,96)+'\n' if len(text)<=96 else ''
 write(folder/'prefix.json',prefixes)
 files=snapshot(folder)
 write(folder/'sources.json',files)
 archive=home/'sources'
 archive.mkdir(exist_ok=True)
 for name,sha in files.items():
    dest=archive/sha
    if not dest.exists():
        data=(m.root/name).read_bytes()
        if hashlib.sha256(data).hexdigest()!=sha:raise RuntimeError('source changed')
        tmp=dest.with_suffix('.tmp')
        tmp.write_bytes(data);tmp.replace(dest)
 m.guard()
 model,processor=m.base()
 path=m.training/'lora1/conservative.safetensors'
 ab=mx.load(str(path)) if seed%2 and path.is_file() else None
 write(folder/'policy.json',dict(seed=seed,adapter=hashlib.sha256(path.read_bytes()).hexdigest() if ab else None,base='Lumine2 INT4 / INT8',model_index=hashlib.sha256((m.engine.ROOT/'model.safetensors.index.json').read_bytes()).hexdigest()))
 model.language_model.lm_head=FastHead(model.language_model.lm_head,ab)
 m.play.infer=diversify
 raw=folder/'raw'
 raw.mkdir()
 os.chdir(raw)
 for g in cfg['priority']:
    state('collecting',run=folder.name,game=g)
    m.play.play(model,processor,folder,g,seed,'collect',prefixes[g],4,m.guard)
 result=read(raw/'capture.jsonl')
 for r in result:
    if not r['accepted']:continue
    m.guard()
    # Require one independently reproduced, isolated input and positive score.
    f=Path(r['frame'])
    check=sampled(model,processor,f,r['goal'],r['result']['nonce'])
    if (check['raw']!=r['result']['raw'] or r['result']['action'].get('mouse',{}).get('wheel')
        or len(r['proof']['applied'])>4 or r['proof']['ignored'] or r['sha']!=hashlib.sha256(f.read_bytes()).hexdigest()):
        r['accepted']=False
        continue
    r['frame']='raw/'+r['frame'];r['after']='raw/'+r['after']
    with (folder/'capture.jsonl').open('a') as out:out.write(json.dumps(r,ensure_ascii=False)+'\n')
 os.chdir(folder)
 collapse(folder)
 added=count(pool())-count(rows)
 feedback=dict(params=cfg,attempts=len(result),added=dict(added),verified=sum(r['accepted'] for r in result),idle=sum(not r['proof']['applied'] for r in result))
 write(folder/'report.json',dict(feedback=feedback,status='data only',resources=m.guard()))
 print(folder.name,feedback,flush=True)
 state('batch complete',run=folder.name,feedback=feedback)
def run():
 try:dispatch_batch()
 except InvalidProposal as exc:
    state('skipped',reason=str(exc))
    print(str(exc),flush=True)
def dispatch_batch():
 m.guard()
 compact()
 pending=replay_pending()
 if pending:
    state('verifying',run=pending)
    sys.argv=['main.py','replay',pending]
    m.run();compact();state('verified',run=pending)
    (runroot/pending/'verified.ok').touch()
    from notice import flush
    flush();return
 rows=pool()
 last=sorted(runroot.glob('[0-9]*/report.json'))[-1].parent
 previous=json.loads((last/'manifest.json').read_text())['rows']
 old={Path(r['frame']).stem for r in previous}
 fresh=collections.Counter(x['game'] for x in rows if x['split']=='train' and x['frame'] not in old)
 if (sum(fresh.values())>=4 and len(fresh)>=2) or sum(fresh.values())>=10:
    state('experiment',fresh=dict(fresh))
    sys.argv=['main.py'];m.run();return
 seed=1+max([int(x.name.split('-')[1]) for x in runroot.glob('sample-[0-9]*')]+[300000])
 folder=runroot/f'sample-{seed}'
 folder.mkdir()
 gather(folder,rows,seed)
