#!/usr/bin/env bash
# game-guides / lookup.sh —— 查攻略的入口封装（找 node → 跑 lookup.mjs）。
#
#   lookup.sh <game> "<问题>" [--top N] [--save <标题>] [--json]
#
# 例：
#   lookup.sh florr.io "怎么快速升级"
#   lookup.sh florr.io "最佳配卡" --save "配卡速查"
set -u
S="$(cd "$(dirname "$0")" && pwd)"
NODE="$(command -v node || true)"
[ -z "$NODE" ] && NODE=$HOME/.workbuddy/binaries/node/versions/22.22.2-3/bin/node
exec "$NODE" "$S/lookup.mjs" "$@"
