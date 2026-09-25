#!/usr/bin/env python3
"""短程"压缩排练"：用被压缩的时间参数，在几分钟内把「服务端繁忙一整夜」这条路径跑一遍。

为什么要它：本次改写了 daemon.mjs 的 loading 分支（攒耐心 + 闸门退避），
单测只能证明那个纯逻辑模块对，**证明不了 daemon 里那段接线跑起来不抛错**。
而错误恰好只会在这条路上出现（页面停在「连接中」时才走到），平时看不见。
所以用压缩参数把几小时的时序挤进几分钟：
  --loading-wait 20000        每步等 20s（原 45s）
  --loading-first-reload 60000 攒 60s 耐心就申请刷（原 ≈9 分钟）
  --reload-backoff 60000       首次退避 60s（原 5 分钟）
  --reload-backoff-max 180000  封顶 180s（原 60 分钟）
  --reload-wait-tick 20000     被拦下时每 20s 回来看一眼（原 3 分钟）
预期 7 分钟内看到：若干 loading（loadingMs 递增）→ 1 次 reload → 之后全是 reload_throttled。
"""
import os, re, subprocess, sys, time

home = os.path.expanduser("~")
runs = os.path.join(home, ".workbuddy/ego-game-runs")
zshrc = open(os.path.join(home, ".zshrc"), encoding="utf-8", errors="ignore").read()
m = re.search(r"LOCAL_API_KEY\s*=\s*[\"']?([^\s\"']+)[\"']?", zshrc)
if not m:
    sys.exit("没有在 ~/.zshrc 里找到 LOCAL_API_KEY")
env = dict(os.environ)
env["LOCAL_API_KEY"] = m.group(1)

stop = os.path.join(runs, "STOP")
if os.path.exists(stop):
    os.remove(stop)

minutes = sys.argv[1] if len(sys.argv) > 1 else "7"
log = os.path.join(runs, "rehearsal.log")
cmd = [
    os.path.join(home, ".workbuddy/skills/ego-game-daemon/scripts/daemon.sh"), "florr.io",
    "--minutes", minutes,
    "--loading-wait", "20000",
    "--loading-first-reload", "60000",
    "--reload-backoff", "60000",
    "--reload-backoff-max", "180000",
    "--reload-wait-tick", "20000",
    "--loadout", "off",
]
p = subprocess.Popen(cmd, env=env, stdout=open(log, "a"), stderr=subprocess.STDOUT,
                     stdin=subprocess.DEVNULL, start_new_session=True, cwd=runs)
print("pid", p.pid)
print("log", log)
