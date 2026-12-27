"""Append-only capture and resource checks for one local survival session."""
import hashlib,json,os,shutil,subprocess,time,uuid
from pathlib import Path
ROOT=Path(__file__).resolve().parent.parent
G=1024**3
LIMIT=6*G
RESERVE=40*G
PLAYER="AutoPlayRun"
AID=str(uuid.UUID(bytes=hashlib.md5(("OfflinePlayer:"+PLAYER).encode()).digest(),version=3))
def write(path,data):
    tmp=path.with_suffix(path.suffix+'.new')
    tmp.write_text(json.dumps(data,ensure_ascii=False,indent=2))
    tmp.replace(path)
def log(key,**entry):
    with (ROOT/(key+'.jsonl')).open('a') as f:
        f.write(json.dumps(dict(ts=time.time(),**entry),ensure_ascii=False,separators=(',',':'))+'\n')
        f.flush()
        os.fsync(f.fileno())
def store_frame(raw,suffix):
    sha=hashlib.sha256(raw).hexdigest()
    folder=ROOT/'frames'/sha[:2]
    folder.mkdir(exist_ok=True)
    file=folder/(sha+'.'+suffix)
    if not file.exists():
        tmp=file.with_suffix('.tmp')
        tmp.write_bytes(raw)
        tmp.replace(file)
    return str(file.relative_to(ROOT))
def achievements():
    path=ROOT/'server/world/players/advancements'/(AID+'.json')
    try:
        data=json.loads(path.read_text())
    except (OSError,ValueError):
        return None
    return sorted(k for k,v in data.items() if isinstance(v,dict) and v.get('done') and not k.startswith('minecraft:recipes/'))
def resources():
    disk=shutil.disk_usage(ROOT).free
    used=int(subprocess.check_output(['/usr/bin/du','-sk',str(ROOT)],timeout=20).split()[0])*1024
    pressure=int(subprocess.check_output(['/usr/sbin/sysctl','-n','kern.memorystatus_vm_pressure_level'],timeout=5))
    p=subprocess.check_output(['/bin/ps','-axo','pid=,rss=,command='],text=True,timeout=10)
    rss={}
    for line in p.splitlines():
        parts=line.strip().split(None,2)
        if len(parts)!=3:continue
        pid,mem,cmd=parts
        if pid==str(os.getpid()) or str(ROOT) in cmd or '/lumine2/act_server.py' in cmd:
            rss[pid]=int(mem)//1024
    return dict(freeGiB=round(disk/G,3),usedMiB=round(used/2**20,2),pressure=pressure,rssMiB=rss,
        halt='disk reserve' if disk<RESERVE else 'session quota' if used>LIMIT-128*2**20 else 'memory pressure' if pressure>1 else '')
