#!/bin/bash
# 进阶 UI 操作：天赋树 / 背包（卡组）/ 合成。
#
#   ui.sh florr.io talents              # 打开天赋树，把可用天赋点全部点掉，然后关掉
#   ui.sh florr.io backpack             # 打开背包，列出识别到的花瓣格子，然后关掉
#   ui.sh florr.io equip '[[0,0],[1,1]]'  # 组卡组：背包第 0 格 -> 卡组 1 号槽（默认不动，必须显式传）
#   ui.sh florr.io loadout              # 预演换装方案（认卡 + 算方案，**一格都不动**）
#   ui.sh florr.io loadout apply        # 真换：只换"确实更强"的那几张（合成永远归你）
#   ui.sh florr.io craft                # 只打开合成面板看看（不替你花材料）
#   ui.sh florr.io targets              # 列出"元素词表"（描述 + 有没有注册表提示）
#   ui.sh florr.io uimap                # 看注册表里的 UI 坐标 / 元素描述
#
# 这些操作都要求**已经在对局中**（左下角那三个方块在别的界面含义不同）。
#
# 坐标从哪来：不再要求注册表预先量好。找元素靠 uiTargets 的描述（模型认样子）
# + 像素定位（ego-ui-locate 定精确位置），验过的位置写进 ui-cache.json。
# 注册表里的实测坐标只是"提示"，填了省一次模型调用，删掉也能跑。
set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILLS_ROOT="$(cd "$SELF_DIR/../.." && pwd)"
CORE="$SKILLS_ROOT/ego-browser-core"
CLI="${HOME}/.local/bin/ego-browser"

GAME="${1:-}"
CMD="${2:-}"
ARG="${3-}"
[ -z "$GAME" ] || [ -z "$CMD" ] && { echo "usage: ui.sh <game> <talents|backpack|equip|loadout|craft|targets|uimap> [json]" >&2; exit 2; }

q() { printf '"%s"' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')"; }

NODE_BIN="$(command -v node || echo /Users/claw/.workbuddy/binaries/node/versions/22.22.2-3/bin/node)"
KEY="${LOCAL_API_KEY:-}"
# 这几个命令都要靠 VLM「认东西」：读天赋点（不然可能误撤销天赋）、认花瓣格子和卡（不然可能随机换卡）。
# 没有 key 就不做 —— 宁可不动，也不做方向可能相反的操作。
case "$CMD" in
  talents|loadout|backpack|equip)
    if [ -z "$KEY" ]; then
      echo "LOCAL_API_KEY 未设置 —— 这几个操作要靠 VLM 认面板/认格子/认卡；没有 key 就不做（避免误撤销天赋、误换卡）" >&2
      exit 2
    fi
    ;;
esac
PICKS="[]"
if [ "$CMD" = "equip" ]; then
  PICKS="$ARG"
  "$NODE_BIN" -e 'JSON.parse(process.argv[1])' "$PICKS" 2>/dev/null || { echo "equip 的第三参必须是 JSON 数组" >&2; exit 2; }
fi

"$CORE/scripts/ego-up.sh" || exit 1

cat <<EOF | "$CLI" nodejs 2>&1 | grep -v '^\[ego-browser:notice\]'
const core = await import("${CORE}/scripts/core.mjs");
const { registry, resolveGame } = await import("${SKILLS_ROOT}/ego-game-registry/scripts/registry.mjs");
const vlm = await import("${SKILLS_ROOT}/ego-vlm-decide/scripts/decide.mjs");
const uiLoc = await import("${SKILLS_ROOT}/ego-ui-locate/scripts/targets.mjs");
const ui = await import("${SELF_DIR}/talents.mjs");
const reg = await registry();
const { key, def } = resolveGame(reg, $(q "$GAME"));
// key 从 shell 内联进来（ego-browser 的 nodejs 不继承环境变量），只走内存、不落盘。
// 没有 key 时 provider=null：定位层会退回到"只用注册表提示 + 像素"这条不需要模型的路。
let provider = null;
const KEY = $(q "$KEY");
if (KEY) {
  try {
    provider = await vlm.resolveProvider(process.env.EGO_VLM_PROVIDER || undefined);
    provider.key = KEY;
  } catch (e) { provider = null; }
}
const cmd = $(q "$CMD");
const { task, page, reused, reason } = await core.ensureSpace(key, def, {});
// 共享的定位 context：学到的位置写进 ui-cache.json，下次各个命令都能接着用
const uiCachePath = core.RUNS_DIR + "/ui-cache.json";
const uiCtx = uiLoc.makeContext({
  def, key, vlm, provider, cachePath: uiCachePath,
  cache: await uiLoc.loadCacheFrom(uiCachePath),
});
const out = { game: key, spaceId: task.spaceId, reused, reason, cmd, provider: provider?.model };

try {
  if (cmd === "talents") {
    out.result = await ui.allocateTalents(page, def, core, { key, vlm, provider, ctx: uiCtx, cachePath: uiCachePath });
  } else if (cmd === "backpack") {
    out.result = await ui.readBackpack(page, def, core, { key, vlm, provider, ctx: uiCtx, cachePath: uiCachePath });
    out.close = await ui.closeBackpack(page, def, core, { key, vlm, provider, ctx: uiCtx });
  } else if (cmd === "equip") {
    out.result = await ui.equipDeck(page, def, core, JSON.parse($(q "$PICKS")), { key, vlm, provider, ctx: uiCtx, cachePath: uiCachePath });
  } else if (cmd === "loadout") {
    const lo = await import("${SELF_DIR}/loadout.mjs");
    const apply = $(q "${ARG:-}") === "apply";
    out.result = await lo.autoEquip(page, def, core, { key, vlm, provider, dryRun: !apply, ctx: uiCtx, cachePath: uiCachePath });
  } else if (cmd === "craft") {
    out.result = await ui.openCraft(page, def, core, { key, vlm, provider, ctx: uiCtx, cachePath: uiCachePath });
  } else if (cmd === "targets") {
    // 列出"元素词表"：每个元素该找什么、有没有注册表提示。换新游戏时照这个填 games.json 的 uiTargets。
    out.elements = uiLoc.KINDS.map((k) => {
      const t = uiLoc.resolveTarget(def, k, key);
      return { kind: k, ask: t.ask, count: t.count || undefined, variable: t.variable || undefined, hint: t.hint || undefined };
    });
    out.registryTargets = def.uiTargets || null;
    out.how = "用 act.sh 的 find/findGrid 直接按 kind 找；games.json 的 uiTargets 可以覆盖描述";
  } else if (cmd === "uimap") {
    out.ui = def.ui || null;
    out.uiTargets = def.uiTargets || null;
    out.cached = uiLoc.cacheStats(uiCtx.cache).keys;
  } else {
    throw new Error("unknown cmd: " + cmd);
  }
} catch (err) {
  out.error = String(err && err.message ? err.message : err);
}

await core.saveSpace(key, task, page);
const s = await core.shot(page, key, "ui-" + cmd);
out.screenshot = s.screenshot;
console.log(JSON.stringify(out, null, 2));
EOF
