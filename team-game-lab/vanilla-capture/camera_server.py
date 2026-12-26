from pathlib import Path
import os,sys,time
sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
import mc_server as mc
if mc.port_open(25565): raise SystemExit("port occupied")
r,w=os.pipe()
os.dup2(r,0)
os.close(r)
result=mc.start()
print(result,flush=True)
if not result.get('ok') or result.get('reused'): sys.exit(1)
os.close(0)
pid=mc.managed_pid()
online=set()
log=mc.SERVER_DIR/'logs/latest.log'
with log.open() as f:
 while True:
    line=f.readline()
    if not line:
        os.kill(pid,0)
        time.sleep(.15)
        continue
    if '[Server thread/INFO]: ' not in line: continue
    event=line.strip().split('[Server thread/INFO]: ',1)[1]
    for name in ['AutoPlayBot','AutoPlayCam']:
        if event.startswith(name+'[/127.0.0.1:') and 'logged in with entity id' in event:
            online.add(name)
        if event==name+' left the game': online.discard(name)
        if event==name+' joined the game' and name in online:
            if name=='AutoPlayCam': os.write(w,b'gamemode spectator AutoPlayCam\n')
            if len(online)==2: os.write(w,b'spectate AutoPlayBot AutoPlayCam\n')
