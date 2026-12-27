from pathlib import Path
import hashlib,shutil,os,time,fcntl,json
base=Path.home()/'.dsh/team-game'
run=base/'training/autoresearch/ongoing'
lock=open(run/'idle.lock','r')
fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
for f in run.glob('runs/[0-9]*/report.json'):
 if not (f.parent/'verified.ok').exists() and not list(run.glob('runs/replay-'+f.parent.name+'-*/match.json')):raise SystemExit('pending replay')
names=['stage_store.py','qwen_planner.py','mc_bridge.js','desktop_play.py']
dirs=[base/'app',Path('/Applications/AutoPlay.app/Contents/Resources')]
expected=json.loads(Path('originals.json').read_text())
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
for d in dirs:
 for name in names:
    p=d/name
    if p.exists() and sha(p) not in (expected.get(name),sha(Path(name))):raise SystemExit('changed '+str(p))
backup=Path('backup-'+str(time.time_ns()))
backup.mkdir()
for d in dirs:
 b=backup/d.name
 b.mkdir()
 for n in names:
    if (d/n).exists():shutil.copy2(d/n,b/n)
for d in dirs:
 for n in names:
    temp=d/('.'+n+'.stage')
    shutil.copyfile(n,temp)
    temp.chmod(0o644)
    os.replace(temp,d/n)
    assert sha(d/n)==sha(Path(n))
print('deployed',backup)
