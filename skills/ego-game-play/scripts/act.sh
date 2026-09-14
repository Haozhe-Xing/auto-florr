#!/bin/bash
# 在已打开的游戏里执行动作并截图（单步 / 批量控制）。
#
# 单步：
#   act.sh florr.io '{"aim":[0.48,0.72],"hold":2000,"tag":"attack"}'
#   act.sh florr.io '{"click":[0.497,0.493],"label":"开始","wait":30000}'
#   act.sh florr.io '{"key":"t","tag":"talents"}'
#   act.sh florr.io '{"wait":5000,"tag":"observe"}'
#
# 批量（一次连上浏览器跑完，每步各截一张图；探索 UI / 跑套路都用它）：
#   act.sh florr.io '{"steps":[
#       {"click":[0.26,0.078],"label":"关闭成就","wait":800,"tag":"a"},
#       {"key":"t","wait":1500,"tag":"b"}]}'
#
# 单步 spec 字段：aim / click / clickMany / hold / holdAt / key / keys / dragFrom+dragTo / wait / label / tag
#   clickMany: [[fx,fy],...]  依次点击多个点
#   holdAt:    [fx,fy]        先把鼠标移到该点，再长按 hold 毫秒（用于长按升级天赋）
#   dragFrom/dragTo: [fx,fy]  拖拽（背包里"拖动花瓣以装备"就是靠它）
#     act.sh florr.io '{"dragFrom":[0.076,0.842],"dragTo":[0.416,0.859],"tag":"equip1"}'
#
# ---- 不用写坐标：让模型找（要 LOCAL_API_KEY）----
#   find: "backpackButton"      用一句话描述找元素 → 返回精确坐标（像素定位）
#   findGrid: "loadoutSlots"    找一排同类元素（count 可指定数量）→ 返回每一格的坐标
#   clickFound: true            找到后顺手点一下
#   dragFrom/dragTo 也可以**直接写元素名**（字符串），省得手抄坐标：
#     act.sh florr.io '{"dragFrom":"bagSlots","dragTo":"loadoutSlots"}'   # 单个元素时可用
#   可用的名字见 ego-ui-locate 的 elements（targets.mjs 的 VOCAB）。
set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILLS_ROOT="$(cd "$SELF_DIR/../.." && pwd)"
CORE="$SKILLS_ROOT/ego-browser-core"
CLI="${HOME}/.local/bin/ego-browser"

GAME="${1:-}"
SPEC="${2-}"
[ -z "$SPEC" ] && SPEC='{"tag":"observe"}'
[ -z "$GAME" ] && { echo "usage: act.sh <game> '<json spec>'" >&2; exit 2; }

