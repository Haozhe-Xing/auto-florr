// ego-browser-core / pixels.mjs —— 在浏览器运行时里"读像素"。
//
// 为什么需要它：画布游戏（canvas）没有 DOM 可查，UI 元素抓不到、点不准。
// 之前只能靠模型看截图猜坐标，误差很大（实测经常差几十像素点空）。
// 这里直接用 Node 自带的 zlib 解开 PNG，按颜色找连通块，坐标是真实像素，
// 于是"找到某个按钮/格子/高亮节点"变成一件确定性的事。
//
// 只依赖 node:zlib —— ego-browser 的 nodejs 沙箱里可用（已实测）。

import zlib from "node:zlib";

/** 解 8bit 非隔行 PNG -> { width, height, bpp, colorType, data, palette } */
export function decodePng(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat = [];
  let palette = null;
  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === "PLTE") palette = Buffer.from(data);
    else if (type === "IDAT") idat.push(Buffer.from(data));
    else if (type === "IEND") break;
    pos += 12 + len;
  }
  if (interlace) throw new Error("interlaced PNG unsupported");
  if (bitDepth !== 8) throw new Error(`only 8-bit PNG supported (got ${bitDepth})`);
  const chan = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!chan) throw new Error(`unsupported colorType ${colorType}`);

  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = chan;
  const stride = width * bpp;
  const out = Buffer.alloc(width * height * bpp);
  let prev = Buffer.alloc(stride);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const f = raw[p++];                       // 行首是 filter 类型
    const line = raw.subarray(p, p + stride);
    p += stride;
    const cur = out.subarray(y * stride, (y + 1) * stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;  // 左
      const b = prev[i];                      // 上
      const c = i >= bpp ? prev[i - bpp] : 0; // 左上
      let v = line[i];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        v += pa <= pb && pa <= pc ? a : (pb <= pc ? b : c);
      }
      cur[i] = v & 255;
    }
    prev = cur;
  }
  return { width, height, bpp, colorType, data: out, palette };
}

export function rgbAt(img, x, y) {
  const { width, height, bpp, data, colorType, palette } = img;
  if (x < 0 || y < 0 || x >= width || y >= height) return null;
  const o = (y * width + x) * bpp;
  if (colorType === 3) {
    const i = data[o] * 3;
    return [palette[i], palette[i + 1], palette[i + 2]];
  }
  if (colorType === 0 || colorType === 4) return [data[o], data[o], data[o]];
  return [data[o], data[o + 1], data[o + 2]];
}

/** 区域内有多少像素接近 color（±tol 每通道）。 */
export function countColor(img, color, tol, box) {
  const { width, height } = img;
  const [x0, y0, x1, y1] = box || [0, 0, width, height];
  let n = 0;
  for (let y = y0; y < Math.min(y1, height); y++) {
    for (let x = x0; x < Math.min(x1, width); x++) {
      const c = rgbAt(img, x, y);
      if (c && Math.abs(c[0] - color[0]) <= tol && Math.abs(c[1] - color[1]) <= tol
          && Math.abs(c[2] - color[2]) <= tol) n++;
    }
  }
  return n;
}

/** 区域内出现最多的量化颜色 —— 用来判断"这屏到底是什么"（面板底色等）。 */
export function dominantColor(img, box, step = 4) {
  const { width, height } = img;
  const [x0, y0, x1, y1] = box || [0, 0, width, height];
  const cnt = new Map();
  let tot = 0;
  for (let y = y0; y < Math.min(y1, height); y += step) {
    for (let x = x0; x < Math.min(x1, width); x += step) {
      const c = rgbAt(img, x, y);
      const k = `${c[0] >> 4 << 4},${c[1] >> 4 << 4},${c[2] >> 4 << 4}`;
      cnt.set(k, (cnt.get(k) || 0) + 1);
      tot++;
    }
  }
  const [k, n] = [...cnt.entries()].sort((a, b) => b[1] - a[1])[0] || ["", 0];
  return { rgb: k ? k.split(",").map(Number) : null, share: n / Math.max(tot, 1) };
}

/**
 * 找与 color 接近的像素连通块（4 邻域）。
 * 返回 [{ n, cx, cy, w, h, x0,y0,x1,y1 }]，坐标是整图像素。
 * minSize 用来滤掉噪点；w/h 过滤用来排除大色块。
 */
