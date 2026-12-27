"""Offline, serial MLX comparison on batch01. Run from a fresh output folder on macOS."""
import argparse
import json
from pathlib import Path
import re
import shutil
import statistics
import subprocess
import sys
import time

HOME = Path.home()/'.dsh/team-game'
DATA = HOME/'training/batch01'
GIB = 2**30


def guard():
    vm = subprocess.check_output(['vm_stat'],text=True)
    free = int(re.search(r'Pages free:\s+(\d+)',vm)[1])*int(re.search(r'page size of (\d+)',vm)[1])/GIB
    disk = shutil.disk_usage('.').free/GIB
    pressure = int(subprocess.check_output(['sysctl','-n','kern.memorystatus_vm_pressure_level']))
    peak = mx.get_peak_memory()/GIB
    available = int(re.search(r'(\d+)%',subprocess.check_output(['memory_pressure','-Q'],text=True))[1])
    swap = float(re.search(r'used = ([\d.]+)M',subprocess.check_output(['sysctl','vm.swapusage'],text=True))[1])
    if pressure!=1 or available<17 or swap>18360 or disk<45 or peak>16 or Path('STOP').exists():
        raise RuntimeError(f'Resource stop {pressure=} {free=} {disk=} {peak=}')
    return dict(available_pct=available,swap_mib=swap,free=round(free,2),disk=round(disk,2),mlx_peak=round(peak,3))


def select():
    rows = list(map(json.loads,(DATA/'valid.jsonl').read_text().splitlines()))
    for game, indices in [('lights',[0,2,3,7,17]),('runner',[0]),('target',[0,7,15]),('mine',[0,3]),('dock',[0,1])]:
        group = [r for r in rows if r['game']==game]
        for i in indices:
            yield group[i]


def fit(m,p):
    """Train only a rank-8 residual on the frozen output head, using train.jsonl."""
    import random
    import mlx.nn as nn
    from mlx.optimizers import Adam
    from mlx_vlm.utils import prepare_inputs
    from PIL import Image
    rng = random.Random(42)
    pool = list(map(json.loads,(DATA/'train.jsonl').read_text().splitlines()))
    rows = []
    for game,n in dict(lights=14,runner=6,target=6,mine=5,dock=5,coord=4).items():
        rows.extend(rng.sample([r for r in pool if r['game']==game],n))
    cache = []
    head = m.language_model.lm_head
    m.freeze()
    for i,r in enumerate(rows):
        guard()
        im=Image.open(DATA/r['images'][0]).convert('RGB')
        im.thumbnail((768,448))
        prefix = '<|im_start|>system\n'+r['messages'][0]['content']+'<|im_end|>\n<|im_start|>user\n<|vision_start|><|image_pad|><|vision_end|><|im_end|>\n<|im_start|>assistant\n'
        answer = r['messages'][-1]['content']+'<|im_end|>'
        ids = p.tokenizer.encode(answer,add_special_tokens=False)
        inp = prepare_inputs(p,images=[im],prompts=[prefix+answer],
            image_token_index=m.config.image_token_index,add_special_tokens=False)
        assert inp['input_ids'][0,-len(ids):].tolist()==ids
        inp['mask']=inp.pop('attention_mask',None)
        out=m(**inp,return_hidden=True,skip_logits=True)
        h=out.hidden_states[-1][0,-len(ids)-1:-1,:].astype(mx.float32)
        z=head(h.astype(mx.bfloat16))
        mx.eval(h,z)
        cache.append((h,z,mx.array(ids)))
        del out,inp
        if i%5==4:
            print('features',i+1,guard(),flush=True)
    ab={'A':mx.random.normal((h.shape[-1],8))*.012,'B':mx.zeros((8,z.shape[-1]))}
    opt=Adam(learning_rate=.00045)
    def loss(params,h,z,y):
        pred=z.astype(mx.float32)+(h@params['A'])@params['B']
        return nn.losses.cross_entropy(pred,y,reduction='mean')
    step=mx.value_and_grad(loss)
    for epoch in range(1,7):
        guard()
        rng.shuffle(cache)
        losses=[]
        for j in range(0,len(cache),4):
            v,g=step(ab,*(mx.concatenate(col,axis=0) for col in zip(*cache[j:j+4])))
            ab=opt.apply_gradients(g,ab)
            mx.eval(ab,opt.state)
            losses.append(v.item())
        if not all(0<=v<100 for v in losses):
            raise RuntimeError('Invalid loss')
        print('epoch',epoch,statistics.mean(losses),guard(),flush=True)
    mx.save_safetensors('pilot.safetensors',ab,metadata={'module':'language_model.lm_head',
        'base':'Lumine2 MLX 4bit blocks 8bit head','rank':'8','scale':'1','epochs':'6'})
    Path('pilot-frames.json').write_text(json.dumps([r['images'][0] for r in rows]))
    return ab


