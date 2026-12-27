"""Run one WorkBuddy feedback cycle. Serial, no background scheduler or deployment."""
import sys,os,json,shutil,subprocess,time,fcntl
from pathlib import Path
home=Path(__file__).resolve().parent
os.chdir(home)
lock=open('.cycle.lock','w')
fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
def lines(path):
 return [json.loads(x) for x in path.read_text().splitlines()] if path.is_file() else []
def summarize(folder):
 folds=lines(folder/'folds.jsonl')
 return [dict(params=r['config'],heldout_ratio=r['relative_ce']) for r in folds]
def guard():
 if (home/'STOP').exists() or shutil.disk_usage(home).free<40*2**30:raise SystemExit('stopped')
 if sum(p.stat().st_size for p in home.rglob('*') if p.is_file())>900*2**20: raise SystemExit('disk limit')
 if subprocess.check_output(['sysctl','-n','kern.memorystatus_vm_pressure_level']).strip()!=b'1':raise SystemExit('memory pressure')
cli='/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs'
feedback=summarize(home)
for path in sorted(home.glob('round-*')):feedback+=summarize(path)
for round_index in range(2):
 guard()
 target=home/('round-'+str(time.time_ns()))
 target.mkdir()
 question=('冻结Lumine2，输出头LoRA。22条训练，按游戏整组留一。heldout_ratio为留一动作交叉熵除以原版，越低越好，任一超过1就淘汰。'
 '最终合并再量化，无额外推理分支。请根据以下历史结果提出两个不同且未试过的参数组，优先最差游戏泛化，勿输出代码。只用JSON，字段顺序rank,lr,epochs,kl,hypothesis。'+json.dumps(feedback[-8:]))
 cmd=['node',cli,'--agents',(home/'agent.json').read_text(),'--agent','lumine-research','--tools','','--strict-mcp-config','--max-turns','2','--model','custom-local:auto','--output-format','json','-p',question]
 with (target/'proposal.json').open('w') as out:
    subprocess.run(cmd,stdout=out,timeout=150,check=True)
 guard()
 with (target/'research.log').open('w') as out:
    subprocess.run([sys.executable,'-u',str(home/'research.py'),str(target)],stdout=out,stderr=subprocess.STDOUT,check=True,timeout=700)
 from gate import evaluate
 evaluate(target)
 result=summarize(target)
 feedback+=result
 print(target.name,result,flush=True)
 if (target/'matches.jsonl').exists():break
