#!/bin/bash
# 列出已注册游戏与当前空间状态，便于诊断。
set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILLS_ROOT="$(cd "$SELF_DIR/../.." && pwd)"
CORE="$SKILLS_ROOT/ego-browser-core"
CLI="${HOME}/.local/bin/ego-browser"

"$CORE/scripts/ego-up.sh" || exit 1

cat <<EOF | "$CLI" nodejs 2>&1 | grep -v '^\[ego-browser:notice\]'
const core = await import("${CORE}/scripts/core.mjs");
const { registry } = await import("${SKILLS_ROOT}/ego-game-registry/scripts/registry.mjs");
const reg = await registry();
const state = await core.readJson(core.STATE_PATH, {});
console.log(JSON.stringify({
  games: Object.keys(reg.games || {}),
  gamesPath: "${SKILLS_ROOT}/ego-game-registry/games.json",
  state, statePath: core.STATE_PATH, runsDir: core.RUNS_DIR,
}, null, 2));
EOF
