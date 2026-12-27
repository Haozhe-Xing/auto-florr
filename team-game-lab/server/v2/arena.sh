#!/bin/zsh
# 对照实验：同一套 spec 驱动，三种分工
set -u
ROOT="$HOME/.dsh/team-game/v2"
cd "$ROOT" || exit 1
one() { # name url mode steps maxMs
  printf '%s\n' "{\"url\":\"$2\",\"name\":\"$1\",\"mode\":\"$3\",\"steps\":$4,\"maxMs\":$5}" > run.json
  echo "=== [$1/$3] $(date +%H:%M:%S) ==="
  sleep 2
  ego-browser nodejs < run.mjs 2>&1 | grep -E '"(steps|score|validRate|avgStepMs|stopped|channel|genre)"' | tr -d '\n'; echo
}
for m in random solo team; do
  one lights "http://127.0.0.1:8899/lights.html" $m 16 240000
  one mine   "http://127.0.0.1:8899/mine.html"   $m 16 240000
  one target "http://127.0.0.1:8899/target.html" $m 8  120000
  one runner "http://127.0.0.1:8899/runner.html" $m 12 180000
  one ttt    "https://playtictactoe.org/"        $m 12 240000
done
one s2048 "https://play2048.co/" team 16 300000
one aim   "https://www.mouseaccuracy.com/game" team 8 120000
echo "ALL DONE $(date +%H:%M:%S)"
