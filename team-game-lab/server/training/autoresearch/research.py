import json,re,sys,os,time,random,copy,math,fcntl,statistics,shutil,subprocess
from pathlib import Path
os.chdir(Path(__file__).resolve().parent)
home=Path.cwd()
lock=open('.lock','w')
fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
src=Path('../lora1').resolve()
sys.path[:0]=[str(src),str(src.parents[1]/'app'),str(src.parents[1]/'lumine2')]
from engine import *
from mlx.optimizers import Adam
if len(sys.argv)>1:
 target=Path(sys.argv[1]).resolve()
 assert target.parent==home and target.name.startswith(("round-","recheck-"))
 os.chdir(target)
 import engine
 engine.ROOT=src.parents[1]/'lumine2'

import resource,ctypes
def log(name,**row):
 with open(name+'.jsonl','a') as f:f.write(json.dumps(row,ensure_ascii=False)+'\n')
def guard():
 pressure=ctypes.c_int();size=ctypes.c_size_t(4)
 if ctypes.CDLL(None).sysctlbyname(b'kern.memorystatus_vm_pressure_level',ctypes.byref(pressure),ctypes.byref(size),None,0):raise RuntimeError('pressure unavailable')
 rss=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss/2**30
 disk=shutil.disk_usage('.').free/2**30
 used=sum(f.stat().st_size for f in home.rglob('*') if f.is_file())/2**20
 peak=mx.get_peak_memory()/2**30
 log('resource',pid=os.getpid(),ts=time.time(),peak=peak,rss=rss,free=disk,used=used,pressure=pressure.value)
 if pressure.value!=1 or disk<40 or rss>24 or used>1024 or peak>18 or (home/'STOP').exists(): raise RuntimeError('resource guard stopped')
guard()
mx.set_memory_limit(18*2**30)
def parse(path):
 d=json.load(open(path))[-1]
 if d.get('is_error'): raise ValueError('Agent failed')
 # Accept only the four numerical fields. Explanations may contain unescaped quotes.
 parts=d['result'].split('"rank"')[1:]
 assert len(parts)==2
 out=[]
 for part in parts:
    cfg={}
    for k in ['rank','lr','epochs','kl']:
        v=re.search('"'+k+r'"\s*:\s*([0-9.]+(?:[eE][+-]?[0-9]+)?)\s*[,}]','"rank"'+part)[1]
        cfg[k]=int(v) if k in ('rank','epochs') else float(v)
    assert cfg['rank'] in (4,8) and 2<=cfg['epochs']<=8 and .00001<=cfg['lr']<=.001 and 0<=cfg['kl']<=1
    out.append(cfg)
 return out
configs=parse('proposal.json')
rows=list(map(json.loads,open(src/'dataset.jsonl')))
tr=[i for i,r in enumerate(rows) if r['split']=='train']
va=[i for i,r in enumerate(rows) if r['split']=='validation']
games=sorted(set(r['game'] for r in rows))
assert len(games)>=3 and not {rows[i]['frame'] for i in tr}&{rows[i]['frame'] for i in va}
for r in rows:
 assert __import__('hashlib').sha256((src/r['frame']).read_bytes()).hexdigest()==Path(r['frame']).stem
m,p=base()
guard()
head=m.language_model.lm_head
cache=[]
for i,r in enumerate(rows):
 d=mx.load(str(src/f'features/{i}.safetensors'))
 h,y=d['h'],d['y']
 assert y.tolist()==p.tokenizer.encode(r['action']+'<|im_end|>',add_special_tokens=False)
 z=head(h)
 mx.eval(z)
 cache.append((h.astype(mx.float32),z,y))
def ce(z,y):return nn.losses.cross_entropy(z.astype(mx.float32),y,reduction='mean')
def score(ids,ab=None,merged=None):
 vals=[]
 for i in ids:
    h,z,y=cache[i]
    if merged is not None:z=merged(h.astype(z.dtype))
    elif ab is not None:z=z.astype(mx.float32)+(h@ab['A'])@ab['B']
    vals.append(ce(z,y).item())
 return statistics.mean(vals)
def fit(cfg,ids):
 mx.random.seed(47)
 rng=random.Random(47)
 rank=cfg['rank']
 ab={'A':mx.random.normal((4096,rank))*.012,'B':mx.zeros((rank,248320))}
 opt=Adam(learning_rate=cfg['lr'])
 def loss(ab,h,z,y):
    z=z.astype(mx.float32)
    pred=z+(h@ab['A'])@ab['B']
    lp=z-mx.logsumexp(z,axis=-1,keepdims=True)
    lq=pred-mx.logsumexp(pred,axis=-1,keepdims=True)
    return ce(pred,y)+cfg['kl']*mx.mean(mx.sum(mx.exp(lp)*(lp-lq),axis=-1))
 step=mx.value_and_grad(loss)
 for _ in range(cfg['epochs']):
    guard()
    rng.shuffle(ids)
    for j in range(0,len(ids),4):
        batch=[mx.concatenate(x,axis=0) for x in zip(*(cache[i] for i in ids[j:j+4]))]
        lossval,g=step(ab,*batch)
        ab=opt.apply_gradients(g,ab)
        mx.eval(ab,opt.state)
        if not math.isfinite(lossval.item()):raise ValueError('NaN')
 return ab
def sub(ids,g):return [i for i in ids if rows[i]['game']==g]
results=[]
for ix,cfg in enumerate(configs):
 metrics={}
 for game in games:
    ab=fit(cfg,[i for i in tr if rows[i]['game']!=game])
    ids=sub(tr,game)
    metrics[game]=score(ids,ab)/score(ids)
    print(ix,game,metrics[game],flush=True)
 rec=dict(config=cfg,relative_ce=metrics,worst=max(metrics.values()),mean=statistics.mean(metrics.values()))
 log('folds',**rec);results.append(rec)
best=min(results,key=lambda r:(r['worst'],r['mean']))
if len(sys.argv)>1 and not (target.name.startswith('recheck-') and (home/'proposal.json').read_bytes()==(target/'proposal.json').read_bytes()) and (best['worst']>1 or best['mean']>=1):
 print('REJECT held-out regression')
 sys.exit(0)
ab=fit(best['config'],tr[:])
mx.save_safetensors('candidate.safetensors',ab,metadata={'module':'language_model.lm_head','scale':'1','config':json.dumps(best['config'])})
guard()
# Merge in chunks and requantize in memory without creating a second model.
merged=copy.copy(head)
chunks=[]
for j in range(0,head.weight.shape[0],4096):
 sl=slice(j,j+4096)
 w=mx.dequantize(head.weight[sl],head.scales[sl],head.biases[sl],group_size=64,bits=8)
 q=mx.quantize((w.astype(mx.float32)+ab['B'][:,sl].T@ab['A'].T).astype(w.dtype),group_size=64,bits=8)
 mx.eval(q);chunks.append(q)
merged.weight,merged.scales,merged.biases=[mx.concatenate(t,axis=0) for t in zip(*chunks)]
mx.eval(merged.parameters())
assert head.weight is not merged.weight
del chunks
mx.clear_cache()
valid={g:[score(sub(va,g)),score(sub(va,g),merged=merged)] for g in games}
print('validation',valid,flush=True)
log('valid',values=valid)
guard()
if len(sys.argv)>1 and any(b>a for a,b in valid.values()):
 print('REJECT validation regression')
 sys.exit(0)
if len(sys.argv)>1 and target.name.startswith('recheck-'):sys.exit(0)
import benchmark
benchmark.evaluate(m,p,head,merged,guard,log)
