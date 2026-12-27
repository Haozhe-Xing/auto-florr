import hashlib,os,sys,json,time,shutil,subprocess,platform,importlib.metadata
from pathlib import Path
home=Path(__file__).resolve().parent
os.chdir(home)
data=home.parent/'lora1'
root=data.parents[1]/'lumine2'
def sha(f):
 h=hashlib.sha256()
 with f.open('rb') as stream:
    for chunk in iter(lambda:stream.read(4194304),b''):h.update(chunk)
 return h.hexdigest()
def snapshot():
 files=[root/'model.safetensors.index.json',root/'config.json',root/'tokenizer.json',root/'tokenizer_config.json',root/'preprocessor_config.json',root/'mini_demo.py',root/'src/Lumine2-main/server/sash/assets/default_prompt.txt',data/'dataset.jsonl',data/'engine.py']
 files+=[root/f for f in sorted(set(json.loads(files[0].read_text())['weight_map'].values()))]
 files+=sorted((data/'features').glob('*.safetensors'))+sorted((data/'frames').glob('*.png'))
 files+=[home/f for f in ['research.py','cycle.py','gate.py','prompts.py','benchmark.py','agent.json','verify.py','run.sh']]
 return dict(inputs={os.path.relpath(f,home):sha(f) for f in files},platform=platform.platform(),python=sys.version,packages={m:importlib.metadata.version(m) for m in ('mlx','mlx-vlm','transformers','pillow')},seeds=[47,2026,20261227])
dest=home/'environment.json'
if sys.argv[1]=='record':
 with dest.open('x') as fp:json.dump(snapshot(),fp,indent=2,sort_keys=True)
 sys.exit()
if snapshot()!=json.loads(dest.read_text()):raise SystemExit('environment changed')
if sys.argv[1]=='prompt':
 subprocess.run([sys.executable,'-u','prompts.py',sys.argv[2]],check=True)
else:
 for folder in [home,*sorted(home.glob('round-*'))]:
    if not (folder/'folds.jsonl').exists():continue
    target=home/('recheck-'+str(time.time_ns()))
    target.mkdir()
    shutil.copyfile(folder/'proposal.json',target/'proposal.json')
    with (target/'research.log').open('w') as log:
        subprocess.run([sys.executable,'research.py',str(target)],stdout=log,stderr=subprocess.STDOUT,check=True)
    ok=sha(folder/'folds.jsonl')==sha(target/'folds.jsonl')
    if (folder/'candidate.safetensors').exists():
        import mlx.core as mx
        a,b=[mx.load(str(x/'candidate.safetensors')) for x in (folder,target)]
        ok=ok and all(mx.array_equal(a[k],b[k]).item() for k in a)
    print(folder.name,ok,flush=True)
    if not ok:raise SystemExit('different fold results or weights')
