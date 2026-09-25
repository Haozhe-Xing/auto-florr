#!/bin/bash
# 给一轮挂机做"体检"：把日志扫一遍，把**值得人看的事**挑出来。
#   diag.sh                  # 诊断最近一轮
#   diag.sh <日志文件>       # 诊断指定一轮
#
# 重点抓的是**静默失败**（天赋点每轮都花不出去、换装其实没扫成功……）：
# 它们不报错、不崩溃，daemon 照样跑到 time_cap，只是每轮都白干。
set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

PY=""
for c in python3 /usr/bin/python3 /opt/homebrew/bin/python3; do
  if command -v "$c" >/dev/null 2>&1; then PY="$c"; break; fi
done
[ -z "$PY" ] && [ -x "$HOME/.workbuddy/binaries/python/versions/3.13.12/bin/python3" ] \
  && PY="$HOME/.workbuddy/binaries/python/versions/3.13.12/bin/python3"
[ -z "$PY" ] && { echo "找不到 python3" >&2; exit 1; }

exec "$PY" "$SELF_DIR/diag.py" "$@"
