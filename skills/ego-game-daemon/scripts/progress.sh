#!/bin/bash
# 一眼看清"现在跑到哪了"。
#   progress.sh            # 默认 florr.io
#   progress.sh florr.io   # 指定游戏
#
# 三个脚本回答三个不同的问题，别混：
#   stats.sh     **累计**战绩（跨轮）
#   diag.sh      单轮**体检**（有没有静默失败）
#   progress.sh  **此刻**在跑吗、第几步、几级了、死过没
set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

PY=""
for c in python3 /usr/bin/python3 /opt/homebrew/bin/python3; do
  if command -v "$c" >/dev/null 2>&1; then PY="$c"; break; fi
done
[ -z "$PY" ] && [ -x "$HOME/.workbuddy/binaries/python/versions/3.13.12/bin/python3" ] \
  && PY="$HOME/.workbuddy/binaries/python/versions/3.13.12/bin/python3"
[ -z "$PY" ] && { echo "找不到 python3" >&2; exit 1; }

exec "$PY" "$SELF_DIR/progress.py" "$@"
