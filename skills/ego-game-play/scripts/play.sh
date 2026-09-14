#!/bin/bash
# 打开 / 续玩一个游戏。依赖 ego-browser-core + ego-game-registry。
#   play.sh florr.io
#   play.sh florr.io --fresh
set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILLS_ROOT="$(cd "$SELF_DIR/../.." && pwd)"
CORE="$SKILLS_ROOT/ego-browser-core"
CLI="${HOME}/.local/bin/ego-browser"

GAME="${1:-}"
[ -z "$GAME" ] && { echo "usage: play.sh <game|url> [--fresh]" >&2; exit 2; }

FRESH=false
for a in ${2:-} ${3:-}; do [ "$a" = "--fresh" ] && FRESH=true; done

q() { printf '"%s"' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')"; }

"$CORE/scripts/ego-up.sh" || exit 1

cat <<EOF | "$CLI" nodejs 2>&1 | grep -v '^\[ego-browser:notice\]'
const core = await import("${CORE}/scripts/core.mjs");
const { registry, resolveGame } = await import("${SKILLS_ROOT}/ego-game-registry/scripts/registry.mjs");
const reg = await registry();
const { key, def } = resolveGame(reg, $(q "$GAME"));
const { task, page, reused, reason } = await core.ensureSpace(key, def, { fresh: ${FRESH} });

const log = [];
if (!reused) {
  await page.goto(def.url, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(def.loadMs ?? 15000);
  log.push("goto " + def.url);
  if (def.canvas) log.push(...(await core.runSteps(page, [{ type: "waitCanvas", timeout: 30000 }])));
  log.push(...(await core.runSteps(page, def.entry || [])));
}
await core.saveSpace(key, task, page);
const s = await core.shot(page, key, reused ? "resume" : "entry");
console.log(JSON.stringify({ game: key, spaceId: task.spaceId, page: page.label, reused, reason,
  url: await page.url(), title: await page.title(), controls: def.controls || {},
  timing: def.timing || null, provisional: !!def.provisional, log, ...s }, null, 2));
EOF
