// probe-cooling.mjs —— 验证假设：换装"没落地"是因为**目标槽的花瓣正在冷却**。
//
// 线索：09-18 重启后 23 次拖拽只落地 11 次（48%），失败形态是"同一槽连拖 3 次全废，
// 过一会儿同样的操作又成功" —— 典型的状态相关，不像手法问题。
// 而且失败时回读稀有度大量出现"读不出"；monitor.mjs 里对同样的现象有定义：
//   slotBg() 返回 wiped: darkShare >= 0.25  // 叠了冷却暗罩
// 冷却中的花瓣底色会被压暗 → 拖不进去 → 目标格像素不变 → 判"没落地"。
//
// 这个假设可以**纯离线**验证：失败时 unverified[].shot 保存了回读帧。
// 对每个失败帧量：目标槽格子的暗罩占比(darkShare)，**并与同帧其余 9 个格子对比**
// （同帧内比较，天然排除了画面整体明暗的干扰）。
//
// 用法：node probe-cooling.mjs
const HOME = process.env.HOME || "";
const P = await import(`${HOME}/.workbuddy/skills/ego-browser-core/scripts/pixels.mjs`);
const { registry, resolveGame } = await import(`${HOME}/.workbuddy/skills/ego-game-registry/scripts/registry.mjs`);
const fsp = await import("node:fs/promises");
const glob = await import("node:fs");

const reg = await registry();
const { def } = resolveGame(reg, "florr.io");
const SLOTS = def.ui.loadoutSlots;
const boxSize = def.loadout?.boxSize ?? 64;

const boxOf = (img, rel) => {
  const cx = Math.round(rel[0] * img.width), cy = Math.round(rel[1] * img.height);
  const h = Math.round(boxSize / 2);
  return [Math.max(0, cx - h), Math.max(0, cy - h), Math.min(img.width - 1, cx + h), Math.min(img.height - 1, cy + h)];
};
const lum = (c) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
const hex = (c) => (c ? "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("") : "null");

/** 照抄 monitor.mjs 的口径：暗像素占比 + 主色（share>=0.12 且亮度 120~235）。 */
function cellStats(img, box) {
  const cnt = new Map();
  let tot = 0, dark = 0;
  for (let y = box[1]; y <= box[3]; y++) {
    for (let x = box[0]; x <= box[2]; x++) {
      const p = P.rgbAt(img, x, y);
      if (!p) continue;
      tot++;
      if (lum(p) < 120) dark++;
      const k = `${p[0] >> 4 << 4},${p[1] >> 4 << 4},${p[2] >> 4 << 4}`;
      cnt.set(k, (cnt.get(k) || 0) + 1);
    }
  }
  const all = [...cnt.entries()]
    .map(([k, n]) => ({ rgb: k.split(",").map(Number), share: n / Math.max(tot, 1) }))
    .sort((a, b) => b.share - a.share);
  const bright = all.filter((e) => e.share >= 0.12 && lum(e.rgb) >= 120 && lum(e.rgb) < 235)
    .sort((a, b) => b.share - a.share)[0] || null;
  return { darkShare: dark / Math.max(tot, 1), bg: bright?.rgb || null, share: bright?.share || 0 };
}

// ---- 收集失败帧：从最近日志里取 unverified[].shot 与 to（槽位索引）----
const { readdirSync } = glob;
const files = readdirSync(`${HOME}/.workbuddy/ego-game-runs`)
  .filter((f) => /^daemon-.*\.log$/.test(f))
  .map((f) => ({ f, mtime: 0 }));
const fs2 = await import("node:fs/promises");
const runsDir = `${HOME}/.workbuddy/ego-game-runs`;
const cases = [];
for (const f of (await fs2.readdir(runsDir)).filter((x) => /^daemon-.*\.log$/.test(x))) {
  const txt = await fs2.readFile(`${runsDir}/${f}`, "utf8").catch(() => "");
  if (!txt.includes('"event":"loadout"')) continue;
  for (const line of txt.split("\n")) {
    if (!line.includes('"event":"loadout"')) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    for (const u of (e.unverified || [])) {
      if (u.shot && u.to != null) cases.push({ shot: u.shot, to: u.to, name: u.name, attempt: u.attempt, ms: e.ms, file: f });
    }
  }
}
cases.sort((a, b) => Number((a.shot.match(/-(\d+)-/) || [0, 0])[1]) - Number((b.shot.match(/-(\d+)-/) || [0, 0])[1]));
console.log(`共 ${cases.length} 个失败样本`);

const rows = [];
for (const c of cases) {
  let img;
  try { img = P.decodePng(await fsp.readFile(c.shot)); } catch { continue; }
  const target = cellStats(img, boxOf(img, SLOTS[c.to]));
  const others = [];
  for (let i = 0; i < SLOTS.length; i++) if (i !== c.to) others.push(cellStats(img, boxOf(img, SLOTS[i])).darkShare);
  const othersAvg = others.reduce((a, b) => a + b, 0) / others.length;
  const othersMax = Math.max(...others);
  rows.push({
    ...c, dark: target.darkShare, bg: target.bg, othersAvg, othersMax,
    wiped: target.darkShare >= 0.25,
  });
}

console.log("\n失败样本（目标槽 vs 同帧其余 9 格的暗罩占比）:");
console.log("槽位  暗罩%   其余9格均值  其余9格最高  主色        是否 wiped(>=25%)");
let wipedN = 0;
for (const r of rows) {
  if (r.wiped) wipedN++;
  const flag = r.wiped ? "⚠️ 冷却中" : "";
  console.log(
    `  #${String(r.to).padEnd(2)} ${(r.dark * 100).toFixed(1).padStart(5)}%   `
    + `${(r.othersAvg * 100).toFixed(1).padStart(5)}%      ${(r.othersMax * 100).toFixed(1).padStart(5)}%   `
    + `${hex(r.bg).padEnd(10)}  ${flag}`
  );
}
const avg = rows.reduce((a, r) => a + r.dark, 0) / Math.max(rows.length, 1);
const avgOther = rows.reduce((a, r) => a + r.othersAvg, 0) / Math.max(rows.length, 1);
console.log(`\n>> 失败时目标槽暗罩均值 ${(avg * 100).toFixed(1)}%  vs  同帧其余格子均值 ${(avgOther * 100).toFixed(1)}%`);
console.log(`>> ${wipedN}/${rows.length} 个失败样本的目标槽处于 wiped(暗罩>=25%)`);
console.log(`>> 判定：${avg > avgOther + 0.08 && wipedN / rows.length > 0.5 ? "✅ 假设成立 —— 失败集中在冷却中的目标槽" : "❌ 假设不成立/证据不足"}`);
