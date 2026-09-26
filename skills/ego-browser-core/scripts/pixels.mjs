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

/**
 * 取某个像素的 RGB。
 *
 * 🔴 坐标**必须**先 `Math.floor`（下面第一行就是最后一道闸），因为类型化数组的**小数下标
 * 不报错，只会静默返回 `undefined`**。2026-09-26 就栽在这上面：区域层把 0..1 归一化框
 * × 帧尺寸算出来是 `[60.003, 160.0008, 780.00007, 849.997]`，喂进来之后**每一个像素**
 * 都取成 `undefined`，`Math.abs(undefined - 78) <= 45` 恒为 false（NaN 比较恒假）→
 * `findBlobs` 一个连通块都不剩（真帧实测 18 → 0）。更坏的是 `countColor` 那一路：
 * 它**一声不响**地数出 0 个匹配像素 = "面板没开" = 跳过点击 —— 形状和 2026-09-18
 * 那次「海水被当成背包面板」完全一样：**不报错的错误判断**。
 * 取整之后，小数框最多差 1px，行为与整数框一致。
 */
export function rgbAt(img, x, y) {
  const { width, height, bpp, data, colorType, palette } = img;
  x = Math.floor(x); y = Math.floor(y);
  if (!(x >= 0) || !(y >= 0) || x >= width || y >= height) return null;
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
 * 把框的四条边收敛成**整数像素**。`def` 缺省为整幅。
 *
 * 为什么必须在入口收敛：下面那些掩膜/连通域函数拿 box 当**下标算术**用
 * （`i % W`、`mask[i - W]`、`new Uint8Array(W * H)`）。W 一旦带小数，整张掩膜的
 * 相邻关系就与图像错位 —— 块会被切碎，甚至一个都不剩（见 `rgbAt` 那条注释）。
 * 于是「框偏了 0.003 像素」会变成「什么都没找到」，而不是「差一点点」。
 */
const normBox = (box, width, height) => {
  const [a, b, c, d] = box || [0, 0, width, height];
  return [Math.round(a), Math.round(b), Math.round(c), Math.round(d)];
};

/**
 * 找与 color 接近的像素连通块（4 邻域）。
 * 返回 [{ n, cx, cy, w, h, x0,y0,x1,y1 }]，坐标是整图像素。
 * minSize 用来滤掉噪点；w/h 过滤用来排除大色块。
 */
export function findBlobs(img, color, tol, box, minSize = 300) {
  const { width, height } = img;
  const [bx0, by0, bx1, by1] = normBox(box, width, height);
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

// ---------------------------------------------------------------- 二值掩码 / 连通域 / 距离 / 路径
//
// 上面那些是"按颜色找块"，够用于按钮和格子。但有一类界面**必须沿着一条线走**：
// 比如 florr.io 的 AFK 检查（"Drag the circle until the end"）—— 一条粗带子从起点绕到终点，
// 要求按住鼠标沿它拖过去。这种问题要的不是"某个色块在哪"，而是**一条骨架路径**：
//   掩码 → 连通域 → 距离变换 → 最大间隙路径(widest path) → 折线简化。
// 所以这一节补的是这几块通用的像素几何，纯函数、不碰浏览器。

/** 按谓词取二值掩码。pred([r,g,b], x, y) -> 真值。返回 { mask, w, h, x0, y0 }，mask 是 Uint8Array。 */
export function toMask(img, pred, box) {
  const { width, height } = img;
  const [bx0, by0, bx1, by1] = normBox(box, width, height);
  const X0 = Math.max(0, bx0), Y0 = Math.max(0, by0);
  const X1 = Math.min(bx1, width), Y1 = Math.min(by1, height);
  const w = Math.max(0, X1 - X0), h = Math.max(0, Y1 - Y0);
  const mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = rgbAt(img, X0 + x, Y0 + y);
      if (c && pred(c, X0 + x, Y0 + y)) mask[y * w + x] = 1;
    }
  }
  return { mask, w, h, x0: X0, y0: Y0 };
}

/**
 * 连通域标记（迭代式 flood fill，不递归 —— 大掩码递归会爆栈）。
 *
 * @param opts.withLabels 额外在返回的数组上挂一个 `.labels`（Int32Array，每像素 -> 域下标，-1 为背景）。
 *   需要"按域统计另一个场（比如距离变换）"时用它，省得每个域重跑一遍标注。
 * @returns [{ n, cx, cy, x0,y0,x1,y1, seed }]，seed 是该域第一个像素在 mask 里的下标。
 */
