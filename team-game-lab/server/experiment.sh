#!/bin/zsh
# 完整对照实验：2048 两轮 × 四模式，aim 两轮 × 四模式，snake 两模式
set -u
ROOT="$HOME/.dsh/team-game"
cd "$ROOT" || exit 1
one() {
  printf '%s\n' "{\"game\":\"$1\",\"mode\":\"$2\",\"steps\":$3,\"maxMs\":$4}" > run.json
  echo "=== [$1/$2] steps=$3 $(date +%H:%M:%S) ==="
  ego-browser nodejs < run.mjs 2>&1 | grep -E '"runId"|"finalScore"|"steps"|"avgStepMs"|"invalidRate"' | tr -d '\n'; echo
}
for r in 1 2; do
  echo "########## REPEAT $r ##########"
  one 2048 random 60 120000
  one 2048 solo   60 300000
  one 2048 team   60 400000
  one 2048 teamv  60 400000
  one aim random 14 60000
  one aim solo   14 60000
  one aim team   14 60000
  one aim teamv  14 60000
done
one snake solo 10 90000
one snake team 10 90000
echo "ALL DONE $(date +%H:%M:%S)"
