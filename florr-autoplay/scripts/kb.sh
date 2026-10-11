#!/usr/bin/env bash
# ── 发布时注入：本 skill 的根与能力层（vendor/）───────────────────────────
SKILL_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SKILLS_ROOT="$SKILL_ROOT/vendor"
# kb —— 转发到真正的实现（单一实现原则，不要在这里复制逻辑）。
#
# 真正的实现在本 skill 的 vendor/ 里（发布产物），这里只转发：
# 用来看"挂机到底学到了什么"：
#   kb.sh florr.io            总览（战绩 + 结论 + 避坑记忆 + 攻略）
#   kb.sh florr.io lessons    只看战果结论
#   kb.sh florr.io mistakes   只看"踩过哪些坑、提炼出哪些别再犯"
#   kb.sh florr.io block      打印实际注入提示词的那段原文（排障）
set -u
S="$SKILLS_ROOT/ego-game-daemon/scripts"
if [ ! -f "$S/kb.sh" ]; then
  echo "没找到 $S/kb.sh" >&2
  echo "先跑仓库里的发布脚本把能力层装配好：
  bash tools/publish-dsh.sh" >&2
  echo "  bash <专家包>/extras/dsh/install.sh" >&2
  exit 1
fi
exec bash "$S/kb.sh" "$@"
