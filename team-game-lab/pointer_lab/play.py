"""Independent local Ego Lite games. Only training demonstrations use DOM coordinates."""
import json, os, sys, uuid, subprocess, threading, signal
from pathlib import Path
from http.server import ThreadingHTTPServer
from functools import partial

sys.path.insert(0, str(Path.home() / ".dsh/team-game/app"))
import ego_driver as ego

GAMES = ("star", "orchard", "switch", "harbor")
JS = """
const task=await createTaskSpace(d.space),p=task.page('p1');
await p.goto(d.url);await p.snapshot();
if(await p.url()!==d.url)throw Error('Unexpected game page');
const size=await p.evaluate(()=>[innerWidth,innerHeight]);
for(let i=0;i<d.n;i++){
 const index=d.game+'-'+d.seed+'-'+i;
 const read=()=>p.evaluate(()=>Number(document.querySelector('#score').textContent));
 const before=await read();
 const origin=await p.evaluate(g=>{
  const r=document.querySelector(g==='harbor'?'#ship':'#field').getBoundingClientRect();
  return [Math.round(r.x+r.width/2),Math.round(r.y+r.height/2)];
 },d.game);
 await p.mouse.move(...origin,{label:'Start'});
 if(d.save)await p.screenshot({path:d.path+'/'+index+'.png'});
 let command=d.actions[index];
 const label=()=>p.evaluate(()=>{
   const el=document.querySelector('#goal');if(!el)return null;
   const r=el.getBoundingClientRect();
   return [Math.round(r.x+r.width/2),Math.round(r.y+r.height/2),Math.round(r.width)];
 });
 if(d.teacher){const [x,y]=await label();command={x,y,press:true}}
 if(command){
   const {x,y,press}=command;
   if(!Number.isInteger(x)||!Number.isInteger(y)||x<=0||x>=size[0]||y<=0||y>=size[1])throw Error('outside viewport');
   const drag=d.game==='harbor'&&press;
   if(drag)await p.mouse.down();
   try{
     for(let s=1;s<=4;s++)await p.mouse.move(Math.round(origin[0]+(x-origin[0])*s/4),Math.round(origin[1]+(y-origin[1])*s/4),{label:'Aim'});
     if(press&&!drag)await p.mouse.click(x,y,{label:'Select'});
   }finally{if(drag)await p.mouse.up()}
 }
 const after=await read();
 const target=await label();
 console.log('ROW '+JSON.stringify({index,game:d.game,origin,size,command,target,before,after,hit:after===before+1}));
 if(i+1<d.n)await p.keyboard.press('n');
}
"""


def play(folder, game, seed, n, teacher, save, actions):
    if game not in GAMES:
        raise ValueError(game)
    name = "Pointer-" + uuid.uuid4().hex
    folder.mkdir(exist_ok=True)
    with ThreadingHTTPServer(
        ("127.0.0.1", 0),
        partial(ego.QuietHandler, directory=str(Path(__file__).parent)),
    ) as srv:
        thread = threading.Thread(target=srv.serve_forever, args=(0.1,), daemon=True)
        thread.start()
        try:
            url = (
                f"http://127.0.0.1:{srv.server_port}/arena.html?game={game}&seed={seed}"
            )
            d = dict(
                space=name,
                url=url,
                game=game,
                seed=seed,
                n=n,
                path=str(folder.resolve()),
                teacher=teacher,
                save=save,
                actions=actions,
            )
            p = subprocess.run(
                [ego.EGO, "nodejs"],
                input="const d=" + json.dumps(d) + ";\n" + JS,
                text=True,
                capture_output=True,
                timeout=180,
            )
            lines = (p.stdout + "\n" + p.stderr).splitlines()
            rows = [json.loads(l[4:]) for l in lines if l.startswith("ROW ")]
            if p.returncode or len(rows) != n:
                raise RuntimeError(
                    next(
                        (l[:190] for l in lines if "Error" in l),
                        "incomplete " + str(len(rows)),
                    )
                )
            return rows
        finally:
            srv.shutdown()
            thread.join()
            ego.finish(name, os.environ)


if __name__ == "__main__":

    def stop(signum, frame):
        raise SystemExit(128 + signum)

    signal.signal(signal.SIGTERM, stop)
    folder = Path(sys.argv[1])
    seed, n = map(int, sys.argv[2:4])
    teacher = sys.argv[4] == "teach"
    actions = {} if teacher else json.loads(Path(sys.argv[4]).read_text())
    for game in GAMES:
        rows = play(folder, game, seed, n, teacher, True, actions)
        (folder / (game + ".json")).write_text(json.dumps(rows))
        print(game, sum(r["hit"] for r in rows), len(rows), flush=True)