def key_probe(m,p):
    """Compare the base and adapted key scores on the same frozen features."""
    from mlx_vlm.utils import prepare_inputs
    from PIL import Image
    from mini_demo import parse_action
    with open('keyboard.jsonl','x') as log:
        for r in map(json.loads,(DATA/'valid.jsonl').read_text().splitlines()):
            if r['game'] not in ('lights','runner'):
                continue
            guard()
            allowed=['Up','Down'] if r['game']=='runner' else ['Up','Down','Left','Right','Space']
            ids = [p.tokenizer.encode(' '+k,add_special_tokens=False) for k in allowed]
            assert all(len(x)==1 for x in ids)
            ids = mx.array([x[0] for x in ids])
            prefix = '<|im_start|>system\n'+r['messages'][0]['content']+'<|im_end|>\n<|im_start|>user\n<|vision_start|><|image_pad|><|vision_end|><|im_end|>\n<|im_start|>assistant\n<|action_start|>0 0 0<|action_sep|>'
            im=Image.open(DATA/r['images'][0]).convert('RGB')
            im.thumbnail((768,448))
            inp=prepare_inputs(p,images=[im],prompts=[prefix],image_token_index=m.config.image_token_index,
                               add_special_tokens=False)
            inp['mask']=inp.pop('attention_mask',None)
            h=m(**inp,return_hidden=True,skip_logits=True).hidden_states[-1][:,-1:,:]
            head=m.language_model.lm_head
            base=head.head(h)[0,0,ids]
            adapted=head(h)[0,0,ids]
            mx.eval(base,adapted)
            ref=parse_action(r['messages'][-1]['content'])['keys_33ms'][0][0]
            log.write(json.dumps(dict(frame=r['images'][0],expected=ref,
                base=allowed[base.argmax().item()],pilot=allowed[adapted.argmax().item()],**guard()))+'\n')
            log.flush()


def run(bits,variant):
    import mlx.nn as nn
    from mlx_vlm import load,generate
    from PIL import Image
    from mini_demo import parse_action,default_prompt
    mx.set_cache_limit(256*2**20)
    mx.set_memory_limit(16*GIB)
    mx.random.seed(42)
    guard()
    m,p = load(str(HOME/'lumine2'),lazy=True)
    lm = m.language_model
    for layer in lm.model.layers:
        if bits!=16:
            nn.quantize(layer,bits=bits,group_size=64,class_predicate=lambda k,v:
                isinstance(v,nn.Linear) and v.weight.shape[-1]%64==0)
        mx.eval(layer.parameters())
    if bits!=16:
        lm.lm_head = nn.QuantizedLinear.from_linear(lm.lm_head,bits=8,group_size=64)
    class Last(nn.Module):
        def __init__(self,head,ab):
            super().__init__()
            self.head,self.ab = head,ab

        def __call__(self,x):
            x=x[:,-1:,:]
            y=self.head(x)
            if self.ab:
                y=y+((x@self.ab['A'])@self.ab['B']).astype(y.dtype)
            return y

    ab = None
    if variant in ('adapter','conservative'):
        if bits!=4:
            raise ValueError('Existing adapters are for the 4/8 mixed base')
        ab = mx.load(str(HOME/'training/lora1'/(variant+'.safetensors')))
    if variant=='pilot':
        if bits!=4 or Path('pilot.safetensors').exists():
            raise ValueError('Use 4-bit blocks and a fresh output folder')
        m.eval()
        ab = fit(m,p)
        mx.clear_cache()
    lm.lm_head = Last(lm.lm_head,ab)
    m.eval()
    mx.eval(m.parameters())
    print('ready',bits,variant,guard(),flush=True)
    rows=list(select())
    with Path(f'{bits}-{variant}.jsonl').open('x') as log:
        for i,r in enumerate([rows[0]]+rows):
            guard()
            frame = DATA/r['images'][0]
            goal = r['messages'][0]['content'].split('**当前目标**')[-1].strip()
            ref = parse_action(r['messages'][-1]['content'])
            if variant=='guided':
                goal += ' 立即执行一次。方向键用 Up Down Left Right，空格用 Space。单击须同时输出目标相对位移和 LB，拖动持续按住 LB。'
            mode = 'Adaptive Thinking' if variant=='adaptive' else 'Instant'
            prompt = '<|im_start|>system\n'+default_prompt(goal,mode)+'<|im_end|>\n<|im_start|>user\n<|vision_start|><|image_pad|><|vision_end|><|im_end|>\n<|im_start|>assistant\n'
            image=Image.open(frame).convert('RGB')
            if variant!='native':
                image.thumbnail((768,448))
            start=time.monotonic()
            out=generate(m,p,prompt,[image],temperature=0.0,max_tokens=144 if variant=='adaptive' else 64,verbose=False)
            elapsed=time.monotonic()-start
            try:
                a=parse_action(out.text)
            except ValueError:
                a=None
            if not i:
                continue
            for act in (a,ref):
                if act is not None:
                    act.pop('thought',None)
            row=dict(game=r['game'],step=r['step'],frame=r['images'][0],seconds=round(elapsed,3),
                     reference=ref,predicted=a,**guard())
            log.write(json.dumps(row)+'\n')
            log.flush()
            print(i,r['game'],round(elapsed,2),a==ref,flush=True)


    if variant=='pilot':
        key_probe(m,p)


if __name__=='__main__':
    cli=argparse.ArgumentParser()
    cli.add_argument('bits',type=int,choices=[4,6,8])
    cli.add_argument('variant',choices=['base','guided','adapter','conservative','native','adaptive','pilot'])
    args=cli.parse_args()
    sys.path.insert(0,str(HOME/'lumine2'))
    import mlx.core as mx
    run(args.bits,args.variant)
