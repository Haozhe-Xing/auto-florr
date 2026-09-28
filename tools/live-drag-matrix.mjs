// live-drag-matrix.mjs —— 真机「拖拽手法矩阵」探针：找出到底哪套鼠标序列能让 florr.io 接受换装。
//
// 为什么必须真机实测：loadout 只在 09-16 那次真机运行里开过，结果是
//   issued=3 / applied=0 / unverified=3（三次全"没落地"）。
// 而当时的日志把原因归成"这条交互在这台机器/分辨率下没被游戏接受"，**没有定位**。
// 后续离线推理已排除：坐标错（registry 与实测图标重合 ±5px）、时序超时（core.shot 仅 84ms）、
//                  决策错（142 断言全绿）、afk 抢鼠标（主循环里 await，不并发）。
// 所以只剩"实测哪种手法能落地"这一条路。
//
// 安全设计：不管拖到哪个槽，源卡都是**更好的卡**（按底色稀有度挑最高的），
//          所以"拖错槽"也不会把好卡顶掉，只会把 common 换成更高阶。
// 每个变体都：拖前截图读目标槽底色 → 拖 → 等 450ms → 拖后截图读底色 → 判"变没变"。
//
// 用法（必须先停挂机，否则两个进程抢鼠标）：stop-daemon.sh
//   ego-browser nodejs < live-drag-matrix.mjs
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
const { page, reused } = await core.ensureSpace(key, def, {});
console.log(`game=${key} reused=${reused} viewport=${JSON.stringify(await core.viewport(page))}`);

const vp = await core.viewport(page);
const slotN = def.loadout?.slots ?? 5;
const boxSize = def.loadout?.boxSize ?? 64;
const rules = LO.loadoutRules({}, def);
const colorOpts = { rarityColors: rules.rarityColors, uiSurface: rules.uiSurface };

