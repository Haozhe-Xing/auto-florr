from pathlib import Path
import json,sys,time,subprocess
import models
def rows(f):return list(map(json.loads,open(f)))
samples=[]
mc=rows('../mc-20261226-160342/steps.jsonl')
for i in [10,11]:
 r=mc[i];samples.append(('mc',r['frame'],r['task'],'W'))
for game in ('lights','coord','dock'):
 root=Path('grid')/('cell-run' if game=='lights' else 'universal-run')/game
 data=rows(root/'events.jsonl')
 for i in (0,1):
    plan=data[2*i+1]['plan']
    screen=data[2*i]['state']
    task=data[1]['plan']['system']+'\n当前目标：'+plan['task']
    if game!='lights':
        task+='\n当前指针像素位置'+str(screen['cursor'])+'，窗口大小'+str(screen['viewport'])
    samples.append((game,str((root/f'{i}.png').resolve()),task,plan['control']))
for i,(g,f,task,target) in enumerate(samples):
 for mode in (['current','brief'] if i%2==0 else ['brief','current']):
    if int(subprocess.check_output(['sysctl','-n','kern.memorystatus_vm_pressure_level']))>1:sys.exit('memory pressure')
    prompt=task if mode=='current' else '只执行当前目标的第一个可行输入，任务可以立即开始时不要等待。\n'+task
    result=models.decide_mlx([f],prompt,mode='Instant',temperature=0,max_tokens=96)
    a=result['action']
    row=dict(game=g,index=i,case=mode,frame=f,target=target,prompt=prompt,result=result)
    with open('probe.jsonl','a') as out:out.write(json.dumps(row,ensure_ascii=False)+'\n')
    print(i,g,mode,target,result['inferSec'],a)
