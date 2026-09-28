#!/usr/bin/env bash
# dsh-florr-dashboard 安装入口 —— 找 python3 → 跑 install.py。
#
#   bash install.sh              # 安装（幂等）
#   bash install.sh --check      # 只体检
#   bash install.sh --uninstall  # 卸载
set -u
S="$(cd "$(dirname "$0")" && pwd)"
PY="$(command -v python3 || true)"
[ -z "$PY" ] && PY=/opt/homebrew/bin/python3
exec "$PY" "$S/install.py" "$@"
