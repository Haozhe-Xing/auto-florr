#!/usr/bin/env bash
# guides.sh —— 联网查攻略：把网上的 florr.io 攻略抓进知识库，供挂机决策参考。
#
#   guides.sh florr.io                       # 抓 curated 高质量攻略列表
#   guides.sh florr.io "最佳配卡" "怎么刷经验"  # 额外按关键词 Bing 检索
#
# 写进 ~/.workbuddy/ego-game-runs/<game>/guides/*.md，bot 每 ~60s 自动把最相关的
# 2 份注入决策上下文（冲突时以实测经验为准）。也可让 daemon.sh/autopilot.sh 带
# --guides 在每轮开局自动刷新。
set -u
S="$(cd "$(dirname "$0")" && pwd)"
GAME="${1:-florr.io}"; shift || true
NODE="$(command -v node || true)"
[ -z "$NODE" ] && NODE=/Users/claw/.workbuddy/binaries/node/versions/22.22.2-3/bin/node
exec "$NODE" "$S/guides.mjs" "$GAME" "$@"
