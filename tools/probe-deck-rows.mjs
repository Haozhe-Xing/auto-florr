// probe-deck-rows.mjs —— 实测底部到底有几排卡组、每排在哪、每格现在有没有卡。
//
// 背景：monitor.mjs 的 DECK_ROWS 是 2 排 × 5 = 10 格，而 registry 的 ui.loadoutSlots
// 只有 5 个坐标（y=723，正好是 DECK_ROWS[0] 那一排）。如果实机确实是两排都有卡，
// 那么"配装只往 5 格里放"就是「装备不是最优解」的结构性原因。
//
// 纯离线，只读 PNG。用法：node probe-deck-rows.mjs [截图]
const HOME = process.env.HOME || "";
const { SKILLS_DIR, RUNS_DIR } = await import("../lib/ego-paths.mjs");
const P = await import(`${SKILLS_DIR}/ego-browser-core/scripts/pixels.mjs`);
const fsp = await import("node:fs/promises");
const BASE_W = 1910, BASE_H = 842;
const ROWS = [
  { name: "上排(大槽 size59)", y: 723.5, x0: 795.5, pitch: 79.55, size: 59 },
  { name: "下排(小槽 size42 带键位)", y: 795.5, x0: 841, pitch: 56.75, size: 42 },
];
const SHOT = process.argv[2] || `${RUNS_DIR}/florr.io/latest.png`;
const img = P.decodePng(await fsp.readFile(SHOT));
console.log(`截图 ${SHOT.split("/").pop()}  ${img.width}x${img.height}   (基准 ${BASE_W}x${BASE_H})`);

const hex = (c) => (c ? "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("") : "null");

for (const g of ROWS) {
  const size = Math.max(8, Math.round((g.size / BASE_W) * img.width));
  const cy = Math.round((g.y * img.height) / BASE_H);
  console.log(`\n── ${g.name}  y=${cy}  格宽 ${size}px ──`);
  const row = [];
  for (let i = 0; i < 5; i++) {
    const cx = Math.round((g.x0 / BASE_W) * img.width + i * (g.pitch / BASE_W) * img.width);
    const hx = Math.floor(size / 2);
    const box = [Math.max(0, cx - hx), Math.max(0, cy - hx), Math.min(img.width - 1, cx + hx), Math.min(img.height - 1, cy + hx)];
    // 这一格里出现最多的颜色（判"有卡/没卡"）
    const dom = P.dominantColor(img, box, 1);
    // 中心 20x20 的平均色（判"卡身"色）
    const cbox = [cx - 10, cy - 10, cx + 10, cy + 10];
    const cen = P.dominantColor(img, cbox, 1);
    row.push({ i, cx, dom: dom?.rgb, cen: cen?.rgb, share: dom?.share });
  }
  for (const r of row) console.log(`   #${r.i} cx=${String(r.cx).padStart(4)}  整格主色=${hex(r.dom)}(${r.share != null ? r.share.toFixed(2) : "-"})  中心20px=${hex(r.cen)}`);
}

// 用"亮且低饱和"的浅色描边把图标抠出来，看它们实际分布在哪些 y
const bright = (c) => { if (!c) return false; const mx = Math.max(...c), mn = Math.min(...c); return mx > 196 && mx - mn < 58; };
const band = [600, 660, img.width, img.height];
const { mask, w, h, x0, y0 } = P.toMask(img, bright, band);
const comps = P.labelComponents(mask, w, h, { minSize: 40, connectivity: 8 });
const blobs = comps.map((c) => ({ cx: Math.round(c.cx + x0), cy: Math.round(c.cy + y0), bw: c.x1 - c.x0, bh: c.y1 - c.y0, n: c.n }))
  .filter((b) => b.bw >= 12 && b.bw <= 95 && b.bh >= 12 && b.bh <= 95)
  .sort((a, b) => a.cy - b.cy || a.cx - b.cx);
console.log(`\n── 实测存在的图标团块（y>${band[1]}）共 ${blobs.length} 个 ──`);
for (const b of blobs) console.log(`   cx=${String(b.cx).padStart(4)} cy=${String(b.cy).padStart(4)}  ${b.bw}x${b.bh} n=${b.n}`);
const byY = {};
for (const b of blobs) { const k = Math.round(b.cy / 10) * 10; byY[k] = (byY[k] || 0) + 1; }
console.log(`   y 分布: ${JSON.stringify(byY)}   ← 看是 1 排还是 2 排`);
