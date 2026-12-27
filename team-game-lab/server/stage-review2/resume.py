import sys,os,time,json,uuid,fcntl
from pathlib import Path
base=Path.home()/'.dsh/team-game'
training=base/'training/autoresearch/ongoing'
sys.path[0:0]=['/Applications/AutoPlay.app/Contents/Resources',str(training/'idle')]
import watch,qwen_planner as q,web_agent as w,ego_driver as ego,models
q.CACHE=Path.cwd()/'test-cache'
def gap():
    start=time.time()
    while time.time()-start<600:
        import subprocess,re
        gpu=max(map(int,re.findall(r'"Device Utilization %"=(\d+)',watch.cmd('ioreg','-r','-c','AGXAccelerator'))))
        if gpu>=35:
            time.sleep(.55)
            continue
        reasons,d=watch.sample()
        if not reasons:
            with (training/'idle.lock').open('r') as lock:
                try:fcntl.flock(lock,fcntl.LOCK_SH|fcntl.LOCK_NB)
                except BlockingIOError:pass
                else:
                    print('idle',time.strftime('%T'),d['ram'],d['gpu'],flush=True)
                    return
        time.sleep(1)
    raise RuntimeError('busy')
def wrap(fn,label):
    def call(*a,**kw):
        gap()
        st=time.time()
        r=fn(*a,**kw)
        print(label, round(time.time()-st,2),str(r.get('stage','')),str(r.get('assessment',''))[:100],flush=True)
        return r
    return call
q.send_plan=wrap(q.send_plan,q.MODEL)
models.decide=wrap(models.decide,'Lumine2')
print('INSTALLED',q.__file__,flush=True)
env=os.environ.copy()
for g,name,goal in [('mine','Minesweeper','增加安全格计数'),('lights','Lights Out','减少亮灯数量')]:
    folder=Path.cwd()/(g+'-'+uuid.uuid4().hex[:6])
    folder.mkdir()
    space='StageReview-'+uuid.uuid4().hex
    try:
        with ego.local_page(g) as url:
            game=dict(id=g,name=name)
            r=w.play(game,url,2,'[resume=deploy] '+goal,space,env,folder)
            print('RESULT',r,flush=True)
            row=json.loads((folder/'native.jsonl').read_text().splitlines()[0])
            for line in (folder/'native.jsonl').read_text().splitlines():
                row=json.loads(line)
                print('INPUT',row['modelKeys'],row['mouse'],row['ignored'],flush=True)
    except Exception as e:print('ERROR',type(e).__name__,str(e)[:140],flush=True)
    finally:ego.finish(space,env)
