// probe-ok-button.mjs —— 量准起名页「确定」按钮的几何（它在输入框右侧、和输入框同一水平带）。
//
// 上一版用"灰阶"去找，只扫到 13px 宽 —— 因为按钮左边一段被白框压着、右边还有文字，
// 灰阶判定只命中了一小截。这里换个不依赖颜色的判据：**从白框右缘往右找"既不是白、也不是草地绿"的连续块**。
//
// 用法：ego-browser nodejs < probe-ok-button.mjs
const HOME = process.env.HOME || "";
const { SKILLS_DIR } = await import("../lib/ego-paths.mjs");
const S = SKILLS_DIR;
const fsp = await import("node:fs/promises");
const core = await import(`${S}/ego-browser-core/scripts/core.mjs`);
const P = await import(`${S}/ego-browser-core/scripts/pixels.mjs`);
const { registry, resolveGame } = await import(`${S}/ego-game-registry/scripts/registry.mjs`);

const reg = await registry();
const { key, def } = resolveGame(reg, "florr.io");
const { page } = await core.ensureSpace(key, def, {});
await page.waitForTimeout(1200);
const s = await core.shot(page, key, "ok-button");
const img = P.decodePng(await fsp.readFile(s.screenshot));
const W = img.width, H = img.height;
console.log(`帧 ${W}x${H}  ${s.screenshot}`);

const isWhite = ([r, g, b]) => r > 232 && g > 232 && b > 232;
// 草地绿：G 明显高于 R/B
const isGrass = ([r, g, b]) => g > r + 25 && g > b + 25;
const neither = (c) => !isWhite(c) && !isGrass(c);

// 先找白框（最长连续白行）
let box = null;
for (let y = Math.round(H * 0.2); y < Math.round(H * 0.7); y++) {
  let best = 0, bx = -1, cur = 0, cx = -1;
  for (let x = Math.round(W * 0.1); x < Math.round(W * 0.9); x++) {
    if (isWhite(P.rgbAt(img, x, y))) { if (!cur) cx = x; cur++; if (cur > best) { best = cur; bx = cx; } }
    else cur = 0;
  }
  if (best >= 250 && (!box || best > box.len)) box = { y, x0: bx, x1: bx + best - 1, len: best };
}
if (!box) { console.log("❌ 没有白框，不是起名页"); process.exit(0); }
// 白框的垂直范围：以最佳行为中心上下扩，直到该行连续白段不足 250
let yTop = box.y, yBot = box.y;
const rowLen = (y) => {
  let best = 0, cur = 0;
  for (let x = Math.round(W * 0.1); x < Math.round(W * 0.9); x++) {
    if (isWhite(P.rgbAt(img, x, y))) { cur++; if (cur > best) best = cur; } else cur = 0;
  }
  return best;
};
while (yTop > 0 && rowLen(yTop - 1) >= 250) yTop--;
while (yBot < H - 1 && rowLen(yBot + 1) >= 250) yBot++;
console.log(`白框(输入框) x=[${box.x0},${box.x1}] y=[${yTop},${yBot}]  `
  + `中心 rel=(${(((box.x0 + box.x1) / 2) / W).toFixed(4)},${(((yTop + yBot) / 2) / H).toFixed(4)})`);

// 从白框右缘往右找按钮块
const cy = Math.round((yTop + yBot) / 2);
let gx0 = -1, gx1 = -1;
for (let x = box.x1 + 6; x < Math.min(W, box.x1 + 400); x++) {
  if (neither(P.rgbAt(img, x, cy))) {
    if (gx0 < 0) gx0 = x;
    gx1 = x;
    if (x - gx0 > 260) break;
  }
}
if (gx0 < 0) { console.log("右侧没找到按钮块"); process.exit(0); }
// 按钮的垂直范围：在按钮 x 中线上往下/上扩
const bx = Math.round((gx0 + Math.min(gx1, gx0 + 260)) / 2);
let bTop = cy, bBot = cy;
while (bTop > 0 && neither(P.rgbAt(img, bx, bTop - 1))) bTop--;
while (bBot < H - 1 && neither(P.rgbAt(img, bx, bBot + 1))) bBot++;
console.log(`按钮块 x=[${gx0},${gx1}] 竖向 x=${bx} 处 y=[${bTop},${bBot}]`);
console.log(`  → 若按钮=这一整块：中心 rel=(${(((gx0 + gx1) / 2) / W).toFixed(4)},${(((bTop + bBot) / 2) / H).toFixed(4)})`);
console.log(`  → 若把整块当按钮，宽度 ${gx1 - gx0}px（含可能的杂色）；高 ${bBot - bTop}px`);
// 打印这条扫描线上的颜色，便于人肉判断按钮到哪结束
let line = [];
for (let x = box.x1; x < Math.min(W, box.x1 + 320); x += 8) {
  const [r, g, b] = P.rgbAt(img, x, cy);
  line.push(`${x}:#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`);
}
console.log(`  扫描线 y=${cy}: ${line.join(" ")}`);