export function labelComponents(mask, w, h, opts = {}) {
  const connectivity = opts.connectivity ?? 8;
  const minSize = opts.minSize ?? 1;
  const seen = new Uint8Array(w * h);
  const labels = opts.withLabels ? new Int32Array(w * h).fill(-1) : null;
  const out = [];
  const stack = new Int32Array(w * h);
  const D4 = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const D8 = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  const dirs = connectivity === 4 ? D4 : D8;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i0 = y * w + x;
      if (!mask[i0] || seen[i0]) continue;
      let sp = 0;
      stack[sp++] = i0;
      seen[i0] = 1;
      const slots = [];
      let n = 0, sx = 0, sy = 0, mnx = x, mxx = x, mny = y, mxy = y;
      while (sp > 0) {
        const i = stack[--sp];
        const cy = (i / w) | 0, cx = i - cy * w;
        if (labels) slots.push(i);
        n++; sx += cx; sy += cy;
        if (cx < mnx) mnx = cx;
        if (cx > mxx) mxx = cx;
        if (cy < mny) mny = cy;
        if (cy > mxy) mxy = cy;
        for (const [dx, dy] of dirs) {
          const nx = cx + dx, ny = cy + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const j = ny * w + nx;
          if (mask[j] && !seen[j]) { seen[j] = 1; stack[sp++] = j; }
        }
      }
      if (n >= minSize) {
        const idx = out.length;
        if (labels) for (const i of slots) labels[i] = idx;
        out.push({
          n, seed: i0,
          cx: Math.round(sx / n), cy: Math.round(sy / n),
          x0: mnx, y0: mny, x1: mxx, y1: mxy,
        });
      }
    }
  }
  if (labels) out.labels = labels;
  return out;
}

/** 缩小（盒式平均）—— 大图做连通域/寻路前先降采样，速度差一个数量级，精度够用。 */
export function downscale(img, factor = 2) {
  if (factor <= 1) return img;
  const { width, height, bpp, data, colorType, palette } = img;
  const w = Math.max(1, Math.floor(width / factor));
  const h = Math.max(1, Math.floor(height / factor));
  const out = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0, n = 0;
      for (let yy = y * factor; yy < Math.min(height, (y + 1) * factor); yy++) {
        for (let xx = x * factor; xx < Math.min(width, (x + 1) * factor); xx++) {
          const c = rgbAt(img, xx, yy);
          if (!c) continue;
          r += c[0]; g += c[1]; b += c[2]; n++;
        }
      }
      const o = (y * w + x) * 3;
      out[o] = n ? Math.round(r / n) : 0;
      out[o + 1] = n ? Math.round(g / n) : 0;
      out[o + 2] = n ? Math.round(b / n) : 0;
    }
  }
  return { width: w, height: h, bpp: 3, colorType: 2, data: out, palette: null };
}

/**
 * 距离变换：每个前景像素到**最近背景**的距离（chamfer 3-4 近似欧氏，误差 <2%）。
 * 它是"最大间隙路径"的核心 —— 沿距离场最高的地方走，就等于走在带子的中轴上。
 */
export function distanceTransform(mask, w, h) {
  const INF = 1e9;
  const d = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) d[i] = mask[i] ? INF : 0;
  const a = 1, b = Math.SQRT2;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (d[i] === 0) continue;
      let v = d[i];
      if (y > 0) {
        if (d[i - w] + a < v) v = d[i - w] + a;
        if (x > 0 && d[i - w - 1] + b < v) v = d[i - w - 1] + b;
        if (x < w - 1 && d[i - w + 1] + b < v) v = d[i - w + 1] + b;
      }
      if (x > 0 && d[i - 1] + a < v) v = d[i - 1] + a;
      d[i] = v;
    }
  }
  for (let y = h - 1; y >= 0; y--) {
    for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      if (d[i] === 0) continue;
      let v = d[i];
      if (y < h - 1) {
        if (d[i + w] + a < v) v = d[i + w] + a;
        if (x > 0 && d[i + w - 1] + b < v) v = d[i + w - 1] + b;
        if (x < w - 1 && d[i + w + 1] + b < v) v = d[i + w + 1] + b;
      }
      if (x < w - 1 && d[i + 1] + a < v) v = d[i + 1] + a;
      d[i] = v;
    }
  }
  return d;
}

/**
 * 把不在掩码里的种子吸附到最近的掩码像素（掩码里没有就返回 -1）。
 * 用途：模型/另一处算出来的点常常落在目标**边缘外**一两像素，直接拿它当寻路起点会判成"不通"。
 */
export function snapToMask(mask, w, h, x, y, maxR = 30) {
  const xi = Math.round(x), yi = Math.round(y);
  if (xi >= 0 && yi >= 0 && xi < w && yi < h && mask[yi * w + xi]) return yi * w + xi;
  for (let r = 1; r <= maxR; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const nx = xi + dx, ny = yi + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        if (mask[ny * w + nx]) return ny * w + nx;
      }
    }
  }
  return -1;
}

