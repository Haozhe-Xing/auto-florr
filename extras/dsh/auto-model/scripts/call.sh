#!/usr/bin/env bash
# call.sh —— 走调度器问一次模型（限并发 / 看压力 / 失败自动换模型）。
#
#   call.sh --image shot.png --prompt "这是什么界面？"
#   call.sh --prompt "1+1=?" --json
set -u
S="$(cd "$(dirname "$0")" && pwd)"
NODE_BIN="$(command -v node || true)"
[ -z "${NODE_BIN}" ] && NODE_BIN="/Users/claw/.workbuddy/binaries/node/versions/22.22.2-3/bin/node"
exec "$NODE_BIN" "$S/auto-call.mjs" "$@"
