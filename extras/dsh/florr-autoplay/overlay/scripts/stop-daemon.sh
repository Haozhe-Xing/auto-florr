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

pick_runs() {
  if [ -n "${EGO_RUNS_DIR:-}" ]; then echo "$EGO_RUNS_DIR"; return; fi
  if [ -d "${HOME}/.workbuddy/ego-game-runs" ]; then echo "${HOME}/.workbuddy/ego-game-runs"; return; fi
  echo "${HOME}/.dsh/florr-runs"
}
RUNS="$(pick_runs)"
PROFILE="${EGO_CHROME_PROFILE:-${HOME}/.dsh/florr-chrome-profile}"

mkdir -p "$RUNS"
touch "$RUNS/STOP"
echo "STOP 标记已放置：$RUNS/STOP（autopilot 会在下一轮检测到并收工）"

# ② daemon 进程族
ANY=0
if [ -f "$RUNS/daemon.pid" ]; then
  PID="$(cat "$RUNS/daemon.pid" 2>/dev/null || echo "")"
  if [ -n "$PID" ] && kill "$PID" 2>/dev/null; then echo "已终止 daemon pid=$PID"; ANY=1; fi
  rm -f "$RUNS/daemon.pid"
fi
if pkill -f "daemon\.mjs" 2>/dev/null; then echo "已清理残留 daemon.mjs"; ANY=1; fi

# autopilot 本体（它循环里会自己看 STOP，一般不用杀；跑在别的会话里时才需要）
if [ -f "$RUNS/autopilot.pid" ]; then
  APID="$(cat "$RUNS/autopilot.pid" 2>/dev/null || echo "")"
  if [ -n "$APID" ] && kill "$APID" 2>/dev/null; then echo "已终止 autopilot pid=$APID"; ANY=1; fi
  rm -f "$RUNS/autopilot.pid"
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
