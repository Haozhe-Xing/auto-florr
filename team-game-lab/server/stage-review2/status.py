from pathlib import Path
import json,time,subprocess
base=Path.home()/'.dsh/team-game'
root=base/'training/autoresearch/ongoing'
def load(p):
 try:return json.loads(p.read_text())
 except (ValueError,OSError):return {}
def dt(t):return time.strftime('%m-%d %H:%M:%S',time.localtime(t))
def cmd(*args):return subprocess.check_output(args,text=True).strip()
print('服务器',cmd('sysctl','-n','machdep.cpu.brand_string'),int(cmd('sysctl','-n','hw.memsize'))//2**30,'GiB 统一内存')
print('当前内存压力等级',cmd('sysctl','-n','kern.memorystatus_vm_pressure_level'),'（1 正常，2 警告，4 严重）',cmd('sysctl','-n','vm.swapusage'))
d=load(root/'idle.json')
print('训练调度',dt(d.get('time',0)),d.get('state'),d.get('run',''),d.get('reason',[]))
m=d.get('metrics') or {}
if m:print('调度采样 · 空闲及非活跃页',m.get('ram'),'GiB，集成图形核心利用率',m.get('gpu'),'%，剩余磁盘',m.get('free'),'GiB')
for p in sorted(root.glob('runs/[0-9]*/report.json'),key=lambda p:p.stat().st_mtime)[-2:]:
 print('训练',p.parent.name,load(p).get('status'),p)
for kind,folder in [('正式',base/'app/guides/qwen'),('测试',base/'stage-review2/test-cache')]:
 files=sorted(folder.glob('progress/sessions/*.json'),key=lambda p:p.stat().st_mtime)
 for p in files[-3:]:
    r=load(p)
    print(kind,dt(p.stat().st_mtime),r.get('game'),r.get('slot'),r.get('task'),r.get('evidence'),p)
for run in sorted((base/'stage-review2').glob('*/native.jsonl')):
    try:rows=[json.loads(line) for line in run.read_text().splitlines() if line]
    except (OSError,ValueError):continue
    print('实测输入',run.parent.name,len(rows),'步，未产生输入',sum(not r.get('commands') for r in rows),'步，忽略',sum(bool(r.get('ignored')) for r in rows),'步')
batch=root.parents[1]/'batch01'
if (batch/'stats.json').exists():
    data=load(batch/'stats.json')
    print('另一个采集批次',batch,'游戏数',len(data),'训练条数',sum(v.get('train',0) for v in data.values()),'验证条数',sum(v.get('valid',0) for v in data.values()))
