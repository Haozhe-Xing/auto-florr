import os,sys,subprocess,time,shutil,json,signal
from pathlib import Path
def check(pid):
    rss=int(subprocess.getoutput(f'ps -o rss= -p {pid}').strip() or '0')/1024
    pressure=int(subprocess.check_output(['sysctl','-n','kern.memorystatus_vm_pressure_level']))
    free=shutil.disk_usage('.').free/2**30
    usage=int(subprocess.check_output(['du','-sk','.']).split()[0])/1024
    with open('resources.jsonl','a') as f:f.write(json.dumps(dict(t=time.time(),pid=pid,rss=rss,pressure=pressure,free=free,used=usage))+'\n')
    return pressure==1 and free>40 and rss<24576 and usage<1024
assert check(os.getpid())
p=subprocess.Popen([sys.executable,'-u',*sys.argv[1:]])
while p.poll() is None:
    try:
        if not check(p.pid) or Path('STOP').exists():raise RuntimeError('resource stop')
    except Exception:
        if p.poll() is None:p.terminate()
        raise
    time.sleep(3)
sys.exit(p.returncode)
