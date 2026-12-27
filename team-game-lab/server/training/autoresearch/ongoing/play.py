import hashlib
from engine import *
import web_agent as w,ego_driver as ego,models,uuid,re
from http.server import ThreadingHTTPServer,BaseHTTPRequestHandler
import threading
from contextlib import contextmanager
@contextmanager
def fixture(game,seed):
 html=(ego.ASSETS/'games-local'/(game+'.html')).read_text()
 # Replay identical random layouts without changing physics, scores or controls.
 init='let replaySeed='+str(seed)+';Math.random=()=>((replaySeed=(Math.imul(replaySeed,1664525)+1013904223)>>>0)/4294967296);'
 html=html.replace('<script>', '<script>'+init,1).encode()
 class Handler(BaseHTTPRequestHandler):
    def log_message(self,*a):pass
    def do_GET(self):
        self.send_response(200);self.send_header('Content-Type','text/html;charset=utf-8')
        self.send_header('Content-Length',str(len(html)));self.end_headers();self.wfile.write(html)
 with ThreadingHTTPServer(('127.0.0.1',0),Handler) as server:
    t=threading.Thread(target=server.serve_forever,args=(.1,),daemon=True);t.start()
    try:yield 'http://127.0.0.1:'+str(server.server_port)
    finally:server.shutdown();t.join()
from harvest import metric
from pathlib import Path
goals=dict(lights='让亮灯数量减少。',mine='翻开一个未揭开的安全格。',coord='让圆点命中数增加。',target='取得一次有效命中。')
def play(m,p,folder,game,seed,arm,prefix,count,guard):
 env=os.environ.copy()
 env.pop('PYTHONPATH',None)
 space='AutoResearch-'+uuid.uuid4().hex
 path=Path(arm)/game
 path.mkdir(parents=True,exist_ok=True)
 rows=[]
 try:
    with fixture(game,seed) as origin:
        f=path/'0.png'
        s=w.browser_step(space,dict(url=origin+'/',origin=origin,frame=str(f.resolve())),env)
        for i in range(count):
            guard()
            goal=prefix+'当前目标：'+goals[game]+f"。当前指针像素位置{s['cursor']}，窗口大小{s['viewport']}"
            if arm=='collect' and rows:
                last=rows[-1]
                goal+=f"。上一步实际输入：{last['proof']['applied'] or '无'}，得分变化：{last['delta']}。依据当前画面自主决定下一步，仅在需要等待时保持静止。"
            out=infer(m,p,f,goal)
            a=out.get('action') or {}
            nf=path/f'{i+1}.png'
            t=w.browser_step(space,dict(origin=origin,frame=str(nf.resolve()),cursor=s['cursor'],action=a),env)
            delta=metric(game,t['hud'])-metric(game,s['hud'])
            ok=bool(a and t['applied'] and not t['ignored'] and not t.get('blocked') and delta>0 and 'BOOM' not in t['hud'] and f.read_bytes()!=nf.read_bytes())
            record=dict(game=game,arm=arm,seed=seed,frame=str(f),after=str(nf),sha=hashlib.sha256(f.read_bytes()).hexdigest(),step=i,goal=goal,result=out,accepted=ok,delta=delta,proof=dict(before=s['hud'],after=t['hud'],applied=t['applied'],ignored=t['ignored'],cursor=s['cursor'],end=t['cursor']))
            with open('capture.jsonl' if arm=='collect' else 'live.jsonl','a') as log:log.write(json.dumps(record,ensure_ascii=False)+'\n')
            print(game,arm,i,delta,out['sec'],flush=True)
            rows.append(record)
            s,f=t,nf
            if w.END.search(t['hud']):break
 finally:ego.finish(space,env)
 return rows
