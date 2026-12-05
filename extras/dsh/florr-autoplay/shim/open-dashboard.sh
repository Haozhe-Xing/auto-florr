#!/usr/bin/env bash
# open-dashboard —— 转发到真正的实现（单一实现原则，不要在这里复制逻辑）。
#
# 真正的脚本在 WorkBuddy 的 skill 里：
#   ~/.workbuddy/skills/ego-game-daemon/scripts/open-dashboard.sh
# 这里只负责找到它并把参数原样传过去。
set -u
. "$(dirname "${BASH_SOURCE[0]}")/../../../../lib/ego-paths.sh"
S="$EGO_SKILLS_DIR/ego-game-daemon/scripts"
if [ ! -f "$S/open-dashboard.sh" ]; then
  echo "没找到 $S/open-dashboard.sh" >&2
  echo "先安装 web-game-autoplay 专家（它带 ego-game-daemon skill），再重装本 skill：" >&2
  echo "  bash <专家包>/extras/dsh/install.sh" >&2
  exit 1
fi
exec bash "$S/open-dashboard.sh" "$@"
