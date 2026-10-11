#!/usr/bin/env bash
# ── 发布时注入：本 skill 的根与能力层（vendor/）───────────────────────────
SKILL_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SKILLS_ROOT="$SKILL_ROOT/vendor"
# open-dashboard —— 转发到真正的实现（单一实现原则，不要在这里复制逻辑）。
#
# 真正的实现在本 skill 的 vendor/ 里（发布产物），这里只转发：
# 这里只负责找到它并把参数原样传过去。
set -u
S="$SKILLS_ROOT/ego-game-daemon/scripts"
if [ ! -f "$S/open-dashboard.sh" ]; then
  echo "没找到 $S/open-dashboard.sh" >&2
  echo "先跑仓库里的发布脚本把能力层装配好：
  bash tools/publish-dsh.sh" >&2
  echo "  bash <专家包>/extras/dsh/install.sh" >&2
  exit 1
fi
exec bash "$S/open-dashboard.sh" "$@"