/**
 * 掩码内"离 seed 最远"的像素（测地距离，BFS 一圈圈扩）。
 * 用途：一条带子的两个端点是"互相最远"的，认出其中一个端点就能反推出另一个。
 */
export function geodesicFarthest(mask, w, h, seed) {
  if (seed < 0 || !mask[seed]) return null;
  const dist = new Int32Array(w * h).fill(-1);
  const q = new Int32Array(w * h);
  let head = 0, tail = 0;
  dist[seed] = 0;
  q[tail++] = seed;
  let best = seed, bestD = 0;
  while (head < tail) {
    const i = q[head++];
    const cy = (i / w) | 0, cx = i - cy * w;
    const dd = dist[i];
    if (dd > bestD) { bestD = dd; best = i; }
    for (let k = 0; k < 4; k++) {
      const nx = cx + (k === 0 ? 1 : k === 1 ? -1 : 0);
      const ny = cy + (k === 2 ? 1 : k === 3 ? -1 : 0);
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const j = ny * w + nx;
      if (mask[j] && dist[j] < 0) { dist[j] = dd + 1; q[tail++] = j; }
    }
  }
  const by = (best / w) | 0;
  return { x: best - by * w, y: by, dist: bestD };
}

/**
 * 极简可增长二叉堆（存 优先值 + 下标）。
 *
 * ⚠️ 必须**可增长**：图搜索里一个节点会被松弛多次，入堆次数上界是边数的量级（≈8N），不是 N。
 *    早先按 N 固定容量、满了就丢，结果堆里丢条目 -> prev 链被污染 -> 解出来的路径变成
 *    来回抖的锯齿（实测踩过）。这里满了就翻倍。
 */
function numHeap(cap, maxCap, mode = "max") {
  let c = Math.max(16, cap), n = 0;
  let k = new Float32Array(c), v = new Int32Array(c);
  const up = mode === "max" ? (a, b) => a > b : (a, b) => a < b;
  const swap = (a, b) => { const tk = k[a], tv = v[a]; k[a] = k[b]; v[a] = v[b]; k[b] = tk; v[b] = tv; };
  const grow = () => {
    const nc = Math.min(c * 2, maxCap);
    if (nc <= c) return false;
    const nk = new Float32Array(nc); nk.set(k); k = nk;
    const nv = new Int32Array(nc); nv.set(v); v = nv;
    c = nc;
    return true;
  };
  return {
    get size() { return n; },
    push(pk, pv) {
      if (n >= c && !grow()) return;
      let i = n++;
      k[i] = pk; v[i] = pv;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (!up(k[i], k[p])) break;
        swap(i, p); i = p;
      }
    },
    pop() {
      const top = v[0];
      n--;
      if (n > 0) {
        k[0] = k[n]; v[0] = v[n];
        let i = 0;
        for (;;) {
          const l = 2 * i + 1, r = l + 1;
          let m = i;
          if (l < n && up(k[l], k[m])) m = l;
          if (r < n && up(k[r], k[m])) m = r;
          if (m === i) break;
          swap(m, i); i = m;
        }
      }
      return top;
    },
  };
}