export function findBlobs(img, color, tol, box, minSize = 300) {
  const { width, height } = img;
  const [bx0, by0, bx1, by1] = box || [0, 0, width, height];
  const X1 = Math.min(bx1, width), Y1 = Math.min(by1, height);
  const W = X1 - bx0, H = Y1 - by0;
  if (W <= 0 || H <= 0) return [];

  const mask = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const c = rgbAt(img, bx0 + x, by0 + y);
      if (c && Math.abs(c[0] - color[0]) <= tol && Math.abs(c[1] - color[1]) <= tol
          && Math.abs(c[2] - color[2]) <= tol) mask[y * W + x] = 1;
    }
  }

  const seen = new Uint8Array(W * H);
  const blobs = [];
  const stack = [];
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i0 = y * W + x;
      if (!mask[i0] || seen[i0]) continue;
      stack.length = 0;
      stack.push(i0);
      seen[i0] = 1;
      let n = 0, sx = 0, sy = 0, mnx = x, mxx = x, mny = y, mxy = y;
      while (stack.length) {
        const i = stack.pop();
        const cy = (i / W) | 0, cx = i % W;
        n++; sx += cx; sy += cy;
        if (cx < mnx) mnx = cx;
        if (cx > mxx) mxx = cx;
        if (cy < mny) mny = cy;
        if (cy > mxy) mxy = cy;
        if (cx > 0 && mask[i - 1] && !seen[i - 1]) { seen[i - 1] = 1; stack.push(i - 1); }
        if (cx < W - 1 && mask[i + 1] && !seen[i + 1]) { seen[i + 1] = 1; stack.push(i + 1); }
        if (cy > 0 && mask[i - W] && !seen[i - W]) { seen[i - W] = 1; stack.push(i - W); }
        if (cy < H - 1 && mask[i + W] && !seen[i + W]) { seen[i + W] = 1; stack.push(i + W); }
      }
      if (n >= minSize) {
        blobs.push({
          n,
          cx: Math.round(bx0 + sx / n),
          cy: Math.round(by0 + sy / n),
          w: mxx - mnx + 1,
          h: mxy - mny + 1,
          x0: bx0 + mnx, y0: by0 + mny, x1: bx0 + mxx, y1: by0 + mxy,
        });
      }
    }
  }
  return blobs;
}

/** 按配置筛选"像 UI 格子/节点"的块：尺寸落在 [minW,maxW] 且接近正方形。 */
export function pickTiles(blobs, opts = {}) {
  const { minW = 40, maxW = 130, squareTol = 0.35 } = opts;
  return blobs.filter((b) => {
    if (b.w < minW || b.w > maxW || b.h < minW || b.h > maxW) return false;
    const r = b.w / b.h;
    return Math.abs(r - 1) <= squareTol;
  });
}

// ---------------------------------------------------------------- 裁剪与再编码
//
// 用途：把界面上一个小区域（比如「N 天赋点」那个数字）抠出来放大，再交给 VLM 认字。
// 直接整屏丢给模型时，这种小字经常认不出来（实测返回 null）；裁出来放大 4 倍就稳了。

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

/** 裁一块出来（统一转成 8bit RGB），可选最近邻放大。 */
export function crop(img, box, scale = 1) {
  const [x0, y0, x1, y1] = box;
  const cw = Math.max(1, x1 - x0);
  const chh = Math.max(1, y1 - y0);
  const width = cw * scale;
  const height = chh * scale;
  const data = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const c = rgbAt(img, x0 + Math.floor(x / scale), y0 + Math.floor(y / scale)) || [0, 0, 0];
      const o = (y * width + x) * 3;
      data[o] = c[0];
      data[o + 1] = c[1];
      data[o + 2] = c[2];
    }
  }
  return { width, height, bpp: 3, colorType: 2, data, palette: null };
}

/** 把 8bit RGB 的像素图编码回 PNG（filter 全用 0，够用且简单）。 */
export function encodePng(img) {
  const { width, height, data } = img;
  const raw = Buffer.alloc(height * (1 + width * 3));
  let p = 0;
  for (let y = 0; y < height; y++) {
    raw[p++] = 0;
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 3;
      raw[p++] = data[o];
      raw[p++] = data[o + 1];
      raw[p++] = data[o + 2];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 6 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** 裁 + 放大 + 编码 base64，直接喂给 VLM 认字。 */
export function cropToBase64(img, box, scale = 4) {
  return encodePng(crop(img, box, scale)).toString("base64");
}
