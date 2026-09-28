#!/usr/bin/env bash
# doctor —— 转发到自愈医生（单一实现原则，不要在这里复制逻辑）。
#
# 真正的脚本在 dsh 原生插件里（不是 WorkBuddy 的 skill）：
#   ~/.dsh/skills/florr-doctor/scripts/doctor.mjs
# 这里只负责找到它、指对 node，并把参数原样传过去。
set -u
. "$(dirname "${BASH_SOURCE[0]}")/../../../../lib/ego-paths.sh"
D="${HOME}/.dsh/skills/florr-doctor/scripts"
if [ ! -f "$D/doctor.mjs" ]; then
  echo "没找到 $D/doctor.mjs" >&2
  echo "先安装 florr-doctor 插件（或 web-game-autoplay 专家）。" >&2
  exit 1
fi
NODE_BIN="${NODE:-$(command -v node)}"
exec "$NODE_BIN" "$D/doctor.mjs" "$@"