const D8W = [[1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
             [1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [-1, -1, Math.SQRT2]];

function tracePath(prev, s, e, w) {
  const path = [];
  for (let cur = e; cur >= 0; cur = prev[cur]) {
    const cy = (cur / w) | 0;
    path.push([cur - cy * w, cy]);
    if (cur === s || prev[cur] < 0 || prev[cur] === cur) break;
  }
  return path.reverse();
}

/**
 * 最大间隙路径（widest path）：在掩码里从 from 走到 to，让**沿途离边界的距离最小值**最大。
 *
 * 为什么不用普通最短路：普通最短路会贴着带子的内壁抄近道，拖鼠标时稍微抖一下就滑出界。
 * 最大化"最小间隙"得到的是中轴线，抗抖动。florr-auto-afk 用的就是这个思路（它叫 dijkstra）。
 *
 * ⚠️ 但"最大间隙"**不唯一**：只要某个窄口把瓶颈卡住了，别处怎么绕都不改变瓶颈值，
 *    于是堆随便挑一条就是"最优"，解出来的折线会在带子里来回抖。
 *    所以再补一遍：**在"间隙 ≥ 最优瓶颈"的子区里取几何最短路**（第二遍 Dijkstra，权重是边长）。
 *    这样既保住抗抖动的瓶颈，又拿到一条干净、不折返的线。
 *
 * @returns [[x,y], ...] 折线（未简化）；找不到通路返回 null。
 */
export function widestPath(mask, dist, w, h, from, to) {
  const s = snapToMask(mask, w, h, from[0], from[1]);
  const e = snapToMask(mask, w, h, to[0], to[1]);
  if (s < 0 || e < 0) return null;
  const N = w * h;
  const best = new Float32Array(N).fill(-1);
  const prev = new Int32Array(N).fill(-1);
  const done = new Uint8Array(N);
  const heap = numHeap(Math.min(N, 1 << 18), N * 8 + 64, "max");
  best[s] = dist[s];
  heap.push(dist[s], s);
  while (heap.size > 0) {
    const i = heap.pop();
    if (done[i]) continue;
    done[i] = 1;
    if (i === e) break;
    const cy = (i / w) | 0, cx = i - cy * w;
    const cur = best[i];
    for (const [dx, dy] of D8W) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const j = ny * w + nx;
      if (!mask[j] || done[j]) continue;
      const v = Math.min(cur, dist[j]);
      if (v > best[j]) { best[j] = v; prev[j] = i; heap.push(v, j); }
    }
  }
  if (e !== s && prev[e] < 0) return null;
  const bottleneck = best[e];

  // 第二遍：只允许走在"间隙 ≥ 瓶颈"的子区里，再挑一条**尽量靠中轴**的线。
  // 那个容差是 chamfer 距离变换的量化误差（3-4 近似，误差 <2%）。
  //
  // 权重用 边长 / 间隙，不是纯边长：纯边长会在宽的地方贴着内壁抄近道（拐角处最容易
  // 蹭到边），而 1/间隙 让代价随"离边界的远近"下降，于是自然被吸到中轴上。
  // 这一步同时解决两个问题：折线干净、拖动时离边留有余量。
  const tol = Math.max(0.5, bottleneck * 0.02);
  const allow = new Uint8Array(N);
  let allowedN = 0;
  for (let i = 0; i < N; i++) {
    if (mask[i] && dist[i] >= bottleneck - tol) { allow[i] = 1; allowedN++; }
  }
  if (allowedN < 3) return tracePath(prev, s, e, w);

  const g = new Float32Array(N).fill(Infinity);
  const prev2 = new Int32Array(N).fill(-1);
  const seen = new Uint8Array(N);
  const heap2 = numHeap(Math.min(N, 1 << 18), N * 8 + 64, "min");
  g[s] = 0;
  heap2.push(0, s);
  while (heap2.size > 0) {
    const i = heap2.pop();
    if (seen[i]) continue;
    seen[i] = 1;
    if (i === e) break;
    const cy = (i / w) | 0, cx = i - cy * w;
    const cur = g[i];
    for (const [dx, dy, wgt] of D8W) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const j = ny * w + nx;
      if (!allow[j] || seen[j]) continue;
      const ng = cur + wgt / (dist[j] + 1);
      if (ng < g[j]) { g[j] = ng; prev2[j] = i; heap2.push(ng, j); }
    }
  }
  if (e !== s && prev2[e] < 0) return tracePath(prev, s, e, w);   // 子区不连通 -> 退回第一遍
  return tracePath(prev2, s, e, w);
}

/** Douglas-Peucker 折线简化：把"几千个密点"压成"几十个拐点"，鼠标拖起来才顺。 */
export function rdp(points, eps = 2) {
  if (!points || points.length < 3) return points ? points.slice() : [];
  const keep = new Uint8Array(points.length);
  keep[0] = 1; keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  const d2 = (p, a, b) => {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const L2 = dx * dx + dy * dy;
    if (L2 === 0) return (p[0] - a[0]) ** 2 + (p[1] - a[1]) ** 2;
    let t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2;
    t = Math.max(0, Math.min(1, t));
    const px = a[0] + t * dx, py = a[1] + t * dy;
    return (p[0] - px) ** 2 + (p[1] - py) ** 2;
  };
  while (stack.length) {
    const [i, j] = stack.pop();
    let maxD = -1, maxI = -1;
    for (let k = i + 1; k < j; k++) {
      const dd = d2(points[k], points[i], points[j]);
      if (dd > maxD) { maxD = dd; maxI = k; }
    }
    if (maxD > eps * eps) { keep[maxI] = 1; stack.push([i, maxI], [maxI, j]); }
  }
  return points.filter((_, i) => keep[i]);
}

/** 把折线画到图上（调试用：看一眼解出来的路径对不对）。直接改 data。 */
export function drawPolyline(img, points, color = [255, 0, 0], radius = 2) {
  const { width, height, bpp, data } = img;
  const put = (x, y) => {
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const o = (ny * width + nx) * bpp;
        data[o] = color[0]; data[o + 1] = color[1]; data[o + 2] = color[2];
        if (bpp === 4) data[o + 3] = 255;
      }
    }
  };
  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[i + 1];
    if (!b) { put(Math.round(a[0]), Math.round(a[1])); continue; }
    const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1])));
    for (let s = 0; s <= steps; s++) {
      put(Math.round(a[0] + ((b[0] - a[0]) * s) / steps), Math.round(a[1] + ((b[1] - a[1]) * s) / steps));
    }
  }
  return img;
}
