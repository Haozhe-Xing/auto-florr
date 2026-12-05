// probe-name-screen.mjs —— florr.io 的「起名页」到底是 DOM 还是 canvas？
//
// 为什么必须弄清楚：daemon 的 menu 分支只有一套逻辑（找「开始」按钮），而主菜单至少有
// 两个变体：
//   A) 标题页：一个「开始」按钮 → 老逻辑正常（ui-cache 里 menuStart 命中 141 次）
//   B) 起名页：一个输入框 + 一个「确定」按钮 → 老逻辑把缓存的「开始」位置硬套上去，
//      点到的是**空白草地**，永远进不去（2026-09-18 20:27 起整轮 0% 在局内）
// 判据不能靠模型读图（它嘴上说"点击确认按钮"，给的坐标是空的），得靠页面结构。
//
// **只读**探针：不点、不拖、不输入。
// 用法：ego-browser nodejs < probe-name-screen.mjs
const HOME = process.env.HOME || "";
const { SKILLS_DIR } = await import("../lib/ego-paths.mjs");
const S = SKILLS_DIR;
const core = await import(`${S}/ego-browser-core/scripts/core.mjs`);
const P = await import(`${S}/ego-browser-core/scripts/pixels.mjs`);
const fsp = await import("node:fs/promises");
const { registry, resolveGame } = await import(`${S}/ego-game-registry/scripts/registry.mjs`);

const reg = await registry();
const { key, def } = resolveGame(reg, "florr.io");
const { page } = await core.ensureSpace(key, def, {});

// 等页面静下来：起名页是在 canvas 上画出来的，DOM 里看不到
await page.waitForTimeout(3000);
const shot = await core.shot(page, key, "probe-name");
const img = P.decodePng(await fsp.readFile(shot.screenshot));
console.log(`截图 ${img.W}x${img.H}  ${shot.screenshot}`);

const dump = await page.evaluate(() => {
  const vw = window.innerWidth, vh = window.innerHeight;
  const nodes = [];
  const walk = (el, depth) => {
    if (depth > 5) return;
    for (const c of el.children) {
      const r = c.getBoundingClientRect();
      const s = getComputedStyle(c);
      nodes.push({
        d: depth, tag: c.tagName.toLowerCase(), id: c.id || null,
        cls: c.className ? String(c.className).slice(0, 50) : null,
        pointer: s.cursor === "pointer" ? 1 : 0,
        box: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
        text: (c.innerText || "").replace(/\s+/g, " ").trim().slice(0, 60),
      });
      walk(c, depth + 1);
    }
  };
  walk(document.body, 0);
  const ls = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i); const v = localStorage.getItem(k) || "";
    ls[k] = v.length > 50 ? v.slice(0, 50) + `…(${v.length})` : v;
  }
  return {
    vw, vh, url: location.href,
    pointerNodes: nodes.filter((n) => n.pointer),
    inputs: [...document.querySelectorAll("input,textarea")].map((c) => ({
      type: c.type, box: (() => { const r = c.getBoundingClientRect();
        return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]; })(),
    })),
    nodeCount: nodes.length, ls,
    bodyText: (document.body.innerText || "").replace(/\s+/g, " ").trim().slice(0, 200),
  };
});

for (const n of dump.inputs) console.log(`input ${JSON.stringify(n)}`);
console.log(`\nbody 文本: "${dump.bodyText}"`);
console.log(`DOM 节点数(≤深度5): ${dump.nodeCount}   带 cursor:pointer 的: ${dump.pointerNodes.length}`);
for (const n of dump.pointerNodes.slice(0, 30)) {
  console.log(`  d=${n.d} <${n.tag}> box=${JSON.stringify(n.box)} "${n.text}" id=${n.id} cls=${n.cls}`);
}
console.log(`\nlocalStorage:`);
for (const [k, v] of Object.entries(dump.ls)) console.log(`  ${k} = ${v}`);

// 起名页的几何：白输入框 + 灰色「确定」按钮，用像素把它们找出来
// （DOM 里没有，就只能量。白框 = 画面里唯一的大片近白矩形）
const W = img.W, H = img.H;
const px = (x, y) => {
  const i = (y * W + x) * img.ch;
  return [img.data[i], img.data[i + 1], img.data[i + 2]];
};
const nearWhite = ([r, g, b]) => r > 235 && g > 235 && b > 235;
let x0 = W, x1 = -1, y0 = H, y1 = -1;
for (let y = 0; y < H; y += 2) {
  for (let x = 0; x < W; x += 2) {
    if (nearWhite(px(x, y))) {
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
  }
}
if (x1 > x0 && (x1 - x0) > 30) {
  console.log(`\n近白矩形 bbox=[${x0},${y0},${x1},${y1}]  `
    + `中心 rel=(${(((x0 + x1) / 2) / W).toFixed(4)},${(((y0 + y1) / 2) / H).toFixed(4)})`);
  // 同行往右扫「确定」按钮：灰底(≈#8a8a8a)圆角块
  const cy = Math.round((y0 + y1) / 2);
  let bx0 = -1, bx1 = -1;
  for (let x = x1 + 5; x < W; x++) {
    const [r, g, b] = px(x, cy);
    const grey = r > 90 && r < 190 && Math.abs(r - g) < 12 && Math.abs(g - b) < 12;
    if (grey) { if (bx0 < 0) bx0 = x; bx1 = x; }
    else if (bx0 > 0 && x - bx1 > 6) break;
  }
  if (bx1 > bx0) {
    console.log(`「确定」候选 bbox=[${bx0},${y0},${bx1},${y1}]  `
      + `中心 rel=(${(((bx0 + bx1) / 2) / W).toFixed(4)},${(((y0 + y1) / 2) / H).toFixed(4)})`);
  } else {
    console.log(`右侧没扫到灰色块（cy=${cy}）`);
  }
} else {
  console.log(`\n画面里没有大片近白矩形 → 现在不是起名页`);
}
