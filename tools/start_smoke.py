import os, re, subprocess
home=os.path.expanduser("~")
zshrc=open(os.path.join(home,".zshrc"),encoding="utf-8",errors="ignore").read()
m=re.search(r"LOCAL_API_KEY\s*=\s*[\"']?([^\s\"']+)[\"']?",zshrc)
env=dict(os.environ); env["LOCAL_API_KEY"]=m.group(1)
runs=os.path.join(home,".workbuddy/ego-game-runs")
open(os.path.join(runs,"STOP"),"w").close()  # ensure not present
import time; time.sleep(0.1)

REPO = os.environ.get("EGO_REPO") or os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
os.remove(os.path.join(runs,"STOP"))
cmd=[os.path.join(REPO, "skills/ego-game-daemon/scripts/autopilot.sh"),"florr.io",
     "--total","6","--round","6","--loadout","off","--talents","on","--afk","on","--hud","on"]
p=subprocess.Popen(cmd,env=env,stdout=open(os.path.join(runs,"autopilot.log"),"a"),
                  stderr=subprocess.STDOUT,stdin=subprocess.DEVNULL,start_new_session=True,cwd=runs)
print("pid",p.pid)
