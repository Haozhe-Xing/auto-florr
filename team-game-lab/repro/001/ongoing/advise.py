import json,subprocess,os,re,collections,hashlib,time
from pathlib import Path
from harvest import read
def send(path,x):path.write_text(json.dumps(x,ensure_ascii=False,sort_keys=True,indent=2))
def propose(home,folder,rows,seed):
 history=[json.loads(p.read_text())['feedback'] for p in sorted((home/'runs').glob('*/report.json'))[-4:]]
 counts=collections.Counter(x['game'] for x in rows if x['split']=='train')
 definition={'lumine-research':dict(description='AutoPlay 跨游戏训练研究员',prompt='在隔离的本地游戏中选择自主采集方向与一个低风险LoRA实验。只输出JSON，不输出命令或代码。保持跨游戏泛化、推理速度、阶段规划分工。')}
 question=f"""轮次种子 {seed}。Lumine2 量化冻结，训练输出头，限制KL，合并量化。按游戏留一交叉验证，越低越好，各游戏损失比不超过1。旧训练集rank4 lr0.00005 epochs2 kl0.05最坏比1.00046，新训练条数 {dict(counts)}。最近结果 {history}。请选择本轮优先自主采集的两个不同本地游戏，lights为键盘灭灯，mine为网格扫雷，coord为坐标点击。输出单个JSON，priority为两个游戏ID数组，rank为4或8，lr为0.00001到0.0006，epochs为2到6，kl为0到1，idea为不超过50字的跨游戏提示词优化方向。优先覆盖稀缺样本，不重复历史配置，不提供具体游戏操作。"""
 cli='/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs'
 send(folder/'agent-request.json',dict(agents=definition,prompt=question,model='custom-local:auto'))
 cmd=['node',cli,'--agents',json.dumps(definition,ensure_ascii=False),'--agent','lumine-research','--tools','','--strict-mcp-config','--max-turns','2','--model','custom-local:auto','--output-format','json','-p',question]
 raw=json.loads(subprocess.check_output(cmd,timeout=150))
 result=raw[-1]['result']
 send(folder/'agent-response.json',dict(session=raw[-1]['session_id'],model=raw[2]['providerData']['model'],result=result))
 cfg=json.JSONDecoder().raw_decode(result[result.index('{'):])[0]
 assert len(cfg['priority'])==2 and len(set(cfg['priority']))==2 and set(cfg['priority'])<={'lights','mine','coord'}
 assert cfg['rank'] in [4,8] and type(cfg['epochs'])==int and 2<=cfg['epochs']<=6 and 1e-5<=cfg['lr']<=.0006 and 0<=cfg['kl']<=1
 assert type(cfg['idea'])==str and len(cfg['idea'])<=180
 send(folder/'proposal.json',cfg)
 return cfg
