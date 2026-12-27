import os,sys,subprocess,shutil,json,re,urllib.request,time,threading,signal,fcntl,ctypes
from pathlib import Path
home=Path(__file__).resolve().parents[1]
root=home.parents[2]
def cmd(*args):
 return subprocess.check_output(args,timeout=3,text=True,stderr=subprocess.DEVNULL)
def write(path,data):
 tmp=path.with_suffix('.tmp')
 tmp.write_text(json.dumps(data,ensure_ascii=False,indent=2))
 os.replace(tmp,path)
def state(label,**info):
 write(home/'idle.json',dict(time=time.time(),pid=os.getpid(),state=label,**info))
def reasons(d,active=False):
 checks=[(d['stop'],'stop'),(d['service'],'service'),(d['hid']<90,'desktop'),(d['pressure']!=1,'pressure'),(d['free']<45,'disk'),(d['ram']<24,'ram'),(d['cpu']>0.45 if active else d['cpu']>0.25,'cpu'),(not active and d['gpu']>=35,'gpu'),(d['connections'],'inference'),(d['used']>=900,'quota')]
 return [r for flag,r in checks if flag]
def busy(s):
 return bool(s['running'] or s['autoLoop'] or s.get('mcLoop') or any(x.get('state') not in ('stopped','failed','paused','done') for x in s.get('background',{}).get('jobs',[])))
def serving_other(net,processes,owner):
 # Only exempt loopback clients whose PID belongs to this worker tree.
 children={owner}
 parents=[tuple(map(int,line.split())) for line in processes.splitlines() if line.strip()]
 while True:
    extra={pid for pid,parent in parents if parent in children}-children
    if not extra:break
    children.update(extra)
 sockets=[line.split() for line in net.splitlines() if 'ESTABLISHED' in line]
 local=set()
 for a in sockets:
    if len(a)>10 and a[3].startswith(('127.0.0.1.','::1.')) and a[10].split(':')[-1] in {str(pid) for pid in children}:
        local.add((a[4],a[3]))
 return any(len(a)>=6 and re.search(r'\.(8909|891[0-9]|11434)$',a[3]) and (a[3],a[4]) not in local for a in sockets)
def sample(active=False):
 if (home/'STOP').exists() or (home.parent/'STOP').exists():return ['stop'],{}
 with urllib.request.urlopen('http://127.0.0.1:8791/api/state',timeout=1.5) as r:s=json.load(r)
 if busy(s) or (root/'app/.command-pgid').exists():return ['service'],{}
 hid=int(re.search('HIDIdleTime" = (\\d+)',cmd('ioreg','-r','-c','IOHIDSystem'))[1])/1e9
 vm=cmd('vm_stat')
 free=sum(int(re.search('Pages '+x+r':\s+(\d+)',vm)[1]) for x in ('inactive','free'))*int(re.search(r'page size of (\d+)',vm)[1])/2**30
 gpu=0 if active else max(map(int,re.findall(r'"Device Utilization %"=(\d+)',cmd('ioreg','-r','-c','AGXAccelerator'))))
 net=cmd('netstat','-anv','-p','tcp')
 serving=serving_other(net,cmd('ps','-A','-o','pid=,ppid=') if active else '',os.getpid() if active else -1)
 ps=cmd('ps','-A','-o','pcpu=,comm=')
 cpu=sum(float(line.split()[0]) for line in ps.splitlines() if line.strip())/100/os.cpu_count()
 if not active and any('omlx-server' in x and float(x.split()[0])>15 for x in ps.splitlines()):serving=True
 used=int(cmd('du','-sk',str(home)).split()[0])/1024 if not active else 0
 d=dict(stop=False,service=False,hid=round(hid,2),pressure=int(cmd('sysctl','-n','kern.memorystatus_vm_pressure_level')),free=round(shutil.disk_usage(home).free/2**30,2),ram=round(free,2),cpu=round(cpu,3),gpu=gpu,connections=serving,used=round(used,2))
 return reasons(d,active),d
class YieldNow(BaseException):pass
def monitor():
 while not done.wait(2):
    try:r,d=sample(True)
    except Exception as e:r,d=['probe'],dict(error=str(e)[:120])
    if r:
        state('yield',reason=r,metrics=d)
        os.kill(os.getpid(),signal.SIGUSR1)
        return
def interrupt(*args):raise YieldNow()
def dispatch():
 os.chdir(home)
 lock=open('idle.lock','a')
 fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
 from notice import flush
 flush()
 try:r,d=sample()
 except Exception as e:state('waiting',reason=['probe'],error=str(e)[:160]);return
 if r:state('waiting',reason=r,metrics=d);return
 state('starting',metrics=d)
 signal.signal(signal.SIGUSR1,interrupt)
 signal.signal(signal.SIGTERM,interrupt)
 threading.Thread(target=monitor,daemon=True).start()
 try:
    sys.path.insert(0,str(home))
    import worker
    worker.run()
 except YieldNow:print('yield',flush=True)
 except Exception as e:
    state('error',error=str(e)[:200])
    raise
 finally:done.set()
done=threading.Event()
if __name__=='__main__':dispatch()
