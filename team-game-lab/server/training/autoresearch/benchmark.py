import hashlib
from engine import *
import web_agent as w,ego_driver as ego,models,uuid,re
from http.server import ThreadingHTTPServer,BaseHTTPRequestHandler
import threading
from contextlib import contextmanager
goals={'lights':'用方向键将蓝框移到最近的亮灯上，按空格关掉这盏灯。','coord':'点击画面左上方的青色圆点。','mine':'点击棋盘中尚未翻开的左上角格子，如果已翻开则选相邻安全格。','target':'点击画面中的青色圆点得分。'}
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
def evaluate(m,p,head,merged,guard,log):
 env=os.environ.copy()
 env.pop('PYTHONPATH',None)
 seed=20261227
 m.language_model.lm_head=FastHead(head);infer(m,p,"../lora1/matches/lights/original/0.png","warmup")
 for no,game in enumerate(['lights','coord','mine','target']):
    variants=['fast','merged']
    for arm in variants[no%2:]+variants[:no%2]:
        guard()
        folder=Path('matches',game,arm).resolve()
        if (folder/'done').exists():continue
        folder.mkdir(exist_ok=True,parents=True)
        m.language_model.lm_head=FastHead(merged if arm=='merged' else head)
        space='AutoPlay-'+uuid.uuid4().hex
        try:
            with fixture(game,seed) as origin:
                frame=folder/'0.png'
                s=w.browser_step(space,dict(url=origin+'/',origin=origin,frame=str(frame)),env)
                for i in range(3):
                    guard()
                    task='当前目标：'+goals[game]
                    if game!='lights':task+=f"。当前指针像素位置{s['cursor']}，窗口大小{s['viewport']}"
                    start=time.monotonic()
                    if arm=='original':
                        out=models.decide_mlx([str(frame)],task,mode='Instant',temperature=0,max_tokens=48)
                    else:out=infer(m,p,frame,task)
                    duration=round(time.monotonic()-start,3)
                    act=out.get('action') or {}
                    nextfile=folder/f'{i+1}.png'
                    after=w.browser_step(space,dict(origin=origin,frame=str(nextfile),cursor=s['cursor'],action=act),env)
                    log('matches',game=game,arm=arm,step=i,seed=seed,goal=task,frame=str(frame.relative_to(Path.cwd())),sha=hashlib.sha256(frame.read_bytes()).hexdigest(),before=s['hud'],after=after['hud'],sec=duration,result=out,sent=after['applied'],ignored=after['ignored'])
                    print(game,arm,i,duration,after['applied'],after['ignored'][:1],after['hud'].splitlines()[0][:28])
                    s,frame=after,nextfile
                    if w.END.search(s['hud']):break
                (folder/'done').touch()
        finally:ego.finish(space,env)
