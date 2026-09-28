// live-name-type.mjs —— 起名页：点输入框 + 打字**能否生效**（故意不点「确定」）。
//
// 为什么分两步：昵称是**永久唯一、确认后不可更改**的。在没跟用户确认用哪个名字之前，
// 不该拿一个真名字去试错。所以这里只验"机制通不通"：
//   ① 用像素量出白色输入框与灰色「确定」的精确位置（别靠肉眼估）
//   ② 点一下输入框、敲几个字符，看框里有没有多出深色像素（= 文字）
//   ③ 退格清空，把页面还原成"没动过"
// 只要 ② 有反应，就说明键盘事件能被 canvas 版输入框吃到，剩下的只是取名问题。
//
// 用法：ego-browser nodejs < live-name-type.mjs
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
await page.waitForTimeout(1500);

const snap = async (tag) => {
  const s = await core.shot(page, key, tag);
  return { path: s.screenshot, img: P.decodePng(await fsp.readFile(s.screenshot)) };
};
const darkIn = (img, box) => {
  let n = 0;
  for (let y = box[1] + 2; y < box[3] - 2; y++) {
    for (let x = box[0] + 4; x < box[2] - 4; x++) {
      const [r, g, b] = P.rgbAt(img, x, y);
      if (r < 120 && g < 120 && b < 120) n++;
    }
  }
  return n;
};

// ---- ① 像素量几何 ----
const first = await snap("name-0-before");
const img0 = first.img;
const W = img0.width, H = img0.height;
console.log(`帧 ${W}x${H}   截图 ${first.path}`);
const nearWhite = ([r, g, b]) => r > 232 && g > 232 && b > 232;
// ⚠️ 不能直接对"所有近白像素"取 bbox —— 画面里白色的东西不止输入框：
//    "florr.io" 标题、提示文字、右上角的白色小圆点都会进来（实测 bbox 被撑成 245px 高）。
//    输入框的特征是**一整行连续的白**，所以按行找最长连续白段，再挑"够长且多行连续"的那一带。
const runs = [];
for (let y = Math.round(H * 0.15); y < Math.round(H * 0.75); y++) {
  let best = 0, bestX = -1, cur = 0, curX = -1;
  for (let x = Math.round(W * 0.1); x < Math.round(W * 0.9); x++) {
    if (nearWhite(P.rgbAt(img0, x, y))) {
      if (cur === 0) curX = x;
      cur++;
      if (cur > best) { best = cur; bestX = curX; }
    } else cur = 0;
  }
  if (best >= 250) runs.push({ y, x0: bestX, x1: bestX + best - 1, len: best });
}
if (runs.length < 10) {
  console.log(`❌ 没找到够长的连续白条（only ${runs.length} 行）—— 现在不是起名页，无事可做`);
  process.exit(0);
}
// 取最长的那条带（连续 y）
const yA = runs[0].y, yB = runs[runs.length - 1].y;
const x0 = Math.min(...runs.map((r) => r.x0)), x1 = Math.max(...runs.map((r) => r.x1));
const y0 = yA, y1 = yB;
const box = [x0, y0, x1, y1];
const inRel = [((x0 + x1) / 2) / W, ((y0 + y1) / 2) / H];
console.log(`输入框 bbox=[${x0},${y0},${x1},${y1}]  中心 rel=(${inRel[0].toFixed(4)},${inRel[1].toFixed(4)})`);

const cy = Math.round((y0 + y1) / 2);
let bx0 = -1, bx1 = -1;
for (let x = x1 + 4; x < Math.min(W, x1 + 400); x++) {
  const [r, g, b] = P.rgbAt(img0, x, cy);
  const grey = r > 90 && r < 200 && Math.abs(r - g) < 14 && Math.abs(g - b) < 14;
  if (grey) { if (bx0 < 0) bx0 = x; bx1 = x; } else if (bx0 > 0 && x - bx1 > 5) break;
}
const okRel = bx1 > bx0 ? [((bx0 + bx1) / 2) / W, cy / H] : null;
console.log(okRel
  ? `「确定」 bbox=[${bx0},${y0},${bx1},${y1}]  中心 rel=(${okRel[0].toFixed(4)},${okRel[1].toFixed(4)})`
  : "⚠️ 右侧没扫到灰色块（只影响日后点确定，不影响本次验证）");

// ---- ② 点输入框 + 打字 ----
const beforeDark = darkIn(img0, box);
const [ccx, ccy] = await core.at(page, inRel[0], inRel[1]);
await page.mouse.click(ccx, ccy, { label: "起名页输入框" });
await page.waitForTimeout(400);
await page.keyboard.type("florry", { delay: 60 });
await page.waitForTimeout(700);
const typed = await snap("name-1-typed");
const typedDark = darkIn(typed.img, box);
console.log(`\n输入框内深色像素: 打字前 ${beforeDark} → 打字后 ${typedDark}  `
  + `${typedDark > beforeDark + 30 ? "✅ 打字生效（框里出现文字）" : "❌ 打字没反应"}`);

// ---- ③ 还原 ----
for (let i = 0; i < 20; i++) await page.keyboard.press("Backspace").catch(() => {});
await page.waitForTimeout(600);
const back = await snap("name-2-cleared");
const backDark = darkIn(back.img, box);
console.log(`清空后深色像素 ${backDark}  ${backDark <= beforeDark + 30 ? "✅ 已还原" : `⚠️ 没清干净，看图 ${back.path}`}`);
console.log(`\n（**没有点「确定」** —— 昵称永久唯一，确认前不动真格）`);
