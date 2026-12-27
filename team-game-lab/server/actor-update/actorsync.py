from pathlib import Path
import shutil,hashlib,json,os
base=Path.home()/'.dsh/team-game'
paths=[base/'app',Path('/Applications/AutoPlay.app/Contents/Resources')]
files=json.load(open('prev.json'))
def sha(p):return hashlib.sha256(p.read_bytes()).hexdigest()
for d in paths:
 for n in files:
    f=d/n
    if sha(f) not in [files[n],sha(Path(n))]:raise SystemExit('concurrent edit '+str(f))
for d in paths:
 backup=Path('backups')/d.name
 backup.mkdir(parents=True,exist_ok=True)
 for n in files:
    if not (backup/n).exists():shutil.copy2(d/n,backup/n)
    t=d/('.'+n+'.actor')
    shutil.copyfile(n,t)
    os.replace(t,d/n)
    print(n,sha(d/n)[:10])