q() { printf '"%s"' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')"; }

NODE_BIN="$(command -v node || echo /Users/claw/.workbuddy/binaries/node/versions/22.22.2-3/bin/node)"
KEY="${LOCAL_API_KEY:-}"
"$NODE_BIN" -e 'JSON.parse(process.argv[1])' "$SPEC" 2>/dev/null || {
  echo "spec 不是合法 JSON: $SPEC" >&2; exit 2; }

"$CORE/scripts/ego-up.sh" || exit 1

cat <<EOF | "$CLI" nodejs 2>&1 | grep -v '^\[ego-browser:notice\]'
const core = await import("${CORE}/scripts/core.mjs");
const pixels = await import("${CORE}/scripts/pixels.mjs");
const { registry, resolveGame } = await import("${SKILLS_ROOT}/ego-game-registry/scripts/registry.mjs");
const vlmMod = await import("${SKILLS_ROOT}/ego-vlm-decide/scripts/decide.mjs");
const uiLoc = await import("${SKILLS_ROOT}/ego-ui-locate/scripts/targets.mjs");
const reg = await registry();
const { key, def } = resolveGame(reg, $(q "$GAME"));
const { task, page, reused, reason } = await core.ensureSpace(key, def, {});

const spec = ${SPEC};

// 有 key 才能让模型帮忙"认是哪个元素"；没有 key 时仍可用注册表提示（hint）定位。
let provider = null;
const KEY = $(q "$KEY");
if (KEY) {
  try {
    provider = await vlmMod.resolveProvider(process.env.EGO_VLM_PROVIDER || undefined);
    provider.key = KEY;   // 从 shell 内联进来，只走内存不落盘
  } catch (e) { provider = null; }
}
// 学到的位置跨调用复用：验过一次，下次先在它附近校正
const uiCachePath = core.RUNS_DIR + "/ui-cache.json";
const uiCtx = uiLoc.makeContext({
  def, key, vlm: vlmMod, provider, cachePath: uiCachePath,
  cache: await uiLoc.loadCacheFrom(uiCachePath),
});

/** 截一张图，同时给出像素图（定位用）和 base64（问模型用）。 */
async function shotPix(tag) {
  const s = await core.shot(page, key, tag);
  const buf = await (await import("node:fs/promises")).readFile(s.screenshot);
  return { shot: s.screenshot, img: pixels.decodePng(buf), b64: buf.toString("base64") };
}

/** 用自然语言找元素（模型说"是哪个"、像素说"在哪"）。 */
async function findKind(kind, extra = {}) {
  const { img, b64 } = await shotPix("find-" + kind);
  return uiLoc.findOn(page, core, { ...uiCtx, img, b64 }, kind, extra);
}

/** 执行一个动作 spec，返回 { log, found }。 */
async function oneStep(s) {
  const log = [];
  let found = null;

  if (s.find) {
    const r = await findKind(s.find);
    if (r.ok) { found = { kind: s.find, at: r.at, source: r.source, items: null }; log.push(\`find \${s.find} -> \${r.at.map((v) => Math.round(v * 1000) / 1000).join(",")}（\${r.source}）\`); }
    else log.push(\`find \${s.find} -> 没找到（\${r.why}）\`);
  }
  if (s.findGrid) {
    const r = await findKind(s.findGrid, { count: s.count });
    if (r.ok) {
      found = { kind: s.findGrid, at: r.at, source: r.source, items: r.items.map((it) => it.at) };
      log.push(\`findGrid \${s.findGrid} -> \${r.items.length} 个（\${r.source}）\`);
    } else log.push(\`findGrid \${s.findGrid} -> 没找到（\${r.why}）\`);
  }
  if (s.clickFound && found?.at) {
    const [x, y] = await core.at(page, found.at[0], found.at[1]);
    await page.mouse.click(x, y, { label: s.label || \`点击 \${found.kind}\` });
    log.push(\`click (\${x},\${y}) 来自 \${found.kind}\`);
  }

  if (s.aim) {
    const [x, y] = await core.at(page, s.aim[0], s.aim[1]);
    await page.mouse.move(x, y, { label: s.label || "aim" });
    log.push(\`move (\${x},\${y})\`);
  }
  if (s.click) {
    const [x, y] = await core.at(page, s.click[0], s.click[1]);
    await page.mouse.click(x, y, { label: s.label || "click" });
    log.push(\`click (\${x},\${y})\`);
  }
  if (s.clickMany) {
    for (const [fx, fy] of s.clickMany) {
      const [x, y] = await core.at(page, fx, fy);
      await page.mouse.click(x, y, { label: s.label || "click" });
      if (s.clickDelay) await page.waitForTimeout(s.clickDelay);
    }
    log.push(\`clickMany \${s.clickMany.length} 次\`);
  }
  if (s.hold) {
    // 先把鼠标放到目标点，再按下并保持 -> 真实长按 / 真实射击
    if (s.holdAt) {
      const [hx, hy] = await core.at(page, s.holdAt[0], s.holdAt[1]);
      await page.mouse.move(hx, hy, { label: s.label || "hold" });
    }
    await page.mouse.down();          // down/up 不接受 label
    await page.waitForTimeout(s.hold);
    await page.mouse.up();
    log.push(\`hold \${s.hold}ms\`);
  }
  if (s.dragFrom && s.dragTo) {
    // 拖拽：分步移动，别一步跳过去 —— canvas 游戏的拖拽多半自己算增量，
    // 中间收不到 pointermove 就会表现成"没拖动"。
    // dragFrom/dragTo 也可以直接写**元素名**（字符串），由模型+像素现找位置，省得手抄坐标。
    const resolveAt = async (v) => {
      if (typeof v !== "string") return v;
      const r = await findKind(v);
      if (!r.ok) throw new Error(\`拖拽起点/终点「\${v}」没找到：\${r.why}\`);
      log.push(\`drag 端点 \${v} -> \${r.at.map((n) => Math.round(n * 1000) / 1000).join(",")}（\${r.source}）\`);
      return r.at;
    };
    const from = await resolveAt(s.dragFrom);
    const to = await resolveAt(s.dragTo);
    const [[x0, y0], [x1, y1]] = await core.dragAt(page, from, to, {
      steps: s.dragSteps || 14, holdMs: s.dragHoldMs || 140, settleMs: s.dragSettleMs || 300,
    });
    log.push(\`drag (\${x0},\${y0}) -> (\${x1},\${y1})\`);
  }
  if (s.key) { await page.keyboard.press(s.key); log.push(\`key \${s.key}\`); }
  if (s.keys) {
    for (const k of s.keys) { await page.keyboard.press(k); await page.waitForTimeout(s.keyDelay || 300); }
    log.push(\`keys \${s.keys.join(",")}\`);
  }
  if (s.wait) { await page.waitForTimeout(s.wait); log.push(\`wait \${s.wait}ms\`); }
  return { log, found };
}

const results = [];
if (Array.isArray(spec.steps)) {
  for (let i = 0; i < spec.steps.length; i++) {
    const s = spec.steps[i] || {};
    const out = await oneStep(s);
    const shot = spec.shotEach === false ? null : await core.shot(page, key, s.tag || \`s\${i}\`);
    results.push({ i, tag: s.tag || \`s\${i}\`, log: out.log, found: out.found, screenshot: shot && shot.screenshot });
  }
} else {
  const out = await oneStep(spec);
  const shot = await core.shot(page, key, spec.tag || "step");
  results.push({ tag: spec.tag || "step", log: out.log, found: out.found, screenshot: shot.screenshot });
}

await core.saveSpace(key, task, page);
console.log(JSON.stringify({
  game: key, spaceId: task.spaceId, page: page.label, reused, reason,
  model: provider ? provider.model : null, uiCache: uiCachePath,
  results,
}, null, 2));
EOF
