// ego-game-daemon / test-talents.mjs —— 像素分析链路的回归测试。
//
// 为什么要有：这套东西全靠"从截图里算坐标"，一旦 PNG 解码或连通块出错，
// 表现是"天赋点莫名被点空"这种很难复现的现象。所以用一张**自己造的、答案已知**的
// PNG 把它钉住：画一块红面板 + 两个绿圆，解码后必须不多不少找到两个圆、圆心必须对得上。
//
// 跑法：node test-talents.mjs     （纯 Node，不需要浏览器）
// 注：ego-browser 的 nodejs 沙箱里也能跑，方便现场排障。

import zlib from "node:zlib";
import { decodePng, findBlobs, pickTiles, countColor } from "../../ego-browser-core/scripts/pixels.mjs";
import { judgeTalentPress, bagOpenCoord } from "./talents.mjs";

// ---------------------------------------------------------------- 迷你 PNG 编码器
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** 用 rgbAt(x,y) 回调生成一张 8bit RGB PNG。 */
function encodePng(width, height, rgbAt) {
  const raw = Buffer.alloc(height * (1 + width * 3));
  let p = 0;
  for (let y = 0; y < height; y++) {
    raw[p++] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const [r, g, b] = rgbAt(x, y);
      raw[p++] = r; raw[p++] = g; raw[p++] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 2;   // colorType: truecolor RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------- 造一张已知答案的图
const RED = [216, 72, 72];
const GREEN = [125, 170, 120];
const W = 260, H = 160;
const CIRCLES = [{ cx: 60, cy: 50, r: 16 }, { cx: 190, cy: 110, r: 16 }];

const png = encodePng(W, H, (x, y) => {
  for (const c of CIRCLES) {
    if ((x - c.cx) ** 2 + (y - c.cy) ** 2 <= c.r ** 2) return GREEN;
  }
  return RED;
});

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}

console.log("[1] PNG 解码");
const img = decodePng(png);
check("尺寸正确", img.width === W && img.height === H, `got ${img.width}x${img.height}`);
check("色深/类型正确", img.bpp === 3 && img.colorType === 2);
check("背景像素 = 红", JSON.stringify(decodePng(png) && [img.data[0], img.data[1], img.data[2]]) === JSON.stringify(RED));

console.log("[2] 颜色计数");
check("红色占绝大多数", countColor(img, RED, 5) > 0.9 * W * H / 1);
check("绿色像素 ≈ 两个圆面积", Math.abs(countColor(img, GREEN, 5) - 2 * Math.PI * 16 * 16) < 220,
  `got ${countColor(img, GREEN, 5)}`);

console.log("[3] 连通块定位");
const blobs = findBlobs(img, GREEN, 30, [0, 0, W, H], 200).sort((a, b) => a.cx - b.cx);
check("正好找到 2 个绿块", blobs.length === 2, `got ${blobs.length}`);
if (blobs.length === 2) {
  check("圆心1 对得上", Math.abs(blobs[0].cx - CIRCLES[0].cx) <= 1.5 && Math.abs(blobs[0].cy - CIRCLES[0].cy) <= 1.5,
    `got (${blobs[0].cx},${blobs[0].cy})`);
  check("圆心2 对得上", Math.abs(blobs[1].cx - CIRCLES[1].cx) <= 1.5 && Math.abs(blobs[1].cy - CIRCLES[1].cy) <= 1.5,
    `got (${blobs[1].cx},${blobs[1].cy})`);
  check("直径 ≈ 32", Math.abs(blobs[0].w - 32) <= 2, `got ${blobs[0].w}`);
}

console.log("[4] 尺寸过滤（排除面板色带那种大色块）");
const band = [{ cx: 10, cy: 10, w: 720, h: 62, n: 9999 }, { cx: 10, cy: 10, w: 65, h: 64, n: 2000 }];
check("pickTiles 只留正方形小块", pickTiles(band, { minW: 40, maxW: 130 }).length === 1);
// 真图里绿节点是 65x65，红色面板是 640x640 —— 过滤器必须把两者分开
check("大色块被排除", pickTiles([{ cx: 1, cy: 1, w: 640, h: 640, n: 9e5 }], { minW: 40, maxW: 130 }).length === 0);

console.log("[5] 噪声尺寸");
const big = findBlobs(img, GREEN, 30, [0, 0, W, H], 100000);
check("minSize 卡住小目标", big.length === 0, `got ${big.length}`);

// 这是整个天赋逻辑里唯一"会对外界造成破坏"的判断：把点数变化翻译成"刚才那一下干了什么"。
// 判错的后果是把玩家已经加好的天赋取消掉，所以必须钉死。
console.log("[6] 点数变化 -> 动作判定");
check("点数 1->0 = 分配成功", judgeTalentPress(1, 0) === "allocated");
check("点数 0->1 = 按到了已分配节点（撤销）", judgeTalentPress(0, 1) === "revoked");
check("点数 2->1 = 分配成功", judgeTalentPress(2, 1) === "allocated");
check("点数 1->2 = 撤销", judgeTalentPress(1, 2) === "revoked");
check("点数不变 = 没生效", judgeTalentPress(3, 3) === "noop");
check("读不到点数(prev) = unknown, 不能当 0", judgeTalentPress(null, 0) === "unknown");
check("读不到点数(next) = unknown, 不能当 0", judgeTalentPress(2, null) === "unknown");
check("读不到点数(undefined) = unknown", judgeTalentPress(2, undefined) === "unknown");

// ---- 可复用性：找"打开背包"按钮的坐标，**不能依赖中文键名** ----
// 早先写死 `def.ui.actionBar.背包`，换个游戏/换个叫法就悄悄失效（表现为"背包永远打不开"）。
console.log("[7] bagOpenCoord：换游戏/换语言也要能找到开背包的点");
{
  const A = [0.021, 0.777];
  check("① def.backpack.openAt 优先（新游戏只要量这一个点）",
    JSON.stringify(bagOpenCoord({ backpack: { openAt: A } })) === JSON.stringify(A));
  check("② 英文键 bag 认得出来",
    JSON.stringify(bagOpenCoord({ ui: { actionBar: { bag: A } } })) === JSON.stringify(A));
  check("③ 英文键 BackPack 大小写不敏感",
    JSON.stringify(bagOpenCoord({ ui: { actionBar: { BackPack: A } } })) === JSON.stringify(A));
  check("④ 中文键「背包」也还认（兼容老注册表）",
    JSON.stringify(bagOpenCoord({ ui: { actionBar: { 背包: A } } })) === JSON.stringify(A));
  check("⑤ 别的语言/叫法：inventory、物品栏",
    JSON.stringify(bagOpenCoord({ ui: { actionBar: { inventory: A } } })) === JSON.stringify(A)
    && JSON.stringify(bagOpenCoord({ ui: { actionBar: { 物品栏: A } } })) === JSON.stringify(A));
  check("⑥ 键名陌生（如「天赋」）→ 不认，返回 null 交给模型兜底",
    bagOpenCoord({ ui: { actionBar: { 天赋: [0.1, 0.1] } } }) === null);
  check("⑦ 什么都没配 → null（不该硬编一个坐标出来）", bagOpenCoord({}) === null);
  check("⑧ 值不是数字数组 → 忽略", bagOpenCoord({ backpack: { openAt: ["a", "b"] } }) === null);
  // florr 真实 def 两条路都有，且是同一个点 —— 保证重构后行为不变
  check("⑨ openAt 与 actionBar 同时存在时以 openAt 为准",
    JSON.stringify(bagOpenCoord({
      backpack: { openAt: [0.02, 0.78] },
      ui: { actionBar: { 背包: [0.99, 0.99] } },
    })) === JSON.stringify([0.02, 0.78]));
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
