#!/usr/bin/env bash
# dashboard-stop.sh —— 关掉实时面板。
#
#   dashboard-stop.sh [port]
#
# 判活一律走 `curl --noproxy '*'`：环境里有 HTTP_PROXY 时，到本机的请求会被代理
# 拦下并回一个 502，curl 退出码仍是 0 —— 不绕开代理就会得出"还活着"的假结论
# （上一版就是这么误报的：进程其实已经死了，脚本却说关不掉）。
set -u
PORT="${1:-8787}"
RUNS="${EGO_RUNS_DIR:-${HOME}/.workbuddy/ego-game-runs}"
META="$RUNS/dashboard.json"
URL="http://127.0.0.1:$PORT/"

alive() { curl -s --noproxy '*' -m 2 -o /dev/null "$1"; }

if ! alive "$URL/api/state"; then
  echo "端口 $PORT 上没有在跑的面板"
  rm -f "$META"
  exit 0
fi

if [ -f "$META" ]; then
  PID="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("pid",""))' "$META" 2>/dev/null || true)"
  if [ -n "${PID:-}" ]; then
    kill "$PID" 2>/dev/null || true
  fi
fi

for _ in $(seq 1 12); do
  alive "$URL/api/state" || break
  sleep 0.3
done

# 兜底：直接按端口找
if alive "$URL/api/state"; then
  PIDS="$(lsof -ti tcp:"$PORT" 2>/dev/null || true)"
  if [ -n "${PIDS:-}" ]; then
    # shellcheck disable=SC2086
    kill $PIDS 2>/dev/null || true
    sleep 0.5
  fi
fi

if alive "$URL/api/state"; then
  echo "没关掉，还活着： $URL" >&2
  exit 1
fi
rm -f "$META"
echo "面板已关"
