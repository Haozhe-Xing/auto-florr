#!/usr/bin/env bash
# dashboard.sh —— 起一个实时面板（本地 Web UI，只读）。
#
#   dashboard.sh [game] [port]
#
# 已经在跑就只打印地址，不重复起。
#
# 两个坑，都是踩过的：
#  1) 脱离进程组必须 setsid（start_new_session）。光 nohup ... & 会被外层进程组
#     一起回收 —— 上一版就是这么死的：打印了地址，转头进程就没了。
#  2) 探活 curl 要 --noproxy '*'。环境里有 HTTP_PROXY 时，请求根本到不了本机，
#     代理回一个 502，curl 退出码还是 0 —— 于是"假活"。
set -u
S="$(cd "$(dirname "$0")" && pwd)"
GAME="${1:-florr.io}"
PORT="${2:-8787}"
RUNS="${EGO_RUNS_DIR:-${HOME}/.workbuddy/ego-game-runs}"
META="$RUNS/dashboard.json"
URL="http://127.0.0.1:$PORT/"

PY="$(command -v python3 || true)"
if [ -z "$PY" ]; then
  echo "找不到 python3" >&2
  exit 1
fi

alive() { curl -s --noproxy '*' -m 2 -o /dev/null "$1"; }

# 已经有一个活着就直接给地址
if [ -f "$META" ]; then
  OLD_URL="$($PY -c 'import json,sys;print(json.load(open(sys.argv[1])).get("url",""))' "$META" 2>/dev/null || true)"
  if [ -n "${OLD_URL:-}" ] && alive "${OLD_URL}api/state"; then
    echo "面板已经在跑： $OLD_URL"
    exit 0
  fi
fi

mkdir -p "$RUNS"
# pid 让 dashboard.py 自己写进 dashboard.json（它才知道真实 pid），这里只把输出吃掉
"$PY" - "$PY" "$S/dashboard.py" "$GAME" "$PORT" "$RUNS/dashboard.log" >/dev/null <<'PY'
import subprocess, sys
py, script, game, port, log = sys.argv[1:6]
with open(log, "wb") as fh:
    subprocess.Popen([py, script, "--game", game, "--port", port],
                     stdin=subprocess.DEVNULL, stdout=fh, stderr=subprocess.STDOUT,
                     start_new_session=True)
PY

for _ in $(seq 1 30); do
  if alive "$URL/api/state"; then
    echo "实时面板： $URL"
    echo "（只读，每 1.5 秒自刷新；关掉： dashboard-stop.sh）"
    exit 0
  fi
  sleep 0.3
done

echo "没起来，看日志： $RUNS/dashboard.log" >&2
tail -5 "$RUNS/dashboard.log" >&2
exit 1
