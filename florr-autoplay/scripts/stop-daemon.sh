#!/bin/bash
# stop-daemon.sh —— 停止后台自动游玩（dsh 原生版）。
#
# 顺序很重要：
#   ① 先放 STOP 标记 —— 让 autopilot 在下一轮自己收尾（比直接杀干净）
#   ② 再终止 daemon 进程族（kill 单个 pid 带不走 setsid 的子进程，必须按名字清）
#   ③ **默认不动浏览器**（见下）
#
# 🔴 ③ 曾经是"关掉我们用这个 profile 起的 Chrome"。走 ego lite 之后这条**必须反过来**：
#      浏览器不再是"我们起的独立进程"，它就是用户的 ego lite —— 停挂机顺手把浏览器
#      也杀了，等于把人正在看的页面一起掀了。而且 ego lite 的命令行里**不含** profile
#      路径，那句 pkill 实际匹配不到任何东西，只会虚报一句"已关闭"。
#      真要收（比如调试时留了一堆孤儿页面），显式加 --kill-browser 才会执行。
set -uo pipefail

# 🔴 2026-10-02：统一走 locations.sh（原 pick_runs 里有 ~/.workbuddy 回退分支，已删）。
SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "$SELF_DIR/locations.sh" ]; then . "$SELF_DIR/locations.sh"; else
  resolve_runs() { echo "${EGO_RUNS_DIR:-${HOME}/.dsh/florr-runs}"; }
fi
RUNS="$(resolve_runs)"
PROFILE="${EGO_CHROME_PROFILE:-${HOME}/.dsh/florr-chrome-profile}"

mkdir -p "$RUNS"
touch "$RUNS/STOP"
echo "STOP 标记已放置：$RUNS/STOP（autopilot 会在下一轮检测到并收工）"

# ② 等 daemon 自己收尾 —— 🔴 **别信 daemon.pid 里的 pid**。
#    那个 pid 是 daemon.sh 里 spawn_detached 起的那个**python** 的（它 fork 出 bash -c，
#    bash 才是 daemon 的包装壳），shell 扣掉它 daemon 照旧跑着；旧轮留下的 pid 又早没了。
#    真正管用的信号是 daemon.mjs 自己认的 STOP（上面已 touch），它会在下一决策帧收工。
#    以前这里只等 4 秒就 kill，daemon 没退完 ⇒ 新 daemon 一起来 ⇒ **同路两轮抢同一个页面**
#    （实测某一路同时有 3 轮在写各自的 .log，面板还显示"正在跑"，其实是三个在互掐）。
ANY=0
wait_stopped() {
  python3 - "$RUNS" <<'PY'
import os, sys, time
runs = sys.argv[1] if len(sys.argv) > 1 else "."
deadline = time.time() + 75
while time.time() < deadline:
    live = False
    try: names = os.listdir(runs)
    except OSError: names = []
    for n in names:
        # daemon 自己 appendFile 写可读轨迹；还在长 = 这个 daemon 还活着
        if not n.startswith("daemon-") or not n.endswith(".log"):
            continue
        p = os.path.join(runs, n)
        try:
            a = os.path.getsize(p); time.sleep(1); b = os.path.getsize(p)
        except OSError:
            continue
        if a != b:
            live = True
    if not live:
        print("daemon 已收尾（本路 .log 全部停写）")
        sys.exit(0)
    time.sleep(2)
print("等 daemon 收尾超时：本路仍有 .log 在写（可能卡住了，人工看一眼）", file=sys.stderr)
sys.exit(1)
PY
}
wait_stopped
if [ -f "$RUNS/daemon.pid" ]; then rm -f "$RUNS/daemon.pid"; ANY=1; fi
# 🔴 这句以前是 `pkill -f "daemon\.mjs"` —— 无差别清。两个问题：
#   ① daemon 的代码写在重定向输入里，压根不进 cmdline，这条**一直空转**，指望不上；
#   ② 挂机现在跑两路（基线 / RSI 探索路），哪天真匹配上了就会把对手路一起掀掉。
#    收窄到本路 RUNS（daemon 包装壳的 cmdline 里带着本路的 .raw 日志路径）——
#    跟 florr-watchdog.sh 的 cleanup_stale 同一个口径。
# 🔴 收窄到"本路的 daemon 包装壳"，而不是整个 $RUNS —— 前者 cmdline 里带本路的
#    `daemon-<ts>.log.raw`（daemon.sh 第 212 行那句 bash -c 重定向到它），后者会**误伤自己**：
#    本文件是手调的，命令行里几乎必然带着 `EGO_RUNS_DIR=.../florr-runs`，
#    `pkill -f "$RUNS"` 会把调用它的那个 bash 自己也匹配上（实测 `line 40: RUNS?: unbound
#    variable` 后脚本当场中断）；而**删掉这一行更糟** —— 上一轮 daemon 杀不掉、还在写日志，
#    新 daemon 一起来就两个抢同一个页面（同一轮里出现过两轮并存、日志各自往前长）。
#    看门狗那边敢用 `$RUNS` 是安全的：它是后台常驻，cmdline 只有脚本名，RUNS 走环境变量。
if pkill -f "$RUNS/.*\.log\.raw" 2>/dev/null; then echo "已清理本路残留 daemon（$RUNS）"; ANY=1; fi

# autopilot 本体（它循环里会自己看 STOP，一般不用杀；跑在别的会话里时才需要）
# 🔴 路径先落进变量再 cat：`APID="$(cat "$RUNS/autopilot.pid" ...)"` 这种**嵌套展开**
#    在本沙箱的 shell shim 下会解析错（实测报 `RUNS?：unbound variable`，且 `set -u` 下
#    脚本当场退出 —— autopilot.pid 根本没被 rm，下一轮"单实例闸门"会误以为还有实例在跑）。
#    绕开一层展开即可，daemon.pid 那一段走同一写法。
APID_FILE="$RUNS/autopilot.pid"
if [ -f "$APID_FILE" ]; then
  APID="$(cat "$APID_FILE" 2>/dev/null || echo "")"
  if [ -n "$APID" ] && kill "$APID" 2>/dev/null; then echo "已终止 autopilot pid=$APID"; ANY=1; fi
  rm -f "$APID_FILE"
fi

# ③ 浏览器：默认**不动**（浏览器是用户的 ego lite，不是我们的孤儿进程）。
#    --kill-browser 只用于真的需要收干净的场景（调试残留页面）。
if [ "${1:-}" = "--kill-browser" ]; then
  if pkill -f "$PROFILE" 2>/dev/null; then
    echo "已关闭占用 profile 的浏览器：$PROFILE"
    sleep 1
  else
    echo "没有占用 profile 的浏览器残留"
  fi
else
  echo "浏览器保持运行（用户自己的 ego lite）—— 需要收干净请加 --kill-browser"
fi

[ "$ANY" = "0" ] && echo "（没有进程需要终止）"
echo "日志目录：$RUNS"
