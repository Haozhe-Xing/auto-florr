// probe-mark-slots.mjs —— 把 registry 的 loadoutSlots 坐标画到真截图上，并实测底部卡组图标的真实中心。
//
// 目的：验证"拖拽没落地"是不是**落点坐标错了**。
// 背景：talents.mjs 的 detectPetalSlots 注释里写着「实测差了 72px —— 槽位图案中心比 loadoutSlots
// 标称坐标低了整整 72px」。如果这件事在 dragEquipFast 的落点上也成立，
// 那么鼠标是在槽位**上方 72px 的草地上松手的**，游戏当然不接受 → 静默 no-op → "没落地"。
//
// 纯离线：只读 PNG、不连浏览器。用法：node probe-mark-slots.mjs
const HOME = process.env.HOME || "";
const { SKILLS_DIR, RUNS_DIR } = await import("../lib/ego-paths.mjs");
const P = await import(`${SKILLS_DIR}/ego-browser-core/scripts/pixels.mjs`);
const { registry, resolveGame } = await import(`${SKILLS_DIR}/ego-game-registry/scripts/registry.mjs`);
const fsp = await import("node:fs/promises");

const reg = await registry();
const { def } = resolveGame(reg, "florr.io");
const loSlots = def.ui.loadoutSlots;
const boxSize = def.loadout?.boxSize ?? 64;

const SHOT = process.argv[2] || `${RUNS_DIR}/florr.io/1789513518242-loadout-verify.png`;
const img = P.decodePng(await fsp.readFile(SHOT));
console.log(`截图 ${SHOT.split("/").pop()}  ${img.width}x${img.height}`);
console.log(`boxSize = ${boxSize}`);

console.log("\n—— registry 标的 5 个槽位（归一化 → 像素）——");
loSlots.forEach(([fx, fy], i) => {
  console.log(`  #${i} rel=(${fx},${fy})  px=(${Math.round(fx * img.width)},${Math.round(fy * img.height)})`);
});

// 底部那一排花瓣图标有个**浅色描边圈**，用"亮且低饱和"的像素把它们抠出来。
const band = [640, 560, Math.min(1300, img.width), img.height];
const bright = (c) => {
  if (!c) return false;
  const mx = Math.max(c[0], c[1], c[2]), mn = Math.min(c[0], c[1], c[2]);
  return mx > 196 && mx - mn < 58;
};
const { mask, w, h, x0, y0 } = P.toMask(img, bright, band);
const comps = P.labelComponents(mask, w, h, { minSize: 40, connectivity: 8 });
const blobs = comps
  .map((c) => ({ cx: Math.round(c.cx + x0), cy: Math.round(c.cy + y0), bw: c.x1 - c.x0, bh: c.y1 - c.y0, n: c.n }))
  .filter((b) => b.bw >= 12 && b.bw <= 90 && b.bh >= 12 && b.bh <= 90)
  .sort((a, b) => a.cy - b.cy || a.cx - b.cx);
console.log(`\n—— 实测：底部带 (y ${band[1]}~${band[3]}, x ${band[0]}~${band[2]}) 里的浅色团块 ${blobs.length} 个 ——`);
for (const b of blobs) console.log(`  cx=${String(b.cx).padStart(4)} cy=${String(b.cy).padStart(4)}  ${b.bw}x${b.bh}  n=${b.n}`);

// 图标行 = 同一 y 上横向排开的那一批。找 y 相邻（±25）且数量>=3 的一组。
const iconRow = blobs.filter((b) => b.cy > 640 && b.cx > 700 && b.cx < 1300);
if (iconRow.length) {
  const ys = iconRow.map((b) => b.cy);
  const yc = Math.round(ys.reduce((a, b) => a + b, 0) / ys.length);
  console.log(`\n>> 这一排图标实测中心 y ≈ ${yc}  (占画面 ${(yc / img.height).toFixed(4)})`);
  console.log(`>> registry 标的 y = ${Math.round(loSlots[0][1] * img.height)}  (${loSlots[0][1]})`);
  console.log(`>> 偏差 = ${Math.round(loSlots[0][1] * img.height) - yc} px  ← 正数=坐标标高了（鼠标会落在图标上方的草地上）`);
  const xs = iconRow.map((b) => b.cx).sort((a, b) => a - b);
  console.log(`>> 实测 x 序列 = ${xs.join(", ")}`);
  console.log(`>> registry x = ${loSlots.map(([fx]) => Math.round(fx * img.width)).join(", ")}`);
}

// 画标记：registry 坐标画红十字，实测中心画绿圈方块
const marked = { width: img.width, height: img.height, data: Buffer.from(img.data) };
const cross = (im, cx, cy, color, r = 14) => {
  for (let d = -r; d <= r; d++) {
    for (const [px, py] of [[cx + d, cy], [cx, cy + d]]) {
      if (px < 0 || py < 0 || px >= im.width || py >= im.height) continue;
      const o = (py * im.width + px) * 4;
      im.data[o] = color[0]; im.data[o + 1] = color[1]; im.data[o + 2] = color[2]; im.data[o + 3] = 255;
    }
  }
};
for (const [fx, fy] of loSlots) cross(marked, Math.round(fx * img.width), Math.round(fy * img.height), [255, 0, 0]);
for (const b of iconRow) cross(marked, b.cx, b.cy, [0, 255, 255], 8);

const outA = "/tmp/slots-marked.png";
await fsp.writeFile(outA, P.encodePng(marked));
console.log(`\n标注图 → ${outA}   （红十字 = registry 坐标，青十字 = 实测图标中心）`);
const zoom = P.crop(marked, [Math.max(0, (band[0] - 60)), 620, Math.min(img.width, 1300), img.height], 2);
const outB = "/tmp/slots-zoom.png";
await fsp.writeFile(outB, P.encodePng(zoom));
console.log(`放大图 → ${outB}  (${zoom.width}x${zoom.height})`);
