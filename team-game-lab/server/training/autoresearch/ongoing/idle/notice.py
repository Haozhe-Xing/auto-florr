"""DSH Personal Agent direct-message completion receipts."""
import hashlib,json,time,os,http.client
from pathlib import Path
home=Path(__file__).resolve().parents[1]
gateway=Path.home()/'.dsh/data/dsh-gateway'
def read(p):return json.loads(p.read_text())
def save(p,x):
 tmp=p.with_suffix('.new')
 tmp.write_text(json.dumps(x,ensure_ascii=False))
 os.replace(tmp,p)
def call(endpoint,data=None):
 token=(gateway/'token').read_text().strip()
 conn=http.client.HTTPConnection('127.0.0.1',8790,timeout=12)
 try:
    conn.request('GET' if data is None else 'POST','/api/'+endpoint,None if data is None else json.dumps(data),{'Content-Type':'application/json','Authorization':'Bearer '+token})
    r=conn.getresponse()
    b=json.loads(r.read())
    if r.status!=200 or not b.get('ok'):raise RuntimeError('gateway unavailable')
    return b
 finally:conn.close()
def ident(x):return hashlib.sha256(x.encode()).hexdigest()
def recipient(code):
 channel=call('health')['channels']['imessage']
 if not all(channel.get(k) for k in ['on','personal','directOnly','dbReadable']):raise RuntimeError('personal unavailable')
 matches=[h for h in channel['handles'] if ident(h)==code]
 if len(matches)!=1:raise ValueError('recipient unavailable')
 return matches[0]
def message(run):
 d=read(run/'report.json')
 fb=d['feedback'];t=fb['latency']
 result='未通过验收' if d['status']=='rejected' else '待独立复核'
 games={'coord':'坐标点击','lights':'灭灯','mine':'扫雷','target':'限时点击'}
 scores='，'.join(f"{games[k]} {int(v['base'])}→{int(v['candidate'])}" for k,v in fb['scores'].items())
 idle=''
 log=run/'live.jsonl'
 if log.is_file():
    rows=[json.loads(line) for line in log.read_text().splitlines() if line.strip()]
    counts=[]
    for arm in ('base','candidate'):
        part=[r for r in rows if r.get('arm')==arm and 'applied' in r.get('proof',{})]
        if part:counts.append(f"{sum(not r['proof']['applied'] for r in part)}/{len(part)}")
    if len(counts)==2:idle='\n未产生输入的步数（基线→候选）　'+'→'.join(counts)
 return (f"AutoPlay · Lumine 2 第 {run.name} 轮训练和复现检查已完成。{result}，线上版本未变。\n"
         f"实测得分变化（基线→候选）　{scores}\n单步中位耗时 {float(t['base'][0]):.3f}→{float(t['candidate'][0]):.3f} 秒。{idle}")
def deliver(run,code):
 ledger=run/'notice.json'
 old=read(ledger) if ledger.exists() else {}
 if old.get('status')=='sent' or old.get('next',0)>time.time():return
 text=message(run)
 target=recipient(code)
 replies=read(gateway/'state.json')['adapters']['imessage']['recentReplies']
 if any(x.get('handle')==target and x.get('text')==text for x in replies):
    save(ledger,dict(status='sent',at=time.time(),via='receipt'));return
 if old.get('status')=='sending':return
 save(ledger,dict(status='sending',at=time.time()))
 call('push',dict(platform='imessage',chatId=target,text=text))
 save(ledger,dict(status='sent',at=time.time(),via='dsh-personal'))
def flush():
 try:
    cfg=read(home/'idle/recipient.json')
    for flag in sorted((home/'runs').glob('[0-9]*/verified.ok')):
        if int(flag.parent.name)>cfg['after']:
            deliver(flag.parent,cfg['recipient'])
 except FileNotFoundError:return
 except Exception as e:print('DSH notification deferred',type(e).__name__,flush=True)
