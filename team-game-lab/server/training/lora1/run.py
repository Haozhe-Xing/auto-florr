from pathlib import Path
import sys,os,math,ctypes,resource,shutil,time,json,hashlib,random,fcntl
os.chdir(Path(__file__).resolve().parent)
lock=open('.lock','w')
fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
root=Path.cwd().parents[1]
sys.path[:0]=[str(root/'app'),str(root/'lumine2')]
from engine import *
from mlx.optimizers import Adam
def log(name,**row):
 with open(name+'.jsonl','a') as f:f.write(json.dumps(row,ensure_ascii=False)+'\n')
def guard():
 pressure=ctypes.c_int();size=ctypes.c_size_t(4)
 if ctypes.CDLL(None).sysctlbyname(b'kern.memorystatus_vm_pressure_level',ctypes.byref(pressure),ctypes.byref(size),None,0):raise RuntimeError('pressure unavailable')
 rss=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss/2**30
 disk=shutil.disk_usage('.').free/2**30
 used=sum(f.stat().st_size for f in Path('.').rglob('*') if f.is_file())/2**20
 peak=mx.get_peak_memory()/2**30
 log('resource',pid=os.getpid(),ts=time.time(),peak=peak,rss=rss,free=disk,used=used,pressure=pressure.value)
 if pressure.value!=1 or disk<40 or rss>24 or used>1024 or peak>18 or Path('STOP').exists(): raise RuntimeError('resource guard stopped')
guard()
mx.set_memory_limit(18*2**30)
if not Path('data.jsonl').exists():
    if Path('dataset.jsonl').exists():shutil.copyfile('dataset.jsonl','data.jsonl')
    else:import collect
rows=list(map(json.loads,open('data.jsonl')))
for r in rows:
 r['split']='validation' if r['source'] in ('trial/mine','trial/lights','new/lights') or (r['game']=='mc' and r['index']>=195) else 'train'
Path('dataset.jsonl').write_text(''.join(json.dumps(r,ensure_ascii=False)+'\n' for r in rows))
alt='--conservative' in sys.argv
file='conservative.safetensors' if alt else 'adapter.safetensors'
def fit(head):
    # The frozen head and final hidden states are constant for teacher-forced supervision.
    caches=[]
    for i,r in enumerate(rows):
        d=mx.load(f'features/{i}.safetensors')
        h=d['h'];y=d['y'];z=head(h)
        mx.eval(z)
        caches.append((h.astype(mx.float32),z,y))
    train=[i for i,r in enumerate(rows) if r['split']=='train']
    valid=[i for i in range(len(rows)) if i not in train]
    print('splits',len(train),len(valid))
    def batch(ix):
        return [mx.concatenate(x,axis=0) for x in zip(*(caches[i] for i in ix))]
    def loss(ab,h,z,y):
        pred=z.astype(mx.float32)+(h@ab['A'])@ab['B']
        return nn.losses.cross_entropy(pred,y,reduction='mean')
    rng=random.Random(47)
    ab={'A':mx.random.normal((4096,8))*0.012,'B':mx.zeros((8,248320))}
    opt=Adam(learning_rate=.00045 if alt else .002)
    step=mx.value_and_grad(loss)
    best=float('inf')
    def score(indices):
        return sum(float(loss(ab,*caches[i]).item()) for i in indices)/len(indices)
    for epoch in range(13):
        guard()
        if epoch:
            rng.shuffle(train)
            for j in range(0,len(train),4):
                v,grads=step(ab,*batch(train[j:j+4]))
                ab=opt.apply_gradients(grads,ab)
                mx.eval(ab,opt.state)
        tr=score(train);va=score(valid)
        print('epoch',epoch,round(tr,4),round(va,4))
        log('loss2' if alt else 'loss',epoch=epoch,train=tr,val=va)
        if not math.isfinite(va):raise RuntimeError('nonfinite model')
        if epoch and va<best:
            best=va
            mx.save_safetensors(file,ab,metadata={'epoch':str(epoch),'module':'language_model.lm_head','rank':'8','scale':'1','base':'Lumine2 MLX INT4 blocks INT8 head'})
        if epoch>=4 and va>best*1.15:break
    mx.clear_cache()
def main():
    m,p=base()
    guard()
    head=m.language_model.lm_head
    if not Path(file).exists() or '--fit' in sys.argv:
        Path('features').mkdir(exist_ok=True)
        for i,r in enumerate(rows):
            guard()
            f=Path(f'features/{i}.safetensors')
            if not f.exists():
                h,y=features(m,p,r)
                mx.save_safetensors(str(f),dict(h=h,y=y))
        fit(head)
    ab,meta=mx.load(file,return_metadata=True)
    print(meta)
    for label,adapter in [('fast',None),('lora',ab)]:
        m.language_model.lm_head=FastHead(head,adapter)
        r=next(x for x in rows if x['split']=='validation')
        print(label,infer(m,p,r['frame'],r['goal']))
        guard()
    if '--validate' in sys.argv:
        from compare import compare
        compare(m,p,head,ab,rows,guard,log)
    if '--live' in sys.argv:
        from games import evaluate
        evaluate(m,p,head,ab,guard,log,alt)
if __name__=='__main__':main()
