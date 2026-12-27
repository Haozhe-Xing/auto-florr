import json,subprocess,os,re,collections,hashlib,time
from pathlib import Path
from harvest import read
def send(path,x):
 tmp=path.with_name(path.name+'.partial')
 tmp.write_text(json.dumps(x,ensure_ascii=False,sort_keys=True,indent=2))
 tmp.replace(path)
def validate(result):
 cfg=json.JSONDecoder().raw_decode(result[result.index('{'):])[0]
 if not isinstance(cfg,dict):raise ValueError('object')
 for key in ('params','config','training','lora','hyperparameters'):
    if isinstance(cfg.get(key),dict):cfg={**cfg[key],**cfg}
 games=cfg.get('priority')
 if not isinstance(games,list) or len(games)!=2 or not all(isinstance(g,str) for g in games) or len(set(games))!=2 or not set(games)<={'lights','mine','coord'}:raise ValueError('priority')
 for key,lo,hi in [('lr',1e-5,.0006),('kl',0,1),('epochs',2,6),('rank',4,8)]:
    v=cfg.get(key)
    if type(v) not in (int,float) or not lo<=v<=hi or (key in ('rank','epochs') and type(v)!=int):raise ValueError(key)
 if cfg['rank'] not in (4,8):raise ValueError('rank')
 if not isinstance(cfg.get('idea'),str) or not 0<len(cfg['idea'].strip())<=180:raise ValueError('idea')
 return {k:cfg[k] for k in ('priority','rank','lr','epochs','kl','idea')}

def propose(home,folder,rows,seed):
 history=[]
 for p in sorted((home/'runs').glob('*/report.json'))[-4:]:
    try:history.append(json.loads(p.read_text())['feedback'])
    except (ValueError,KeyError):continue
 counts=collections.Counter(x['game'] for x in rows if x['split']=='train')
 definition={'lumine-research':dict(description='AutoPlay 跨游戏训练研究员',prompt='在隔离的本地游戏中选择自主采集方向与一个低风险LoRA实验。只输出JSON，不输出命令或代码。保持跨游戏泛化、推理速度、阶段规划分工。')}
 question=f"""轮次种子 {seed}。Lumine2 量化冻结，训练输出头，限制KL，合并量化。按游戏留一交叉验证，越低越好，各游戏损失比不超过1。旧训练集rank4 lr0.00005 epochs2 kl0.05最坏比1.00046，当前可采集游戏训练条数 {dict((g,counts[g]) for g in sorted(set(counts)&{"lights","mine","coord"}))}。最近结果 {history}。请选择本轮优先自主采集的两个不同本地游戏，lights为键盘灭灯，mine为网格扫雷，coord为坐标点击。所有字段放在顶层，禁止嵌套，输出单个JSON，priority为两个游戏ID数组，rank为4或8，lr为0.00001到0.0006，epochs为2到6，kl为0到1，idea为不超过50字的跨游戏提示词优化方向。优先覆盖稀缺样本，不重复历史配置，不提供具体游戏操作。"""
 cli='/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs'
 send(folder/'agent-request.json',dict(agents=definition,prompt=question,model='custom-local:auto'))
 cmd=['node',cli,'--agents',json.dumps(definition,ensure_ascii=False),'--agent','lumine-research','--tools','','--strict-mcp-config','--max-turns','2','--model','custom-local:auto','--output-format','json','-p',question]

 for attempt in range(2):
    try:
        raw=json.loads(subprocess.check_output(cmd,timeout=150))
        record=raw[-1]
        result=record.get('result')
        send(folder/'agent-response.json',dict(session=record.get('session_id'),model=next((v.get('providerData',{}).get('model') for v in raw if isinstance(v.get('providerData'),dict)),None),result=result))
        cfg=validate(result)
    except (ValueError,TypeError,AttributeError,IndexError) as exc:
        send(folder/f'invalid-{attempt}.json',dict(prompt=cmd[-1],response=locals().get('result'),error=str(exc)[:100]))
        cmd[-1]=question+' 上次格式校验失败。重新生成，必须包含 priority,rank,lr,epochs,kl,idea 六个顶层字段。'
        send(folder/'retry-request.json',dict(prompt=cmd[-1]))
        continue
    send(folder/'proposal.json',cfg)
    return cfg
 raise InvalidProposal('配置连续两次未通过校验，跳过本轮')
class InvalidProposal(ValueError):pass
