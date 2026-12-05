#!/usr/bin/env bash
# kb —— 转发到真正的实现（单一实现原则，不要在这里复制逻辑）。
#
# 真正的脚本在 WorkBuddy 的 skill 里：
#   ~/.workbuddy/skills/ego-game-daemon/scripts/kb.sh
# 用来看"挂机到底学到了什么"：
#   kb.sh florr.io            总览（战绩 + 结论 + 避坑记忆 + 攻略）
#   kb.sh florr.io lessons    只看战果结论
#   kb.sh florr.io mistakes   只看"踩过哪些坑、提炼出哪些别再犯"
#   kb.sh florr.io block      打印实际注入提示词的那段原文（排障）
set -u
. "$(dirname "${BASH_SOURCE[0]}")/../../../../lib/ego-paths.sh"
S="$EGO_SKILLS_DIR/ego-game-daemon/scripts"
if [ ! -f "$S/kb.sh" ]; then
  echo "没找到 $S/kb.sh" >&2
  echo "先安装 web-game-autoplay 专家（它带 ego-game-daemon skill），再重装本 skill：" >&2
  echo "  bash <专家包>/extras/dsh/install.sh" >&2
  exit 1
fi
exec bash "$S/kb.sh" "$@"
