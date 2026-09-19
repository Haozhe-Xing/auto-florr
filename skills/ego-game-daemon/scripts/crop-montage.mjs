// ego-game-daemon / crop-montage.mjs —— 把同一块 UI 区域从**多张真截图**里裁出来，
// 放大后排成一张竖条，给人眼核对。
//
// 为什么值得单独做个脚本（2026-09-19 靠它破了"点天赋反复升级取消"）：
// 当时所有线索都指向"模型把天赋点数读错了"，但**没人能证伪**这个假设 ——
// 模型读到的数字一直在跳（13 → 10 → 12 → **17**），看起来就像读错。
// 把它那个裁剪框从 6 张真截图里裁出来、放大、拼成一条（10 / 11 / 17 / 13 / 15 / 15），
// 一眼就看出：**数字清晰可读、模型也读对了，是点数真的在涨（升级发天赋点）**。
// 于是"点数变多 ⇒ 我刚撤销了天赋"这个推理被证伪 —— 而整套逻辑全靠它。
//
// 教训：**当"读数不可靠"成为假设时，先去人眼核一次原始像素。**
// 这条比读一万行日志都快，因为日志里只有"结论"，没有"证据"。
//
// 用法：
//   node crop-montage.mjs <目录> <文件名正则> <x0,y0,x1,y1> [--scale 2] [--last 6] [--out 路径]
//   node crop-montage.mjs ~/.workbuddy/ego-game-runs/florr.io 'talent-after\.png$' 95,185,325,245 --scale 3
//
// 默认输出 /tmp/<区域名>-montage.png，并在 stdout 打印每张的来源文件名（钉证据时用得上）。

import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import zlib from "node:zlib";
import { decodePng } from "../../ego-browser-core/scripts/pixels.mjs";

const argv = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : dflt;
};
// 位置参数：目录、文件名正则、裁剪框。选项必须成对写（--scale 2），值不会被当成位置参数。
const positional = [];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--scale" || argv[i] === "--last" || argv[i] === "--out") { i++; continue; }
  if (argv[i].startsWith("--")) continue;
  positional.push(argv[i]);
}
const [DIR, PAT, BOX] = positional;
if (!DIR || !PAT || !BOX) {
  console.error("用法: node crop-montage.mjs <目录> <文件名正则> <x0,y0,x1,y1> [--scale 2] [--last 6] [--out 路径]");
  process.exit(2);
}
const SCALE = Number(opt("--scale", 2));
const LAST = Number(opt("--last", 6));
const OUT = opt("--out", `/tmp/montage-${BOX.replace(/,/g, "_")}.png`);
const [x0, y0, x1, y1] = BOX.split(",").map(Number);
const re = new RegExp(PAT);

let listing = [];
try {
  listing = readdirSync(DIR);
} catch (e) {
  console.error(`目录读不了：${DIR}（${e.code}）`);
  process.exit(1);
}
const files = listing.filter((f) => re.test(f)).sort().slice(-LAST);
if (!files.length) {
  console.error(`没有文件匹配 ${PAT}（目录 ${DIR}）—— 空 glob 不会报错但这里必须显式失败`);
  process.exit(1);
}

// ---- 迷你 PNG 编码器（与 test-talents.mjs 里那份同源；纯 Node，无需依赖）----
const CRC = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
const crc32 = (b) => {
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};
function encodePng(width, height, rgbAt) {
  const raw = Buffer.alloc(height * (1 + width * 3));
  let p = 0;
  for (let y = 0; y < height; y++) {
    raw[p++] = 0;
    for (let x = 0; x < width; x++) { const [r, g, b] = rgbAt(x, y); raw[p++] = r; raw[p++] = g; raw[p++] = b; }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const cw = (x1 - x0) * SCALE, ch = (y1 - y0) * SCALE;
const imgs = [];
for (const f of files) {
  const img = decodePng(readFileSync(join(DIR, f)));
  imgs.push({ f, img });
}
const W = cw, H = ch * imgs.length;
const montage = encodePng(W, H, (x, y) => {
  const idx = Math.floor(y / ch);
  const { img } = imgs[idx];
  const sx = x0 + Math.floor(x / SCALE), sy = y0 + Math.floor((y % ch) / SCALE);
  if (sx < 0 || sy < 0 || sx >= img.width || sy >= img.height) return [0, 0, 0];
  const o = (sy * img.width + sx) * img.bpp;
  return [img.data[o], img.data[o + 1], img.data[o + 2]];
});
writeFileSync(OUT, montage);
console.log(`区域 [${BOX}] ×${SCALE}，${imgs.length} 帧，每帧 ${cw}×${ch} → ${W}×${H}`);
imgs.forEach((it, i) => console.log(`  ${i + 1}. ${it.f}  (${it.img.width}×${it.img.height})`));
console.log(`写出 ${OUT}`);
