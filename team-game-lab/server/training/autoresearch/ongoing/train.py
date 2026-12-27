from engine import *
import statistics,math,copy,random,hashlib
from mlx.optimizers import Adam
def train(m,p,rows,home,cfg,guard):
 head=m.language_model.lm_head
 cache=[]
 for r in rows:
    guard()
    fp=r['frame']
    assert hashlib.sha256(Path(fp).read_bytes()).hexdigest()==Path(fp).stem
    key=hashlib.sha256((r['frame']+r['goal']+r['action']).encode()).hexdigest()
    f=home/'features'/(key+'.safetensors')
    if not f.exists():
        h,y=features(m,p,r)
        mx.save_safetensors(str(f),dict(h=h,y=y))
    d=mx.load(str(f))
    h,y=d['h'],d['y']
    assert y.tolist()==p.tokenizer.encode(r['action']+'<|im_end|>',add_special_tokens=False)
    z=head(h)
    mx.eval(z)
    cache.append((h.astype(mx.float32),z,y))
 tr=[i for i,r in enumerate(rows) if r['split']=='train']
 va=[i for i,r in enumerate(rows) if r['split']=='validation']
 games=sorted({rows[i]['game'] for i in tr})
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
 ratios={}
 for g in games:
    ab=fit(cfg,[i for i in tr if rows[i]['game']!=g])
    ids=sub(tr,g)
    ratios[g]=score(ids,ab)/score(ids)
    print('held-out',g,ratios[g],flush=True)
 ab=fit(cfg,tr[:])
 mx.save_safetensors('lora.safetensors',ab)
 guard()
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
 valid={g:[score(sub(va,g)),score(sub(va,g),merged=merged)] for g in games if sub(va,g)}
 return head,merged,dict(ratios=ratios,valid=valid)
