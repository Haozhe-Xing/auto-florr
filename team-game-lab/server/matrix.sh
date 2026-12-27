#!/bin/zsh
# 三游戏 × 三模式对照矩阵。每次调用 ego-browser 起独立会话，串行执行。
set -u
ROOT="$HOME/.dsh/team-game"
cd "$ROOT" || exit 1
RUNS="$ROOT/runs"
mkdir -p "$RUNS"

one() {
  local game="$1" mode="$2" steps="$3" maxms="$4"
  printf '%s\n' "{\"game\":\"$game\",\"mode\":\"$mode\",\"steps\":$steps,\"maxMs\":$maxms}" > run.json
  echo "=== [$game/$mode] steps=$steps ==="
  ego-browser nodejs < run.mjs 2>&1 | tail -14
  echo
}

case "${1:-all}" in
  2048)
    one 2048 random 50 200000
    one 2048 solo   50 400000
    one 2048 team   50 400000
    one 2048 teamv  50 500000
    ;;
  2048v)
    one 2048 teamv 50 500000
    ;;
  aim)
    for r in 1 2; do
      one aim random 12 60000
      one aim solo   12 60000
      one aim team   12 60000
      one aim teamv  12 60000
    done
    ;;
  snake)
    one snake solo 8 120000
    one snake team 8 120000
    ;;
esac
echo "DONE ${1:-all}"
