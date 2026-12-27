from record import *
import fcntl,signal,sys,threading,collections,socket
from audit import audit
def metrics(stats,a):
    rows=[]
    if Path('steps.jsonl').exists():
        with open('steps.jsonl','rb') as f:
            f.seek(max(0,os.fstat(f.fileno()).st_size-1024*1024))
            if f.tell():f.readline()
            for line in collections.deque(f,80):
                try:rows.append(json.loads(line))
                except ValueError:pass
    return dict(stats,steps=len(rows),idle=sum(row['ack'].get('idle',False) for row in rows),distinct=len({row['frame'] for row in rows}),plans=len({row['version'] for row in rows}),achievements=a,items=len(rows[-1]['state']['inventory']) if rows else None,ageSec=round(time.time()-rows[-1]['ts']) if rows else None)

os.chdir(ROOT)
lock=open('lock','w')
fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
lock.write(str(os.getpid()));lock.flush()
def stop(*args):Path('STOP').touch()
signal.signal(signal.SIGTERM,stop)
assert not resources()['halt'] and not Path('STOP').exists()
j=subprocess.Popen(['java','-Xms256M','-Xmx1536M','-jar','server.jar','nogui'],cwd='server',stdin=-1,stdout=open('server.log','a'),stderr=-2)
r=None
lm=None
last=time.time()-280
try:
    while j.poll() is None:
        stats=resources()
        pidlist=[str(x.pid) for x in (j,lm,r) if x]+[str(os.getpid())]
        for line in subprocess.check_output(['ps','-axo','pid=,ppid=,rss='],text=True).splitlines():
            pid,ppid,rss=line.split()
            if pid in pidlist or ppid in pidlist:pidlist.append(pid)
        stats['rssMiB']={p:0 for p in set(pidlist)}
        for line in subprocess.check_output(['ps','-axo','pid=,rss='],text=True).splitlines():
            pid,rss=line.split()
            if pid in stats['rssMiB']:stats['rssMiB'][pid]=int(rss)//1024
        if sum(stats['rssMiB'].values())>32768:stats['halt']='training RSS'
        if lm and lm.poll()!=None:stats['halt']='model exited'
        a=achievements()
        if time.time()-last>=300:
            threading.Thread(target=audit,args=(metrics(stats,a),),daemon=True).start()
            last=time.time()
        reason=stats['halt'] or ('dragon killed' if 'minecraft:end/kill_dragon' in (a or []) else 'stop' if Path('STOP').exists() else '')
        if r and r.poll()!=None:reason='runner exited'
        log('monitor',java=j.pid,runner=r.pid if r else None,advancements=a,reason=reason,**stats)
        if reason:break
        if not r and Path('READY').exists():
            try:
                for port in (25641,8909):socket.create_connection(('127.0.0.1',port),1).close()
            except OSError:
                time.sleep(3)
                continue
            r=subprocess.Popen([sys.executable,'-u','code/runner.py'])
        time.sleep(10)
finally:
    if r and r.poll()==None:
        r.terminate()
        try:r.wait(10)
        except subprocess.TimeoutExpired:r.kill()
    if lm and lm.poll()==None:lm.terminate()
    if j.poll()==None:
        j.stdin.write(b'stop\n');j.stdin.flush()
        try:j.wait(90)
        except subprocess.TimeoutExpired:j.terminate()
