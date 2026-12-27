import time, json, re, threading
from pathlib import Path
from collections import deque

BASE = Path.home()/'.dsh/team-game/training'
lock = threading.Lock()
cache = {}

def recent(path, n=1):
    try:
        with path.open('rb') as f:
            f.seek(max(0,path.stat().st_size-65536*n))
            if f.tell(): f.readline()
            lines = deque(f,n+1)
    except OSError:
        return []
    out=[]
    for line in lines:
        if line.endswith(b'\n'):
            try: out.append(json.loads(line))
            except ValueError: pass
    return out[-n:]

def snapshot():
    runs=list(BASE.glob('mc-*/monitor.jsonl'))
    if not runs:return {}
    root=max(runs,key=lambda p:p.stat().st_mtime).parent
    def last(name):
        return (recent(root/(name+'.jsonl')) or [{}])[-1]
    m=last('monitor')
    p=root/'steps.jsonl'
    with lock:
        if p.exists():
            info=p.stat()
            if cache.get('id')!=(p,info.st_ino) or cache['offset']>info.st_size:
                cache.clear()
                cache.update(id=(p,info.st_ino),offset=0,total=0,rows=deque(maxlen=20))
            with p.open('rb') as f:
                f.seek(cache['offset'])
                for line in iter(f.readline,b''):
                    if not line.endswith(b'\n'): break
                    cache['offset']=f.tell()
                    cache['total']+=1
                    cache['rows'].append(line)
            rows=[]
            for line in cache['rows']:
                try:rows.append(json.loads(line))
                except ValueError:pass
            total=cache['total']
        else:rows=[];total=0
    r=rows[-1] if rows else {}
    s=r.get('state',{})
    task=last('planning')
    a=last('reviews')
    frame=Path(r.get('frame','')).stem
    reason=m.get('reason') or m.get('halt')
    active=bool(m.get('runner')) and not reason
    idle=sum(x.get('ack',{}).get('idle',False) for x in rows)
    stale=time.time()-m.get('ts',0)>40
    state=('已击败末影龙' if reason=='dragon killed' else '已停止' if reason else
           '监控离线' if stale else '启动中' if not active else
           '等待新动作' if time.time()-r.get('ts',0)>45 else
           '画面未变化' if len(rows)>=10 and len({x['frame'] for x in rows[-10:]})==1 else '运行中')
    return dict(run=root.name,status=state,reason=reason,ts=r.get('ts'),frame=frame,
        pos=s.get('pos'),hp=s.get('health'),food=s.get('food'),items=s.get('inventory',[]),
        task=r.get('task','').split('当前目标：')[-1],version=r.get('version'),
        mission=task.get('result',{}).get('mission'),review=a.get('review'),reviewAt=a.get('ts'),
        total=total,idle=idle,n=len(rows),achievements=m.get('advancements'),
        free=m.get('freeGiB'),used=m.get('usedMiB'),rss=sum(m.get('rssMiB',{}).values()),
        pressure=m.get('pressure'),actions=r.get('ack',{}).get('applied',[])[:1])

def frame(path):
    match=re.fullmatch(r'/api/training/(mc-[0-9-]+)/([a-f0-9]{64})\.png',path)
    if match:
        run,key=match.groups()
        f=(BASE/run/'frames'/key[:2]/(key+'.png')).resolve()
        if BASE.resolve() in f.parents and f.is_file():return f.read_bytes()
