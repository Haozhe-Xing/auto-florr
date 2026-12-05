#!/bin/bash
# 停止后台自动游玩：先放 STOP 标记（让它在下一轮自己收尾），再尝试终止进程。
set -uo pipefail

RUNS="${EGO_RUNS_DIR:-${HOME}/.workbuddy/ego-game-runs}"
mkdir -p "$RUNS"
touch "$RUNS/STOP"

if [ -f "$RUNS/daemon.pid" ]; then
  PID="$(cat "$RUNS/daemon.pid" 2>/dev/null || echo "")"
  if [ -n "$PID" ] && kill "$PID" 2>/dev/null; then
    echo "已终止后台进程 pid=$PID"
  else
    echo "进程已不在运行；STOP 标记已放置，下一轮会自行收尾"
  fi
  rm -f "$RUNS/daemon.pid"
else
  echo "STOP 标记已放置：$RUNS/STOP —— 后台循环会在下一轮检测到并停止"
fi

echo "日志目录：$RUNS"