const hex = (c) => (c ? "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("") : "null");
const sameRgb = (a, b, tol = 28) => (!a || !b ? false
  : Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol && Math.abs(a[2] - b[2]) <= tol);

const shotImg = async (tag) => {
  const s = await core.shot(page, key, tag);
  return { img: P.decodePng(await fsp.readFile(s.screenshot)), path: s.screenshot };
};
const fillAt = (img, rel) => LO.tileFillColor(img, LO.slotsToBoxes([rel], img, boxSize)[0], { inner: undefined })?.rgb || null;

// ---- 打开背包（像素路径，不依赖 VLM）----
const bp = await talents.readBackpack(page, def, core, { key });
if (!bp.opened || !bp.slots.length) { console.log("背包没打开或没检测到花瓣格子:", bp.reason); process.exit(1); }
console.log(`背包打开 ✓  openSource=${bp.openSource}  检测到花瓣格 ${bp.slots.length} 个`);
const lo = await talents.resolveLoadoutSlots(page, def, core, { key, slots: slotN });
console.log(`卡组槽位 source=${lo.source}  ${JSON.stringify(lo.slots.map(([a, b]) => [a.toFixed(4), b.toFixed(4)]))}`);

// ---- 底图：算每个背包格的底色稀有度，源卡优先挑高的 ----
const img0 = P.decodePng(await fsp.readFile(bp.shot));
const ranked = LO.rankBagTiles(img0, bp.slots, { boxSize, color: colorOpts });
console.log("\n背包格（按底色稀有度排序后）:");
ranked.slice(0, 10).forEach((t, i) => {
  const rgb = fillAt(img0, t.rel);
  console.log(`  rank#${i}  rel=(${t.rel[0].toFixed(4)},${t.rel[1].toFixed(4)}) px=(${Math.round(t.rel[0] * vp.w)},${Math.round(t.rel[1] * vp.h)})  底色=${hex(rgb)} → ${LO.rarityFromColor(rgb, colorOpts) ?? "认不出"}`);
});

// ---- 自己实现参数化拖拽（照抄 dragEquipFast 的骨架，但把 steps/preMove 做成可调）----
async function dragVariant(from, to, v) {
  const [bx, by] = await core.at(page, from[0], from[1]);
  const [x1, y1] = await core.at(page, to[0], to[1]);
  const t0 = Date.now();
  await page.mouse.move(bx, by);
  await page.waitForTimeout(v.settle ?? 150);
  await page.mouse.down();
  await page.waitForTimeout(v.holdMs);
  for (let i = 0; i < (v.pumps ?? 0); i++) await core.shot(page, key, "drag-pump").catch(() => {});
  if (v.preMove) {                       // 先挪一点点，让游戏确认"这是拖动而不是点击"
    await page.mouse.move(bx + v.preMove, by);
    await page.waitForTimeout(60);
  }
  if ((v.steps ?? 1) <= 1) {
    await page.mouse.move(x1, y1);
  } else {
    for (let i = 1; i <= v.steps; i++) {
      await page.mouse.move(Math.round(bx + ((x1 - bx) * i) / v.steps), Math.round(by + ((y1 - by) * i) / v.steps));
      await page.waitForTimeout(v.stepMs ?? 16);
    }
  }
  await page.waitForTimeout(v.postMs);
  await page.mouse.up();
  return Date.now() - t0;
}

const VARIANTS = [
  { label: "A 现行参数(pumps2/hold420/post220/单步)", holdMs: 420, postMs: 220, pumps: 2, steps: 1 },
  { label: "B 无 pump",                              holdMs: 420, postMs: 220, pumps: 0, steps: 1 },
  { label: "C 长 hold(800)+长 post(400)",             holdMs: 800, postMs: 400, pumps: 2, steps: 1 },
  { label: "D 分步移动 12 步",                        holdMs: 420, postMs: 220, pumps: 2, steps: 12, stepMs: 16 },
  { label: "E 按下后先小幅移动再拖",                  holdMs: 420, postMs: 220, pumps: 2, steps: 1, preMove: 12 },
  { label: "F 3 步移动 + 4 frame pump",               holdMs: 500, postMs: 300, pumps: 4, steps: 3, stepMs: 30 },
  { label: "G 极短 hold(200)+快放",                   holdMs: 200, postMs: 120, pumps: 1, steps: 1 },
  { label: "H 长 hold(1200) 单步",                    holdMs: 1200, postMs: 300, pumps: 2, steps: 1 },
];

console.log("\n═══ 变体矩阵（每格：源 = 当前背包里底色最高的一格；目标槽 = 轮换）═══");
const results = [];
for (let vi = 0; vi < VARIANTS.length; vi++) {
  const v = VARIANTS[vi];
  const dstIdx = vi % slotN;
  const dst = lo.slots[dstIdx];
  // 每次重扫背包：上一次若落地，源格已经空了
  const fresh = await shotImg("matrix-bag");
  const tiles = LO.rankBagTiles(fresh.img, bp.slots, { boxSize, color: colorOpts });
  const dstFill = fillAt(fresh.img, dst);
  // 找底色与目标槽差异最大的一格（差异越大，"变没变"越好判）
  let pick = tiles[0], best = -1;
  for (const t of tiles) {
    const f = fillAt(fresh.img, t.rel);
    if (!f) continue;
    const d = dstFill ? Math.abs(f[0] - dstFill[0]) + Math.abs(f[1] - dstFill[1]) + Math.abs(f[2] - dstFill[2]) : 999;
    if (d > best) { best = d; pick = t; }
  }
  const srcFill = fillAt(fresh.img, pick.rel);
  const ms = await dragVariant(pick.rel, dst, v);
  await page.waitForTimeout(450);
  const after = await shotImg("matrix-verify");
  const afterFill = fillAt(after.img, dst);
  const changed = !!(dstFill && afterFill && !sameRgb(dstFill, afterFill, 28));
  results.push({ label: v.label, ms, dstIdx, src: hex(srcFill), dstBefore: hex(dstFill), dstAfter: hex(afterFill), changed, shot: after.path });
  console.log(`\n[${vi + 1}/${VARIANTS.length}] ${v.label}`);
  console.log(`   槽#${dstIdx} 底色 ${hex(dstFill)} → ${hex(afterFill)}   ${changed ? "✅ 变了（落地）" : "❌ 没变"}   拖拽耗时 ${ms}ms`);
  console.log(`   （源格底色 ${hex(srcFill)}，差异量 ${best}；截图 ${after.path.split("/").pop()}）`);
}

console.log("\n═══ 汇总 ═══");
for (const r of results) console.log(`  ${r.changed ? "✅ 落地" : "❌ 没落地"}  ${String(r.ms).padStart(5)}ms  ${r.label}`);

await talents.closeBackpack(page, def, core, { key }).catch((e) => console.log("关背包失败:", String(e.message || e)));
console.log("\n背包已关。");
