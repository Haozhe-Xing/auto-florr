// live-row2-test.mjs —— 下排（y≈795.5 小槽，带 [1]~[5] 键位）到底能不能用拖拽装备？
//
// 为什么要问：monitor.mjs 的 readDeck 明确写「读卡组两排共 10 个槽位」，daemon 的 hud_deck
// vector 也是 10 段；而 registry 的 ui.loadoutSlots 只有 5 个（= 上排大槽），loadout.slots=5。
// 两排内容实测不同（上排 刺/轻/轻/基本/叶子 vs 下排 豌豆/玉米/豌豆/豌豆/玫瑰），不是重复显示。
// 所以要么配装漏掉一半，要么下排本就不是装备槽。用一次定向拖拽定案。
//
// 用矩阵实验里验证过能落地的时序（A：pumps2/hold420/post220/单步）。
// 用法（先 stop-daemon.sh）：ego-browser nodejs < live-row2-test.mjs
const HOME = process.env.HOME || "";
const { SKILLS_DIR } = await import("../lib/ego-paths.mjs");
const S = SKILLS_DIR;
const fsp = await import("node:fs/promises");
const core = await import(`${S}/ego-browser-core/scripts/core.mjs`);
const P = await import(`${S}/ego-browser-core/scripts/pixels.mjs`);
const talents = await import(`${S}/ego-game-daemon/scripts/talents.mjs`);
const LO = await import(`${S}/ego-game-daemon/scripts/loadout.mjs`);
const { registry, resolveGame } = await import(`${S}/ego-game-registry/scripts/registry.mjs`);

const reg = await registry();
const { key, def } = resolveGame(reg, "florr.io");
const { page } = await core.ensureSpace(key, def, {});
const BASE_W = 1910, BASE_H = 842;
// 两排的几何（照抄 monitor.mjs 的 DECK_ROWS，它们是真机实测值）
const ROWS = [
  { name: "上排", y: 723.5, x0: 795.5, pitch: 79.55, size: 59 },
  { name: "下排", y: 795.5, x0: 841, pitch: 56.75, size: 42 },
];
const cellRel = (r, i) => [
  (ROWS[r].x0 + i * ROWS[r].pitch) / BASE_W,
  ROWS[r].y / BASE_H,
];
const hex = (c) => (c ? "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("") : "null");
const sameRgb = (a, b, tol = 28) => (!a || !b ? false
  : Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol && Math.abs(a[2] - b[2]) <= tol);

const shotImg = async (tag) => {
  const s = await core.shot(page, key, tag);
  return { img: P.decodePng(await fsp.readFile(s.screenshot)), path: s.screenshot };
};
const fillAt = (img, rel, size) => LO.tileFillColor(img, LO.slotsToBoxes([rel], img, size)[0], {})?.rgb || null;

const bp = await talents.readBackpack(page, def, core, { key });
if (!bp.opened || !bp.slots.length) { console.log("背包没打开:", bp.reason); process.exit(1); }
console.log(`背包打开 ✓ 检测到花瓣格 ${bp.slots.length}`);

const rules = LO.loadoutRules({}, def);
const colorOpts = { rarityColors: rules.rarityColors, uiSurface: rules.uiSurface };

// 打一份当前两排的底色快照
let cur = await shotImg("row2-before");
console.log("\n拖前两排底色：");
const beforeMap = {};
for (let r = 0; r < 2; r++) {
  for (let i = 0; i < 5; i++) {
    const rel = cellRel(r, i);
    beforeMap[`${r}${i}`] = fillAt(cur.img, rel, ROWS[r].size);
    if (i === 0) process.stdout.write(`  ${ROWS[r].name}: `);
    process.stdout.write(`[${i}]${hex(beforeMap[`${r}${i}`])}  `);
    if (i === 4) process.stdout.write("\n");
  }
}

// 源卡：挑底色与目标格差异最大的一格（矩阵里已验证这套能落地）
async function dragOne(srcRel, dstRel, label) {
  const t0 = Date.now();
  const [bx, by] = await core.at(page, srcRel[0], srcRel[1]);
  const [x1, y1] = await core.at(page, dstRel[0], dstRel[1]);
  await page.mouse.move(bx, by);
  await page.waitForTimeout(150);
  await page.mouse.down();
  await page.waitForTimeout(420);
  await core.shot(page, key, "drag-pump").catch(() => {});
  await core.shot(page, key, "drag-pump").catch(() => {});
  await page.mouse.move(x1, y1);
  await page.waitForTimeout(220);
  await page.mouse.up();
  console.log(`  ${label}: ${Date.now() - t0}ms`);
}

const targets = [
  { r: 1, i: 0, label: "下排[1]" },
  { r: 1, i: 3, label: "下排[4]" },
  { r: 0, i: 2, label: "上排[3]（对照组）" },
];
const results = [];
for (const t of targets) {
  const fresh = await shotImg("row2-bag");
  const tiles = LO.rankBagTiles(fresh.img, bp.slots, { boxSize: 64, color: colorOpts });
  const dstRel = cellRel(t.r, t.i);
  const dstBefore = fillAt(fresh.img, dstRel, ROWS[t.r].size);
  // 挑与目标格差异最大的源（并确保能读出底色）
  let pick = null, best = -1;
  for (const tl of tiles) {
    const f = fillAt(fresh.img, tl.rel, 64);
    if (!f) continue;
    const d = dstBefore ? Math.abs(f[0] - dstBefore[0]) + Math.abs(f[1] - dstBefore[1]) + Math.abs(f[2] - dstBefore[2]) : 999;
    if (d > best) { best = d; pick = tl; }
  }
  if (!pick) { console.log(`\n${t.label}: 找不到可读底色的源卡，跳过`); continue; }
  console.log(`\n目标 ${t.label}  rel=(${dstRel[0].toFixed(4)},${dstRel[1].toFixed(4)})  拖前=${hex(dstBefore)}  源 rel=(${pick.rel[0].toFixed(4)},${pick.rel[1].toFixed(4)}) 源底色=${hex(fillAt(fresh.img, pick.rel, 64))}`);
  await dragOne(pick.rel, dstRel, "  拖拽");
  await page.waitForTimeout(500);
  const after = await shotImg("row2-verify");
  const dstAfter = fillAt(after.img, dstRel, ROWS[t.r].size);
  const changed = !!(dstBefore && dstAfter && !sameRgb(dstBefore, dstAfter, 28));
  results.push({ label: t.label, dstBefore: hex(dstBefore), dstAfter: hex(dstAfter), changed, shot: after.path });
  console.log(`  结果: ${hex(dstBefore)} → ${hex(dstAfter)}   ${changed ? "✅ 变了（这一格可装备）" : "❌ 没变"}`);
}

console.log("\n═══ 定案 ═══");
for (const r of results) console.log(`  ${r.changed ? "✅ 可装备" : "❌ 拖不动"}  ${r.label}  ${r.dstBefore} → ${r.dstAfter}`);
await talents.closeBackpack(page, def, core, { key }).catch(() => {});
const fin = await shotImg("row2-final");
console.log(`\n最终截图: ${fin.path}`);
