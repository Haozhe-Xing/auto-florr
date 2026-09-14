#!/bin/bash
# 打印挂机战绩。数据来自 daemon 自动累计的 stats.json。
#   stats.sh              # 所有游戏
#   stats.sh florr.io     # 指定游戏
set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# 优先用能跑通的 python3；本机托管版本一定存在
PY=""
for c in python3 /usr/bin/python3 /opt/homebrew/bin/python3; do
  if command -v "$c" >/dev/null 2>&1; then PY="$c"; break; fi
done
[ -z "$PY" ] && [ -x "$HOME/.workbuddy/binaries/python/versions/3.13.12/bin/python3" ] \
  && PY="$HOME/.workbuddy/binaries/python/versions/3.13.12/bin/python3"
[ -z "$PY" ] && { echo "找不到 python3" >&2; exit 1; }

exec "$PY" "$SELF_DIR/stats.py" "$@"
