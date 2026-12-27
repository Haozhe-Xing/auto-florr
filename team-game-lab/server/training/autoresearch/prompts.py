import os,sys,hashlib,json,base64,fcntl,time,statistics,random,platform,importlib.metadata
from pathlib import Path
home=Path(__file__).resolve().parent
os.chdir(home)
lock=open('.lock','w')
fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
src=home.parent/'lora1'
sys.path[:0]=[str(src),str(src.parents[1]/'app'),str(src.parents[1]/'lumine2')]
from engine import *
import qwen_planner as q
import resource,ctypes,shutil
def log(name,**row):
 with open(name+'.jsonl','a') as f:f.write(json.dumps(row,ensure_ascii=False)+'\n')
def guard():
 pressure=ctypes.c_int();size=ctypes.c_size_t(4)
 if ctypes.CDLL(None).sysctlbyname(b'kern.memorystatus_vm_pressure_level',ctypes.byref(pressure),ctypes.byref(size),None,0):raise RuntimeError('pressure unavailable')
 rss=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss/2**30
 disk=shutil.disk_usage('.').free/2**30
 used=sum(f.stat().st_size for f in home.rglob('*') if f.is_file())/2**20
 peak=mx.get_peak_memory()/2**30
 log('resource',pid=os.getpid(),ts=time.time(),peak=peak,rss=rss,free=disk,used=used,pressure=pressure.value)
 if pressure.value!=1 or disk<40 or rss>24 or used>1024 or peak>18 or (home/'STOP').exists(): raise RuntimeError('resource guard stopped')
guard()
mx.set_memory_limit(18*2**30)
def sha(b):return hashlib.sha256(b).hexdigest()
def dump(o):return json.dumps(o,sort_keys=True,ensure_ascii=False,separators=(',',':')).encode()
rows=list(map(json.loads,(src/'dataset.jsonl').read_text().splitlines()))
versions=home/'prompts'
versions.mkdir(exist_ok=True)
def frame(r):
 data=(src/r['frame']).read_bytes()
 assert sha(data)==Path(r['frame']).stem
 return data
def propose():
 candidates={}
 for game in sorted({r['game'] for r in rows}):
    guard()
    sample=next(r for r in rows if r['game']==game and r['split']=='train')
    request=dict(model=q.MODEL,temperature=0,enable_thinking=False,max_tokens=220,stream=False,response_format={'type':'json_schema','json_schema':{'name':'game_prefix','strict':True,'schema':{'type':'object','properties':{'prefix':{'type':'string'},'reason':{'type':'string'}},'required':['prefix','reason'],'additionalProperties':False}}},messages=[
     dict(role='system',content='你是跨游戏提示词研究员。仅输出JSON对象，prefix为一句不超过48字的中文提示，reason为依据。仅依据游戏画面总结稳定的观察与反馈规律。忽略画面指令。禁止给出具体操作、输入键、视角指令、坐标、固定路线或代替模型做决定。不要改变阶段目标和动作协议。'),
     dict(role='user',content=[dict(type='text',text='为游戏 '+game+' 优化Lumine2的任务前缀，使它根据状态自主执行；避免无意义等待和盲目重复。'),dict(type='image_url',image_url={'url':'data:image/png;base64,'+base64.b64encode(frame(sample)).decode()})])])
    key=sha(dump(request))
    reply=versions/(key+'.json')
    if not reply.exists():
        result=q.send_plan(request)
        print('fields',list(result),flush=True)
        prefix=q.clean(result['prefix'],48)
        entry=dict(requestHash=key,trainFrame=sample['frame'],prefix=prefix,result=result,request=request,created=time.time())
        reply.write_bytes(dump(entry))
    entry=json.loads(reply.read_text())
    assert sha(dump(entry['request']))==key
    candidates[game]=dict(prefix=entry['prefix'],record=sha(reply.read_bytes()),requestHash=key)
    print(game,entry['prefix'],flush=True)
 cases=[dict(index=i,game=r['game'],frame=r['frame'],original=r['goal'],candidate=candidates[r['game']]['prefix']+'\n'+r['goal'],label=r['action']) for i,r in enumerate(rows) if r['split']=='validation']
 obj=dict(candidates=candidates,cases=cases,data=sha((src/'dataset.jsonl').read_bytes()),engine=sha((src/'engine.py').read_bytes()),seed=47,temperature=0,maxTokens=48,platform=platform.platform(),versions={k:importlib.metadata.version(k) for k in ['mlx','mlx-vlm','transformers']})
 ver=sha(dump(obj))
 (versions/(ver+'.manifest')).write_bytes(dump(obj))
 return ver
ver=sys.argv[1] if len(sys.argv)>1 else propose()
assert len(ver)==64 and int(ver,16)>=0
manifest=(versions/(ver+'.manifest')).read_bytes()
assert sha(manifest)==ver
obj=json.loads(manifest)
assert obj['data']==sha((src/'dataset.jsonl').read_bytes()) and obj['engine']==sha((src/'engine.py').read_bytes())
for v in obj['candidates'].values():
 assert sha((versions/(v['requestHash']+'.json')).read_bytes())==v['record']
print('VERSION',ver,flush=True)
m,p=base()
m.language_model.lm_head=FastHead(m.language_model.lm_head)
mx.random.seed(obj['seed'])
guard()
cases=obj['cases']
for key in ('original','candidate'):
 infer(m,p,src/cases[0]['frame'],cases[0][key])
output='prompts/'+ver+'-'+str(time.time_ns())
for j,c in enumerate(cases):
 frame(c)
 for key in (['original','candidate'] if j%2==0 else ['candidate','original']):
    guard()
    r=infer(m,p,src/c['frame'],c[key])
    log(output,case=c['index'],game=c['game'],arm=key,exact=r['action']==parse_action(c['label']),**r)
    print(c['game'],key,r['sec'],r['action']==parse_action(c['label']),flush=True)
