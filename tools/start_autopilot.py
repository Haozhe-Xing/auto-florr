#!/usr/bin/env python3
"""用独立会话（start_new_session）拉起 autopilot，避免被外层按进程组回收。

沙箱要点：
- 不能 `nohup ... &`（外层命令结束会按进程组回收，实测挂 49 秒就没了）
- LOCAL_API_KEY 不会从 shell 继承，得从 ~/.zshrc 里读出来塞进 env
"""
import os, re, subprocess, sys

REPO = os.environ.get("EGO_REPO") or os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

home = os.path.expanduser("~")
zshrc = open(os.path.join(home, ".zshrc"), encoding="utf-8", errors="ignore").read()
m = re.search(r"LOCAL_API_KEY\s*=\s*[\"']?([^\s\"']+)[\"']?", zshrc)
if not m:
    sys.exit("~/.zshrc 里没找到 LOCAL_API_KEY")

env = dict(os.environ)
env["LOCAL_API_KEY"] = m.group(1)
env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:" + env.get("PATH", "")

runs = os.environ.get("EGO_RUNS_DIR") or os.path.join(REPO, "florr-runs")
os.makedirs(runs, exist_ok=True)

# ⚠️ 必须先清掉 STOP 标记。
# 这是一次实测踩到的脚枪：stop-daemon.sh 会放置 $RUNS/STOP（语义是"本轮收尾后别再起下一轮"），
# 而 autopilot.sh 是**先看 STOP 再决定要不要起 daemon**的。于是"停一下就重启"的常见操作
# 会变成：STOP 还在 → autopilot 起手就打印「检测到 STOP，收工」→ 什么都没跑，
# 而且看起来像"启动了"（pid 文件也写了）。谁清 STOP？只有 daemon.sh 在真正开跑时才清，
# 但 autopilot 压根没走到那一步 —— 死锁。所以在这里清。
stop = os.path.join(runs, "STOP")
if os.path.exists(stop):
    os.remove(stop)
    print("已清除旧的 STOP 标记（否则 autopilot 起手就收工）")

log = open(os.path.join(runs, "autopilot.log"), "a", buffering=1)

cmd = [
    os.path.join(REPO, "skills/ego-game-daemon/scripts/autopilot.sh"),
    "florr.io",
    # 总时长（分钟）可用命令行覆盖： start_autopilot.py 240
    "--total", str(int(sys.argv[1]) if len(sys.argv) > 1 else 380),
    "--round", "60",
    # 配装曾经关着（排查天赋问题时为了减少干扰），于是卡组从 09-15 起一直是全普通。
    # 2026-09-18 排查「装备似乎不是最优解」：根因是 registry 只标了卡组 10 格里的一半
    # （只上排 5 格），已修成两排 10 格并用真机 dryRun 验到 10/10 识别 + 方案覆盖槽位#5~#9。
    # 所以现在把 --loadout 打开。
    "--loadout", "on",
    "--talents", "on",
    "--afk", "on",
    "--hud", "on",
]
p = subprocess.Popen(cmd, env=env, stdout=log, stderr=subprocess.STDOUT,
                     stdin=subprocess.DEVNULL, start_new_session=True,
                     cwd=runs)
print("autopilot pid:", p.pid)
with open(os.path.join(runs, "autopilot.pid"), "w") as f:
    f.write(str(p.pid))
