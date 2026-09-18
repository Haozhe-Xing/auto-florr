// ego-ui-locate / locate.mjs —— 把"模型说的目标"变成"能精确点到/拖到的坐标"。
//
// 为什么要有这一层
// ----------------
// 找 canvas 游戏里的 UI 元素，之前两端都试过，各有各的病：
//   · 纯模型报坐标：画布没有 DOM，模型只能"看图估"，实测常差 30~60px，点空是常态。
//   · 纯像素 + 人工量坐标：准，但**换一个游戏就得重新量一遍**，注册表里塞满一次性数字。
//
// 这里把两件事拆开：**模型负责"是哪个东西"（语义），像素负责"它具体在哪"（定位）**。
// 于是新游戏不必预先量坐标，注册表里那些实测数字从"必须"降级成"提示"。
//
// 三步走（每一步都能跳过，也都能兜底）：
//   ① 缓存：上次验过的位置 → 先在它附近做一次像素校正（吸收小幅漂移）
//   ② 像素：在目标框附近开搜索窗，取窗口众数颜色当背景，把"明显不同于背景"的像素连成块
//   ③ 模型：像素拿不准时保留模型给的近似位置，并把 source 标成 model（低精度，调用方要知道）
//
// 设计上的两个硬要求：
//   · **不猜**：都拿不准就 ok:false，绝不返回瞎猜的坐标。调用方拿到 false 应当放弃这一步。
//   · **尺寸判据自适应**：不写死"按钮 40px / 格子 65px"（那又变回人工量了），
//     改成取候选块尺寸的众数当基准。

import { rgbAt, cropToBase64, crop, encodePng } from "../../ego-browser-core/scripts/pixels.mjs";

// ---------------------------------------------------------------- 基础工具

/** 颜色差：用最大通道差（比欧氏距离更抗单通道噪声，也更好定阈值）。 */
export function colorDist(a, b) {
  if (!a || !b) return Infinity;
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}

export function normBox(b) {
  const [x0, y0, x1, y1] = b.map((v) => Math.round(Number(v) || 0));
  return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
}

export function expandBox(b, pad, img) {
  let [x0, y0, x1, y1] = normBox(b);
  x0 -= pad; y0 -= pad; x1 += pad; y1 += pad;
  if (img) {
    x0 = Math.max(0, x0); y0 = Math.max(0, y0);
    x1 = Math.min(img.width, x1); y1 = Math.min(img.height, y1);
  }
  return [x0, y0, x1, y1];
}

export const boxCenter = (b) => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
export const boxW = (b) => b[2] - b[0];
export const boxH = (b) => b[3] - b[1];

// ---------------------------------------------------------------- 像素原语（可单测）

/**
 * 估背景色。
 *
 * 踩过的坑：一开始取"全窗口的众数颜色"，结果**方块本身当选了背景**。
 * 原因是背景带噪点（草地/面板都有细微纹理），量化后被打散到好几个桶，
 * 而方块是纯色、只占一个桶 —— 40% 的纯色赢过 20% 的"最集中的那个背景桶"。
 * 掩码于是变成"整张图减去方块"，连通块直接铺满整个窗口。
 *
 * 改成从**四个角的小补丁**里取众数：目标居中时四角几乎必定是背景，
 * 而且"是不是背景"这件事用**空间分布**判断比用"谁数量多"可靠得多。
 * 四角都凑不出统一颜色时（背景太花），才退回全窗口众数。
 */
export function estimateBackground(img, box, opts = {}) {
  const b = clampToImage(normBox(box), img);
  const W = b[2] - b[0], H = b[3] - b[1];
  if (W < 4 || H < 4) return { rgb: null, share: 0, how: "空窗口" };
  const seg = Math.max(3, Math.round(Math.min(W, H) * (opts.cornerSeg ?? 0.14)));
  const inset = Math.round(Math.min(W, H) * (opts.cornerInset ?? 0.12));
  const at = [
    [b[0] + inset, b[1] + inset],
    [b[2] - seg - inset, b[1] + inset],
    [b[0] + inset, b[3] - seg - inset],
    [b[2] - seg - inset, b[3] - seg - inset],
  ];
  const cnt = new Map();
  let tot = 0;
  const cornerModal = [];
  for (const [px, py] of at) {
    const local = new Map();
    for (let y = py; y < py + seg; y++) {
      for (let x = px; x < px + seg; x++) {
        const c = rgbAt(img, x, y);
        if (!c) continue;
        const k = `${c[0] >> 4},${c[1] >> 4},${c[2] >> 4}`;
        const e = cnt.get(k);
        if (e) { e.n++; e.r += c[0]; e.g += c[1]; e.b += c[2]; }
        else cnt.set(k, { n: 1, r: c[0], g: c[1], b: c[2] });
        const le = local.get(k);
        if (le) { le.n++; le.r += c[0]; le.g += c[1]; le.b += c[2]; }
        else local.set(k, { n: 1, r: c[0], g: c[1], b: c[2] });
        tot++;
      }
    }
    let lb = null;
    for (const e of local.values()) if (!lb || e.n > lb.n) lb = e;
    if (lb) cornerModal.push([Math.round(lb.r / lb.n), Math.round(lb.g / lb.n), Math.round(lb.b / lb.n)]);
  }
  // "四角一致"用**互相接近**判断，而不是"某一个量化桶占比过半"：
  // 背景有噪点时（草地/面板都有细微纹理），同一片背景会被量化成好几个桶，
  // 单桶占比永远到不了 50%，但四个角彼此是接近的 —— 那才是"这是背景"的证据。
  const cornerTol = opts.cornerTol ?? 40;
  const agree = cornerModal.length === 4
    && cornerModal.every((c) => cornerModal.every((d) => colorDist(c, d) <= cornerTol));
  if (agree) {
    const avg = [0, 1, 2].map((i) => Math.round(cornerModal.reduce((s, c) => s + c[i], 0) / cornerModal.length));
    return { rgb: avg, share: 1, how: "四角补丁" };
  }
  const m = modalColor(img, b, opts.step ?? 2);
  return { ...m, how: "全窗口众数(四角不一致)" };
}

/**
 * 窗口里出现最多的颜色 —— 只有当"背景是均匀的一整片"时它才等于背景色，
 * 有噪点时会被打散（见 estimateBackground 的注释）。所以它现在只当兜底。
 */
export function modalColor(img, box, step = 2) {
  const [x0, y0, x1, y1] = img ? clampToImage(normBox(box), img) : normBox(box);
  const cnt = new Map();
  let tot = 0;
  for (let y = y0; y < y1; y += step) {
    for (let x = x0; x < x1; x += step) {
      const c = rgbAt(img, x, y);
      if (!c) continue;
      const k = `${c[0] >> 4},${c[1] >> 4},${c[2] >> 4}`;   // 量化到 16 级，把噪点归并
      const e = cnt.get(k);
      if (e) { e.n++; e.r += c[0]; e.g += c[1]; e.b += c[2]; }
      else cnt.set(k, { n: 1, r: c[0], g: c[1], b: c[2] });
      tot++;
    }
  }
  if (!tot) return { rgb: null, share: 0 };
  let best = null;
  for (const e of cnt.values()) if (!best || e.n > best.n) best = e;
  return {
    rgb: [Math.round(best.r / best.n), Math.round(best.g / best.n), Math.round(best.b / best.n)],
    share: best.n / tot,
  };
}

function clampToImage(b, img) {
  return [
    Math.max(0, b[0]), Math.max(0, b[1]),
    Math.min(img.width, b[2]), Math.min(img.height, b[3]),
  ];
}

/**
 * 把"画到画面外的框"**整体平移回画面内**，而不是把超出部分裁掉。
 *
 * 踩过的坑（loadout 背包格子识别，真机）：模型给出的 region 是 [396,814,584,998]，
 * 而画面只有 1910×842 —— 下边超出 156px。原实现只做 clamp，于是这个 188×184 的框
 * 被裁成 **188×28 的一条缝**；缝里当然只找到 2 个元素，而代码看到 found>0 就认为
 * "识别成功"，于是背包只认出 2 张卡、配装实际是在瞎配（且完全不报错）。
 *
 * 判断：框画到外面，绝大多数情况是"位置估偏了一点"，而不是"目标真的只有一条缝"。
 * 所以保它给的大小、把框挪回来 —— 区域本来就允许偏大（是"包住"语义），
 * 挪动只会让覆盖范围更宽松，不会漏掉目标。
 *
 * 只有真的越界时才动，界内的框原样返回（不影响既有行为）。
 */
export function shiftBoxInside(b, img) {
  let [x0, y0, x1, y1] = normBox(b);
  if (x0 >= 0 && y0 >= 0 && x1 <= img.width && y1 <= img.height) return [x0, y0, x1, y1];
  const w = x1 - x0, h = y1 - y0;
  if (x1 > img.width) { x0 -= x1 - img.width; x1 = img.width; }
  if (y1 > img.height) { y0 -= y1 - img.height; y1 = img.height; }
  if (x0 < 0) { x0 = 0; x1 = Math.min(img.width, w); }
  if (y0 < 0) { y0 = 0; y1 = Math.min(img.height, h); }
  return clampToImage([x0, y0, x1, y1], img);
}

/**
 * 把窗口里"明显不同于背景"的像素做成掩码。返回 {mask, W, H, x0, y0, bg, share}。
 * 阈值 tol 是**最大通道差**：默认 45 是实测出来的折中 ——
 * 设太小会把草地纹理也算成元素，设太大则半透明的按钮（和背景混过色）就漏掉了。
 */
export function foregroundMask(img, box, opts = {}) {
  const tol = opts.tol ?? 45;
  const [x0, y0, x1, y1] = clampToImage(normBox(box), img);
  const W = x1 - x0, H = y1 - y0;
  if (W <= 0 || H <= 0) return { mask: new Uint8Array(0), W: 0, H: 0, x0, y0, bg: null, share: 0 };
  const est = opts.bg ? { rgb: opts.bg, share: 1, how: "调用方指定" } : estimateBackground(img, [x0, y0, x1, y1], opts);
  const bg = est.rgb;
  const mask = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const c = rgbAt(img, x0 + x, y0 + y);
      if (c && colorDist(c, bg) > tol) mask[y * W + x] = 1;
    }
  }
  return { mask, W, H, x0, y0, bg, share: est.share, bgHow: est.how };
}

/** 掩码里的 4 邻域连通块。 */
export function blobsIn(mask, W, H, x0 = 0, y0 = 0, minArea = 12) {
  const seen = new Uint8Array(W * H);
  const out = [];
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
      if (n >= minArea) {
        out.push({
          n,
          cx: Math.round(x0 + sx / n),
          cy: Math.round(y0 + sy / n),
          x0: x0 + mnx, y0: y0 + mny, x1: x0 + mxx, y1: y0 + mxy,
          w: mxx - mnx + 1, h: mxy - mny + 1,
        });
      }
    }
  }
  return out;
}

/**
 * 一个宽条其实是并排的好几格时，按"列占用率"把它切开。
 *
 * 为什么要这一步：格子之间只隔几个像素，抗锯齿会把它们连成一个连通块，
 * 于是"5 个槽位"变成"1 个大长条"。列投影上的凹陷（前景像素很少的那几列）就是分界。
 * 判据用**相对**的：低于"本块列占用中位数"的 30% 算凹陷，不写死像素数。
 */
export function splitWideBlob(img, blob, opts = {}) {
  const bg = opts.bg;
  const tol = opts.tol ?? 45;
  const W = blob.w, H = blob.h;
  if (W <= 0 || H <= 0) return [blob];
  const need = opts.maxAspect ?? 1.8;
  if (W / H <= need) return [blob];           // 本来就像一格，不用切

  const col = new Int32Array(W);
  for (let x = 0; x < W; x++) {
    let n = 0;
    for (let y = 0; y < H; y++) {
      const c = rgbAt(img, blob.x0 + x, blob.y0 + y);
      if (c && colorDist(c, bg) > tol) n++;
    }
    col[x] = n;
  }
  const sorted = [...col].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] || 1;
  const valley = Math.max(1, Math.round(median * 0.3));

  const runs = [];
  let s = -1;
  for (let x = 0; x < W; x++) {
    const on = col[x] > valley;
    if (on && s < 0) s = x;
    if (!on && s >= 0) { runs.push([s, x - 1]); s = -1; }
  }
  if (s >= 0) runs.push([s, W - 1]);
  const keep = runs.filter(([a, b]) => b - a + 1 >= Math.max(6, W / (opts.maxParts ?? 12)));
  if (keep.length < 2) return [blob];
  return keep.map(([a, b]) => {
    let mny = H, mxy = -1, n = 0, sy = 0;
    for (let y = 0; y < H; y++) {
      for (let x = a; x <= b; x++) {
        const c = rgbAt(img, blob.x0 + x, blob.y0 + y);
        if (c && colorDist(c, bg) > tol) {
          n++; sy += y;
          if (y < mny) mny = y;
          if (y > mxy) mxy = y;
        }
      }
    }
    return {
      n,
      cx: blob.x0 + Math.round((a + b) / 2),
      cy: blob.y0 + (n ? Math.round(sy / n) : 0),
      x0: blob.x0 + a, y0: blob.y0 + mny, x1: blob.x0 + b, y1: blob.y0 + mxy,
      w: b - a + 1, h: mxy - mny + 1,
    };
  });
}

/** 按"尺寸众数"筛出像同类元素的那几块 —— 不写死像素尺寸，换游戏/换分辨率也能用。 */
export function pickBySize(blobs, opts = {}) {
  const lo = opts.lo ?? 0.55, hi = opts.hi ?? 1.8;
  const list = blobs.filter((b) => b.n > 0 && b.w > 0 && b.h > 0);
  if (!list.length) return [];
  const areas = [...list.map((b) => b.w * b.h)].sort((a, b) => a - b);
  const med = areas[Math.floor(areas.length / 2)] || 1;
  return list
    .filter((b) => {
      const a = b.w * b.h;
      if (a < med * lo * 0.5 || a > med * hi * 1.5) return false;
      const r = b.w / b.h;
      return r >= (opts.minAspect ?? 0.35) && r <= (opts.maxAspect ?? 2.8);
    })
    .sort((a, b) => b.n - a.n);
}

/**
 * 在 box 附近找出"真实元素"的位置。这是整层里最核心的一步，纯函数、可单测。
 *
 * 三个关键取舍：
 *  ① **不是简单取"最大的一块"**：搜索窗里可能圈进来邻居元素，
 *     所以先剔除明显太小的，再按"尺寸接近预期 + 靠近窗口中心"打分 ——
 *     模型给的框虽然不准，但"目标在这附近"这个信息是可信的。
 *  ② **多假设**：背景色 × 阈值各试一遍，取分最高的（低对比场景必须这样，
 *     写死一组参数会在另一张图上翻车，实机验证过）。
 *  ③ **拿不准就不认**：一块就占了整个窗口、或者压根没找到区别于背景的块 → ok:false。
 *     调用方拿到 false 应该放弃这一步，而不是"随便点一下"。
 */
export function snapToElement(img, box, opts = {}) {
  const b = normBox(box);
  const regionSide = Math.max(boxW(b), boxH(b));
  // ⚠️ 元素尺寸要听**调用方**的，不能被"传进来的框有多大"撑大 ——
  // 实机踩过：二分给的区域是 282px，expect 就被撑成 282，pad 跟着变成 169px，
  // 于是搜索窗一路漂到旁边的教程弹窗上，把那一整块（8 万像素）当成"目标"锁定了。
  // 现在：给了 expectSize 就按它算 pad 和面积惩罚；没给才退回用框的尺寸。
  const expect = Math.max(opts.expectSize ?? 0, opts.minExpect ?? 48);
  const padBasis = opts.expectSize ? expect : Math.max(expect, regionSide);
  const pad = opts.searchPad ?? Math.round(padBasis * 0.6);
  const search = expandBox(b, pad, img);
  if (boxW(search) < 6 || boxH(search) < 6) return { ok: false, why: "搜索窗太小" };

  const hyps = opts.bg
    ? [{ rgb: opts.bg, tol: opts.tol ?? 45, how: "调用方指定" }]
    : bgHypotheses(img, search, opts);
  const [cx, cy] = boxCenter(search);
  const diag = Math.hypot(boxW(search), boxH(search)) || 1;
  let best = null;
  let reasons = [];

  for (const h of hyps) {
    const { mask, W, H, x0, y0 } = foregroundMask(img, search, { ...opts, bg: h.rgb, tol: h.tol });
    if (!W || !H) continue;
    const minArea = opts.minArea ?? Math.max(24, Math.round(W * H * 0.012));
    const blobs = blobsIn(mask, W, H, x0, y0, minArea)
      .flatMap((bl) => (opts.splitWide !== false ? splitWideBlob(img, bl, { bg: h.rgb, tol: h.tol }) : [bl]))
      .filter((bl) => bl.n >= minArea);
    if (!blobs.length) { reasons.push(`${h.how}/tol${h.tol}: 没找到区别于背景的块`); continue; }
    const maxN = Math.max(...blobs.map((bl) => bl.n));
    if (maxN > W * H * (opts.maxFill ?? 0.85)) { reasons.push(`${h.how}/tol${h.tol}: 有块几乎填满窗口`); continue; }

    // ⚠️ 别用 `n >= maxN*0.35` 这种**相对**阈值来筛候选 ——
    //    窗口里只要有个大块（比如旁边的教程面板），真正的小目标就会被它连带扔掉。
    //    实机踩过：面板 414×87（28028px）把真按钮（132×65，2022px）挤掉了，
    //    结果像素报"找不到"，整条链路只能取区域中心（偏 60px）。
    //    改成按"尺寸是否离谱"筛：**明显比目标大一大截的**才是面板/背景，扔掉。
    const maxSide = expect * (opts.maxSideMul ?? 3.2);
    for (const bl of blobs) {
      if (Math.max(bl.w, bl.h) > maxSide) continue;
      const areaPen = Math.abs(bl.w * bl.h - expect * expect) / (expect * expect);
      const d = Math.hypot(bl.cx - cx, bl.cy - cy) / diag;
      const ar = Math.max(bl.w, bl.h) / Math.max(1, Math.min(bl.w, bl.h));
      const score = -areaPen * 2 - d * 2.5 - (ar - 1) * 0.6;
      if (!best || score > best.score) {
        best = { score, bl, hyp: h, search, candidates: blobs.length };
      }
    }
  }

  if (!best) {
    return { ok: false, why: reasons[0] || "窗口里没找到明显区别于背景的块", search, candidates: 0, tried: hyps.length };
  }
  // ④ **拿不准就不认**：窗口里只有"形状明显不像目标"的块时（面积差太远 / 长宽比离谱 /
  //    离中心太远），宁可判失败让上层换条路，也别把旁边的面板、文字条当成目标锁下去。
  const floor = opts.minScore ?? -2.0;
  if (best.score < floor) {
    return {
      ok: false, search, candidates: best.candidates,
      why: `窗口里最好的候选也不像目标（分 ${best.score.toFixed(2)} < ${floor}）`,
      best: { at: [Math.round(best.bl.cx), Math.round(best.bl.cy)], n: best.bl.n, score: Number(best.score.toFixed(2)) },
    };
  }
  return {
    ok: true,
    cx: best.bl.cx,
    cy: best.bl.cy,
    box: [best.bl.x0, best.bl.y0, best.bl.x1, best.bl.y1],
    n: best.bl.n,
    bg: best.hyp.rgb,
    tol: best.hyp.tol,
    bgHow: best.hyp.how,
    search,
    candidates: best.candidates,
    score: Number(best.score.toFixed(3)),
    how: "pixel",
  };
}

/**
 * 背景**假设集**：一个场景里，"像背景的颜色"可能有几个候选，而且阈值也该跟着变。
 *
 * 为什么要多个假设：实机截图里这两个例子刚好互补 ——
 *   · 背包面板是蓝色、嵌在草地绿里 → 四角取样会取到草，**全窗口众数**（蓝面板）才对；
 *   · 卡组条是浅绿格子嵌在草地里（低对比）→ 阈值 45 抓不出格子，**放大到 90** 才行。
 * 写死任何一个都会在另一张图上翻车，所以干脆全试一遍，再用"找出来的东西像不像"来打分。
 */
export function bgHypotheses(img, region, opts = {}) {
  const tol0 = opts.tol ?? 45;
  const out = [];
  const push = (rgb, tol, how) => {
    if (!rgb) return;
    if (out.some((o) => o.tol === tol && colorDist(o.rgb, rgb) < 25)) return;
    out.push({ rgb, tol, how });
  };
  const inset = (f) => {
    const w = region[2] - region[0], h = region[3] - region[1];
    return [Math.round(region[0] + w * f), Math.round(region[1] + h * f),
      Math.round(region[2] - w * f), Math.round(region[3] - h * f)];
  };
  const est = estimateBackground(img, region, opts);
  const modal = modalColor(img, region, opts.step ?? 2);
  const inner = modalColor(img, inset(opts.insetF ?? 0.14), opts.step ?? 2);
  for (const tol of [tol0, Math.round(tol0 * 2)]) {
    push(est.rgb, tol, "四角");
    push(modal.rgb, tol, "全窗口众数");
    push(inner.rgb, tol, "内缩众数");
  }
  return out;
}

/**
 * 给"这片区域里找到的这一堆东西"打分 —— 分数高的假设才可信。
 *
 * 判据全是**相对**的（数量对不对 / 大小齐不齐 / 间距匀不匀 / 是不是方方正正），
 * 所以换游戏、换分辨率都不用改参数。这也是取代"人工量坐标"的关键一步：
 * 不靠"我知道它长什么样"，靠"它看起来像一排规整的同类元素"。
 */
export function scoreGridItems(items, count, region, opts = {}) {
  if (!items.length) return -Infinity;
  const w = opts.w ?? { n: 3, size: 6, aspect: 3, spacing: 4, own: 5 };
  let s = -Math.abs(items.length - count) * w.n;
  const areas = items.map((i) => i.w * i.h);
  const mean = areas.reduce((a, b) => a + b, 0) / areas.length;
  if (!mean) return -Infinity;
  const sd = Math.sqrt(areas.reduce((a, b) => a + (b - mean) ** 2, 0) / areas.length);
  s -= (sd / mean) * w.size;                                  // 大小不一致 → 逐项扣
  const regionArea = Math.max(1, (region[2] - region[0]) * (region[3] - region[1]));
  const own = mean / regionArea;
  if (own < 0.002 || own > 0.35) s -= w.own;                  // 单项占区域的比例是否合理
  const ar = items.map((i) => Math.max(i.w, i.h) / Math.max(1, Math.min(i.w, i.h)));
  s -= (ar.reduce((a, b) => a + b, 0) / ar.length - 1) * w.aspect;   // 越接近方形越好
  // 同一行内的间距是否均匀（"等距排列"是这个场景最强的结构证据）
  const rows = groupRows(items);
  const main = rows.slice().sort((a, b) => b.items.length - a.items.length)[0];
  if (main && main.items.length >= 3) {
    const xs = main.items.map((i) => i.cx);
    const gaps = xs.slice(1).map((x, i) => x - xs[i]);
    const gm = gaps.reduce((a, b) => a + b, 0) / gaps.length;
    if (gm > 0) {
      const gsd = Math.sqrt(gaps.reduce((a, b) => a + (b - gm) ** 2, 0) / gaps.length);
      s -= (gsd / gm) * w.spacing;
    }
  }
  return s;
}

export function groupRows(items, opts = {}) {
  const hs = [...items.map((i) => i.h)].sort((a, b) => a - b);
  const mh = hs[Math.floor(hs.length / 2)] || 1;
  const rows = [];
  for (const it of [...items].sort((a, b) => a.cy - b.cy)) {
    const r = rows.find((row) => Math.abs(row.cy - it.cy) < mh * 0.5);
    if (r) { r.items.push(it); r.cy = (r.cy + it.cy) / 2; }
    else rows.push({ cy: it.cy, items: [it] });
  }
  for (const r of rows) r.items.sort((a, b) => a.cx - b.cx);
  return rows.sort((a, b) => a.cy - b.cy);
}

/**
 * 去掉重叠的重复检测。
 *
 * 实测：同一个格子会被抓成两块 —— 一块方方正正（对）+ 一块竖着连到上一行的长条（错），
 * 于是"7 个花瓣格"被数成 9 个，评分跟着被带偏到另一组参数上。
 * 判据用**填充密度**（面积里有像素的比例）：真格子是实心的，粘连出来的长条是稀疏的。
 * 保留密度高的那个，凡是中心落在已保留项"尺寸 0.6 倍"范围内的都算重复。
 */
export function dedupeItems(items) {
  const src = [...items].sort((a, b) => {
    const da = a.n / Math.max(1, a.w * a.h);
    const db = b.n / Math.max(1, b.w * b.h);
    return db - da || b.n - a.n;
  });
  const keep = [];
  for (const it of src) {
    const r = Math.max(it.w, it.h);
    if (keep.some((k) => Math.abs(k.cx - it.cx) < r * 0.6 && Math.abs(k.cy - it.cy) < r * 0.6)) continue;
    keep.push(it);
  }
  return keep;
}

/** 用一个具体假设把候选块找出来（掩码 → 连通块 → 切宽条 → 按尺寸众数筛 → 去重）。 */
export function detectGridItems(img, region, hyp, opts = {}) {
  const { mask, W, H, x0, y0 } = foregroundMask(img, region, { ...opts, bg: hyp.rgb, tol: hyp.tol });
  if (!W || !H) return [];
  const raw = blobsIn(mask, W, H, x0, y0, opts.minArea ?? Math.max(12, Math.round(W * H * 0.002)));
  const split = raw.flatMap((bl) => splitWideBlob(img, bl, { bg: hyp.rgb, tol: hyp.tol }));
  return opts.dedupe === false ? pickBySize(split, opts) : dedupeItems(pickBySize(split, opts));
}

/**
 * 在一片区域里找出 N 个同类元素（卡组槽位、背包格子）。
 *
 * 做法是**多假设 + 自评分**：拿几个"背景色 × 阈值"的组合各跑一遍，
 * 用"数量/大小/间距/形状"给结果打分，取分最高的那个。
 * 分数太低（凑不齐一半）就 ok:false —— 不猜。
 *
 * 返回按**阅读顺序**（先上下再左右）排序 —— 顺序稳定，"第 3 个槽位"才有意义。
 */
export function gridFromRegion(img, region, count, opts = {}) {
  const hyps = opts.bg ? [{ rgb: opts.bg, tol: opts.tol ?? 45, how: "调用方指定" }] : bgHypotheses(img, region, opts);
  let best = null;
  for (const h of hyps) {
    const items = detectGridItems(img, region, h, opts);
    if (!items.length) continue;
    const score = scoreGridItems(items, count, region, opts);
    if (!best || score > best.score) best = { score, items, hyp: h };
  }
  // ⚠️ 这里必须带 `found: 0`：外层的失败原因会直接拼 `${g.found}`，
  //    少了它日志就变成"只找到 undefined"（实测踩过，看不出到底是 0 个还是没跑）。
  if (!best) return { ok: false, why: "区域里没找到像元素格子的小块", items: [], found: 0, wanted: count, rows: 0, tried: hyps.length };

  const rows = groupRows(best.items);
  const ordered = rows.flatMap((r) => r.items);
  const need = Math.max(1, Math.ceil(count * 0.5));
  const ok = ordered.length >= need;
  return {
    ok,
    why: ok ? null : `凑不齐（要 ${count} 个，只找到 ${ordered.length} 个）`,
    items: ordered.slice(0, count),
    found: ordered.length,
    wanted: count,
    rows: rows.length,
    bg: best.hyp.rgb,
    tol: best.hyp.tol,
    bgHow: best.hyp.how,
    score: Number(best.score.toFixed(2)),
    tried: hyps.length,
  };
}

/**
 * 在一片区域里找出**所有**像同类元素的小块 —— 数量事先不知道（天赋节点、可点图标）。
 *
 * 和 gridFromRegion 的区别只有一个：没有"应该有 N 个"这个先验。
 * 所以打分时把"数量对不对"这一项权重归零（`w.n = 0`），只靠
 * **大小齐不齐 / 间距匀不匀 / 形状方不方**来挑最像的那组假设。
 *
 * 实机验证过这样才成立：天赋树里节点数量每级都在变，写死 count 反而会把
 * "找到了 6 个但你说要 8 个" 判成失败；去掉数量项之后，同一组假设的排名不变。
 */
export function detectItems(img, region, opts = {}) {
  const hyps = opts.bg ? [{ rgb: opts.bg, tol: opts.tol ?? 45, how: "调用方指定" }] : bgHypotheses(img, region, opts);
  let best = null;
  for (const h of hyps) {
    const items = detectGridItems(img, region, h, opts);
    if (!items.length) continue;
    // 数量项权重归零：数量不定，只有"像不像一排规整的同类元素"是可判的
    const score = scoreGridItems(items, items.length, region, { ...opts, w: { ...(opts.w || {}), n: 0 } });
    if (!best || score > best.score) best = { score, items, hyp: h };
  }
  if (!best) return { ok: false, why: "区域里没找到像同类元素的小块", items: [], found: 0, rows: 0, tried: hyps.length };

  const rows = groupRows(best.items);
  const ordered = rows.flatMap((r) => r.items);
  return {
    ok: ordered.length > 0,
    items: ordered,
    found: ordered.length,
    rows: rows.length,
    bg: best.hyp.rgb,
    tol: best.hyp.tol,
    bgHow: best.hyp.how,
    score: Number(best.score.toFixed(2)),
    tried: hyps.length,
  };
}

// ---------------------------------------------------------------- 模型提议

export function buildAsk(ask, img, extra = "") {
  return `这是一张 ${img.width}×${img.height} 像素的游戏截图，坐标原点在左上角 (0,0)，x 向右、y 向下。\n`
    + `请找到：${ask}\n${extra}`
    + '只输出 JSON，不要解释：{"found": true, "box": [x0, y0, x1, y1], "see": "<一句话说明你看到了什么、在哪>"}\n'
    + 'box 用像素坐标，把目标框住就行 —— 不必非常精确。找不到、看不到、或不确定就输出 {"found": false}。';
}

export function buildRegionAsk(ask, count, img) {
  return `这是一张 ${img.width}×${img.height} 像素的游戏截图，坐标原点在左上角 (0,0)，x 向右、y 向下。\n`
    + `请找到：${ask}（一共 ${count} 个，可能排成一行或多行）\n`
    + '只输出 JSON，不要解释：{"found": true, "region": [x0, y0, x1, y1], "see": "<一句话说明你看到了什么>"}\n'
    + 'region 是能**把所有这一类元素都包住**的范围（略微偏大没关系）。看不到就输出 {"found": false}。';
}

/**
 * 把一块裁剪图**画上分界线**，让模型能看见"中线在哪"。
 *
 * 为什么非要画线（实机测出来的）：目标正好压在画面中线附近时（florr.io 主菜单的
 * 「开始」按钮在 x=0.53、y=0.51，几乎正中），模型会凭感觉把"右半"说成"左半" ——
 * 一旦第一轮就选错，后面全错。
 * 给它画一条**看得见的洋红色线**之后，"在中线左边还是右边"就变成可以直接比对的问题，
 * 而不是靠它自己脑补中线位置。
 *
 * @param opts.axis "x"=只画竖线（问左右）| "y"=只画横线（问上下）| "both"
 */
export function withCross(img, box, opts = {}) {
  const c = crop(img, normBox(box), 1);
  const { width: W, height: H } = c;
  const rgb = opts.color || [255, 0, 255];
  const axis = opts.axis || "both";
  const half = Math.max(1, Math.round(Math.min(W, H) * (opts.lineFrac ?? 0.008) / 2));
  const mx = Math.round(W / 2), my = Math.round(H / 2);
  const put = (x, y) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const o = (y * W + x) * 3;
    c.data[o] = rgb[0]; c.data[o + 1] = rgb[1]; c.data[o + 2] = rgb[2];
  };
  for (let d = -half; d <= half; d++) {
    // axis="x"（问左右）→ 只需要一条**竖线**把画面切成左右两半
    // axis="y"（问上下）→ 只需要一条**横线**把画面切成上下两半
    if (axis !== "x") for (let x = 0; x < W; x++) put(x, my + d);   // 横线：问上下时画
    if (axis !== "y") for (let y = 0; y < H; y++) put(mx + d, y);   // 竖线：问左右时画
  }
  return c;
}

/** 二元判断：目标在中线的哪一侧。返回 "left"/"right"/"top"/"bottom" 或 null。 */
async function askSided(vlm, provider, img, region, ask, axis) {
  const b64 = encodePng(withCross(img, region, { axis })).toString("base64");
  const isX = axis === "x";
  const prompt = `这是一张游戏截图的**一块局部**。我在这一块的**正中间画了一条洋红色的`
    + (isX ? "竖线，把画面分成左右两半" : "横线，把画面分成上下两半") + '。\n'
    + `目标：${ask}\n`
    + (isX
      ? '请判断**目标的中心**在这条竖线的左边还是右边。\n只输出 JSON，不要解释：{"side":"left"|"right"}'
      : '请判断**目标的中心**在这条横线的上边还是下边。\n只输出 JSON，不要解释：{"side":"top"|"bottom"}')
    + '\n（拿不准也要选一个最接近的；只有整块里根本找不到这个目标才输出 {"side":null}）';
  try {
    const text = await vlm.call(provider, b64, prompt);
    const j = vlm.extractJson(text);
    const o = typeof j === "string" ? JSON.parse(j) : j;
    const s = String(o?.side || "").toLowerCase();
    const ok = isX ? (s === "left" || s === "right") : (s === "top" || s === "bottom");
    return { side: ok ? s : null, raw: String(text || "").slice(0, 100) };
  } catch (err) {
    return { side: null, err: `提问失败：${String(err.message || err)}` };
  }
}

/**
 * 逐级二分：把"目标在哪半边"这种**相对判断**交给模型。
 *
 * 为什么需要它（实机测出来的教训）：
 *   让模型直接报**绝对像素坐标**，它经常错得离谱 —— 实测 florr.io 主菜单的
 *   「开始」按钮，模型嘴上说得完全正确（"正中央那个绿色按钮，在『游客』右边，带播放箭头"），
 *   但给的框偏了 **494px**，落在左半边的空草地上。像素在那个位置当然找不到东西，
 *   于是整条链路退回到"用模型坐标点一下"，点空。
 *
 * 问了三种问法，只有这一种稳（都是实机跑的）：
 *   ✗ "目标在 4 个格子里的第几个"（1=左上,2=右上,3=左下,4=右下）—— 在整屏上连续 3 次把
 *     "右半"说成"左半"。**问题出在编号映射**，不是它看不见。
 *   ✓ "在中线的左边还是右边" + "在中线的上边还是下边"（画上洋红色分界线）——
 *     整屏、中带上都判对。二元比较比"先记编号再选"可靠得多。
 *
 * 所以每轮问两个**二元问题**（左右、上下），区域缩到 1/4；
 * 缩到"元素尺寸的 2.5 倍"以内就停（自适应：元素小就多缩几轮，元素大就少缩几轮），
 * 剩下的交给像素在那个小窗口里精确锁定。
 *
 * ⚠️ 实测还发现一个**必须绕开**的坑：目标只要贴近中线（实测在 20~40px 以内），
 * 模型左右必判错。所以切分时**不切在中线，而是留一段重叠余量**（marginFrac）——
 * 即便它把这一侧说成那一侧，目标仍留在保留区内。多花一轮换正确，划算。
 *
 * 安全兜底：只要某轮说"看不到"，说明上一轮判错了 —— 立刻退回到**最后一次被确认包含目标的
 * 区域**（大一档，但一定还包着目标），而不是继续瞎缩，也不是把整件事判失败。
 * 另外把走过的区域链（chain，由大到小）一并返回，调用方可以**从小往大**用像素逐级复核，
 * 进一步兜住"贴线判错"的情况。
 *
 * @param opts.maxRounds  最多几轮（默认 4）
 * @param opts.expectSize 元素大致尺寸，用来决定"缩到多小就够"
 * @param opts.marginFrac 切分重叠比例（默认 0.12）：留多宽的中线缓冲区，防止贴线判错
 * @param opts.start      起始区域（默认整屏；**不用**模型给的框 —— 它可能就是错的）
 */
export async function refineByZoom(vlm, provider, img, ask, opts = {}) {
  if (!vlm?.call || !provider) return { ok: false, why: "没有可用的 VLM", log: [] };
  const maxRounds = opts.maxRounds ?? opts.rounds ?? 4;
  const need = Math.max(opts.expectSize ?? 64, 24);
  const stopAt = Math.round(need * 2.5);
  const marginFrac = opts.marginFrac ?? 0.12;
  let region = normBox(opts.start || [0, 0, img.width, img.height]);
  let verified = region;   // 最后一次被确认"里面有目标"的区域
  const chain = [region];  // 由大到小走过的所有区域（供"像素逐级复核"用）
  const log = [];

  for (let r = 0; r < maxRounds; r++) {
    const w = boxW(region), h = boxH(region);
    if (w < 16 || h < 16) break;
    if (r > 0 && w <= stopAt && h <= stopAt) break;   // 已经够小了

    const sx = await askSided(vlm, provider, img, region, ask, "x");
    if (!sx.side) {
      if (r === 0) return { ok: false, why: `整屏里判不出左右（${sx.err || "模型说看不到"}）`, region, chain, log };
      return { ok: true, box: verified, chain, rounds: log.length, log, note: `第 ${r + 1} 轮判不出方位 → 可能上一轮判错了，回退到上一层区域` };
    }
    const sy = await askSided(vlm, provider, img, region, ask, "y");
    if (!sy.side) {
      if (r === 0) return { ok: false, why: `整屏里判不出上下（${sy.err || "模型说看不到"}）`, region, chain, log };
      return { ok: true, box: verified, chain, rounds: log.length, log, note: `第 ${r + 1} 轮判不出方位 → 可能上一轮判错了，回退到上一层区域` };
    }

    const mx = region[0] + w / 2, my = region[1] + h / 2;
    const gx = w * marginFrac, gy = h * marginFrac;   // 中线缓冲区：目标贴线也不会被切掉
    verified = region;
    region = normBox([
      sx.side === "left" ? region[0] : mx - gx,
      sy.side === "top" ? region[1] : my - gy,
      sx.side === "left" ? mx + gx : region[2],
      sy.side === "top" ? my + gy : region[3],
    ]);
    chain.push(region);
    log.push(`第${r + 1}轮 → ${sx.side}/${sy.side}，区域缩到 ${region.map(Math.round).join(",")}`);
  }
  return { ok: true, box: region, chain, rounds: log.length, log };
}

/** 问模型要一个大概框。模型答不出来/答案不合法都返回 {found:false} —— 不编。 */
export async function proposeTarget(vlm, provider, b64, ask, img, opts = {}) {
  if (!vlm?.call || !provider) return { found: false, why: "没有可用的 VLM" };
  try {
    const text = await vlm.call(provider, b64, opts.regionAsk ? buildRegionAsk(ask, opts.count, img) : buildAsk(ask, img, opts.extra));
    const raw = vlm.extractJson(text);
    const o = typeof raw === "string" ? JSON.parse(raw) : raw;
    const pick = o?.region || o?.box;
    const found = o?.found !== false && Array.isArray(pick) && pick.length === 4
      && pick.every((v) => Number.isFinite(Number(v)));
    if (!found) return { found: false, see: o?.see || null, why: "模型说找不到" };
    return { found: true, box: normBox(pick), see: o?.see || null, raw: text };
  } catch (err) {
    return { found: false, why: `模型调用失败：${String(err.message || err)}` };
  }
}

// ---------------------------------------------------------------- 学习缓存

/**
 * 缓存：这个游戏上"上次验过的位置"。
 * 存的是**相对坐标**（0..1），换分辨率不失效；同时也存像素框，用于下次做漂移校正。
 */
export function loadCache(obj) {
  if (!obj || typeof obj !== "object") return { version: 1, items: {} };
  if (!obj.items) return { version: 1, items: {} };
  return obj;
}

export function cacheGet(cache, key) {
  return cache?.items?.[key] || null;
}

/** 记一次成功：命中数 +1，并刷新位置。 */
export function recordHit(cache, key, res, extra = {}) {
  if (!cache || !key || !res?.ok) return cache;
  const prev = cache.items[key];
  cache.items[key] = {
    fx: +(res.at[0]).toFixed(4),
    fy: +(res.at[1]).toFixed(4),
    box: res.box ? res.box.map((v) => Math.round(v)) : null,
    src: res.source,
    hits: (prev?.hits || 0) + 1,
    misses: 0,
    at: new Date().toISOString(),
    ...extra,
  };
  // 又找到了 → 撤掉墓碑，否则下次合并会把它删掉（"刚学会又忘了"）
  if (cache.deleted?.length) cache.deleted = cache.deleted.filter((k) => k !== key);
  return cache;
}

/** 记一次"动作没生效"：连续失败两次就把这条缓存丢掉（布局可能变了）。 */
export function recordMiss(cache, key) {
  const e = cache?.items?.[key];
  if (!e) return cache;
  e.misses = (e.misses || 0) + 1;
  if (e.misses >= 2) {
    delete cache.items[key];
    // 记一笔"墓碑"：光删内存是不够的 —— 落盘时要和磁盘上的旧内容合并，
    // 不标记的话下次合并又会被磁盘上那条复活（"删了又回来"）。
    cache.deleted = [...new Set([...(cache.deleted || []), key])];
  }
  return cache;
}

export function invalidate(cache, key) {
  if (cache?.items?.[key]) delete cache.items[key];
  return cache;
}

/**
 * 把内存缓存写回磁盘，**和磁盘上已有的内容合并**。
 *
 * 为什么必须合并：缓存文件是全局共享的（一个游戏一个键），而调用方可能是
 * 临时新建的一个空 context（比如 `ui.sh loadout` 那种一次性进程）。
 * 直接覆盖会把上一轮学到的位置全冲掉 —— 表现成"每次都要重新找一遍，学了跟没学一样"。
 *
 * 合并规则（简单但够用）：
 *   · 内存里有、磁盘上没有 → 用内存的；
 *   · 两边都有 → 比 `at` 时间戳，新的赢；
 *   · 内存里标记了墓碑（连续失败被丢掉的）→ 合并后删掉，**不让它复活**。
 */
export async function writeCache(cache, path) {
  if (!path || !cache) return cache;
  try {
    const fs = await import("node:fs/promises");
    let disk = null;
    try { disk = JSON.parse(await fs.readFile(path, "utf8")); } catch { /* 第一次写，文件还不存在 */ }
    const items = { ...(disk?.items || {}) };
    for (const [k, v] of Object.entries(cache.items || {})) {
      const old = items[k];
      items[k] = !old || String(v.at || "") >= String(old.at || "") ? v : old;
    }
    for (const k of cache.deleted || []) delete items[k];
    cache.items = items;
    cache.deleted = [];
    cache.version = cache.version || 1;
    cache.updatedAt = new Date().toISOString();
    await fs.writeFile(path, JSON.stringify(cache, null, 2));
  } catch { /* 缓存写不进去不该影响主流程 */ }
  return cache;
}

export const cacheStats = (cache) => ({
  keys: Object.keys(cache?.items || {}).length,
  entries: cache?.items || {},
});

// ---------------------------------------------------------------- 一步到位

/**
 * 找目标 → 精确坐标。
 *
 * @param target {
 *   ask,          // 用自然语言描述目标（"左下角三个方块里最上面那个：背包按钮"）
 *   hint,         // [fx,fy] 可选：注册表里手量的坐标，只当提示（省一次模型调用）
 *   expectSize,   // 期望的元素尺寸(px)，影响搜索窗大小
 *   cacheKey,     // 缓存键（建议 "游戏.用途"，如 "backpack.open"）
 *   cachePath,    // 有就自动落盘（学习）
 *   cache,        // 传入同一个对象可以共享内存态
 *   count,        // 给了就当成"找 N 个同类元素"（返回 items）
 * }
 * @return { ok, at:[fx,fy], box, source:"cache"|"pixel"|"hint"|"model", see, why, items }
 */
/**
 * 把"验过的位置"写进缓存（内存 + 可选落盘）。写不进去不影响主流程。
 *
 * ⚠️ 落盘路径**同时接受** `target.cachePath` 和显式第 4 个参数 —— 调用方（`findOn`/`locate`）
 * 习惯把它放在 `opts` 里，只认 `target.cachePath` 的话学习**永远不会落盘**
 * （跨进程就白学了，实测踩过）。
 */
export async function persist(cache, target, res, cachePath) {
  if (!res?.ok || !target?.cacheKey) return res;
  // `source:"model"` 是"连像素都没锁上、只能拿模型的绝对坐标顶着"的**未验证猜测** ——
  // 把它写进缓存等于把脏位置当成"学到的东西"，下次还会优先在它附近找。
  // 其余来源（pixel/hint/zoom）要么是实测值、要么经过像素确认，才值得记。
  //
  // ⚠️ `source:"cache"` 也**不算**"学到了新东西"，所以不记 hit。两个理由：
  //  ① 语义上它是"用了旧知识"，不是"学到新知识"，拿它涨 hits 只会让日志骗人；
  //  ② **它会让"学错了能自己忘掉"这条机制彻底失效**。`recordHit` 会把 misses 清零，
  //     而一次"用缓存 → 点下去 → 失败"的完整回合里，locate 先记 hit、调用方紧接着记 miss，
  //     于是 misses 永远停在 1、永远到不了 2 —— 一条错缓存会**永远**被当成命中用下去。
  //     真机证据：florr.io「天赋按钮」被学成「成就」奖杯后，329 次命中 / **0 次未命中**，
  //     靠 `reportMiss` 自愈的路是死的（2026-09-18 定位到）。
  //     不在这儿记 hit 之后，"连着两次失败就丢掉"才真的能发生。
  if (res.source !== "model" && res.source !== "cache") recordHit(cache, target.cacheKey, res);
  const p = cachePath || target.cachePath;
  if (p) await writeCache(cache, p);
  return res;
}

/**
 * 内部共用：模型给一个"大致区域" → 像素在区域里找出元素。
 *
 * `target.variable` 为真时用 detectItems（数量事先不知道，如天赋节点），
 * 否则用 gridFromRegion（明确知道该有 N 个，如卡组槽位）。
 */
async function regionItems(vlm, provider, img, target, opts, out) {
  const W = img.width, H = img.height;
  const rel = (px, py) => [Number((px / W).toFixed(4)), Number((py / H).toFixed(4))];
  const prop = await proposeTarget(vlm, provider, opts.b64, target.ask, img, { regionAsk: true, count: target.count });
  if (!prop.found) return { ...out, see: prop.see || null, why: out.why || prop.why || "模型找不到区域" };

  const detect = (box) => (target.variable ? detectItems(img, box, opts) : gridFromRegion(img, box, target.count, opts));
  // 模型把框画到画面外是常见病；先"平移回画面内"再检测。
  // 直接 clamp 会把框裁成一条缝、还骗过 found>0 的成功判定（见 shiftBoxInside 的注释）。
  const inside = shiftBoxInside(prop.box, img);
  const moved = inside.join(",") !== normBox(prop.box).join(",");
  let g = detect(inside);
  let usedBox = inside;
  if (moved) {
    (out.log = out.log || []).push(`模型的框超出了画面，已平移回画面内：${normBox(prop.box).join(",")} → ${inside.join(",")}`);
  }

  // 区域里一块都没找到 → **先把框外扩再试一次**。
  // 模型框得偏小/偏一点非常常见；这一步不额外调模型，代价极低。
  // 不做的话"框歪了一点"就整个判失败，等于白花那次模型调用（实测 loadout 就这么挂过一次）。
  if (!g.ok && (g.found || 0) === 0 && opts.retryGrow !== false) {
    const pad = Math.round(Math.max(boxW(prop.box), boxH(prop.box)) * (opts.retryGrowFrac ?? 0.4));
    const grown = expandBox(prop.box, pad, img);
    const g2 = detect(grown);
    if ((g2.found || 0) > 0) { g = g2; usedBox = grown; }
  }

  // 目标说"把这一类元素**全部**框住"时（variable 目标，如背包里的花瓣格子），
  // found>0 **不等于找全了** —— 模型把框只圈住面板一个角，照样能找到几个。
  // 真机事故：背包面板里 3 排约 15 张卡，模型只圈了左下角 → 只找到 3 个，
  // 而代码认为"成功"，于是配装只看得见 1/5 的卡，且不报任何错。
  // 所以这里持续外扩，只要格子数**明显变多**（≥1.3 倍）就采纳；不再变多就停。
  // 只对显式声明 growWhileMore 的目标生效，不动其它目标的既有行为。
  if (target.growWhileMore && (g.found || 0) > 0 && opts.growWhileMore !== false) {
    const rounds = opts.growRounds ?? 2;
    const frac = opts.growFrac ?? 0.5;
    for (let k = 0; k < rounds; k++) {
      const pad = Math.round(Math.max(boxW(usedBox), boxH(usedBox)) * frac);
      const grown = expandBox(usedBox, pad, img);
      if (grown.join(",") === usedBox.join(",")) break;   // 已经顶到画面边界，扩不动了
      const g2 = detect(grown);
      if ((g2.found || 0) >= Math.max(2, Math.ceil((g.found || 0) * 1.3))) {
        g = g2;
        usedBox = grown;
        (out.log = out.log || []).push(`外扩第 ${k + 1} 轮：找到的格子 ${g.found} 个，区域扩到 ${grown.join(",")}`);
      } else {
        break;
      }
    }
  }

  // 外扩能找回漏掉的格子，但也会把画面边缘"长得像"的东西一起卷进来
  // （真机踩到：背包外扩后把左下角的花瓣轮盘图标也当成格子，它是玩家的装备轮盘，不是背包格）。
  // 背包格子是**成行**的，所以这里只保留"同一行至少有 2 个"的格子 —— 孤零零一个的基本是误检。
  // 只在格数够多时才过滤：小背包本来就只有一两格，不能把它清空。
  if (target.gridRowsOnly && (g.items?.length || 0) >= 4) {
    const rows = [];
    for (const it of g.items) {
      const row = rows.find((r) => Math.abs(r.cy - it.cy) <= 12);
      if (row) { row.items.push(it); row.cy = (row.cy * (row.items.length - 1) + it.cy) / row.items.length; }
      else rows.push({ cy: it.cy, items: [it] });
    }
    const kept = rows.filter((r) => r.items.length >= 2).flatMap((r) => r.items);
    if (kept.length >= 4 && kept.length < g.items.length) {
      (out.log = out.log || []).push(`按行一致性过滤掉 ${g.items.length - kept.length} 个孤立格（${g.items.length} → ${kept.length}）`);
      g = { ...g, items: kept, found: kept.length };
    }
  }

  if (!g.ok) {
    return { ...out, see: prop.see || null, region: usedBox, why: `区域里没凑出目标元素（只找到 ${g.found}${target.count ? `，要 ${target.count}` : ""}）` };
  }
  return {
    ...out,
    ok: true,
    at: rel(g.items[0].cx, g.items[0].cy),
    box: [g.items[0].x0, g.items[0].y0, g.items[0].x1, g.items[0].y1],
    items: g.items.map((it) => ({ at: rel(it.cx, it.cy), box: [it.x0, it.y0, it.x1, it.y1], n: it.n })),
    itemsPixel: g.items,
    source: "pixel",
    region: usedBox,
    see: prop.see || null,
    how: target.variable
      ? `区域里找到 ${g.found} 个（数量不固定），${g.rows} 行`
      : `区域里找到 ${g.found} 个（要 ${target.count}），${g.rows} 行`,
    score: g.score,
  };
}

export async function locate(vlm, provider, img, target = {}, opts = {}) {
  const cache = opts.cache || loadCache(null);
  const out = { ok: false, at: null, box: null, source: null, see: null, why: "" };
  const H = img.height, W = img.width;
  const rel = (px, py) => [Number((px / W).toFixed(4)), Number((py / H).toFixed(4))];

  const finish = (res) => persist(cache, target, res, opts.cachePath);

  // ① 缓存：不盲信 —— 在缓存位置附近做一次像素校正，校正不出来就当成失效
  const hit = target.cacheKey ? cacheGet(cache, target.cacheKey) : null;
  if (hit && opts.preferCache !== false) {
    const size = target.expectSize ?? (hit.box ? Math.max(boxW(hit.box), boxH(hit.box)) : 48);
    const seed = hit.box
      ? hit.box
      : [hit.fx * W - size / 2, hit.fy * H - size / 2, hit.fx * W + size / 2, hit.fy * H + size / 2];
    const s = snapToElement(img, seed, { ...opts, expectSize: size });
    if (s.ok) {
      out.ok = true;
      out.at = rel(s.cx, s.cy);
      out.box = s.box;
      out.source = "cache";
      out.see = `缓存命中并在附近校正过（候选 ${s.candidates} 块）`;
      return finish(out);
    }
    // 校正失败：可能是布局变了。不删缓存（也可能是这一刻画面特殊），直接走模型重找。
    out.why = `缓存在当前位置附近对不上（${s.why}），重新找`;
  }

  // ② 找 N 个同类元素（卡组槽位/背包格子这种）；`variable` 则数量不定（天赋节点）
  if (target.count > 0 || target.variable) {
    return finish(await regionItems(vlm, provider, img, target, opts, out));
  }

  // ③ 单个元素：注册表提示 → 像素校正（省一次模型调用且更准）
  if (target.hint && opts.preferCache !== false) {
    const size = target.expectSize ?? 48;
    const seed = [target.hint[0] * W - size / 2, target.hint[1] * H - size / 2,
      target.hint[0] * W + size / 2, target.hint[1] * H + size / 2];
    const s = snapToElement(img, seed, { ...opts, expectSize: size });
    if (s.ok) {
      out.ok = true;
      out.at = rel(s.cx, s.cy);
      out.box = s.box;
      out.source = "hint";
      out.see = `注册表提示 + 像素校正（候选 ${s.candidates} 块）`;
      return finish(out);
    }
  }

  // ④ 逐级二分（相对判断）—— 这是"位置"的**第一信号**。
  //
  // 为什么把它排在"模型给框"前面（实机教训，代价很大）：
  //   模型**嘴上说得全对**（"正中央那个绿色『开始』按钮，在『游客』右边，带播放箭头"），
  //   但给的**绝对框**偏了 **530px**，落在左边的空草地上。更糟的是，像素在那个错误位置
  //   居然也能"找到"一个伪影而**报成功** —— 于是整条链路直接采信、点空，连二分的门都没进。
  //   所以：绝对框不能当真相，只能当最后兜底；真正定方位的是"在中线哪一侧"这种相对判断
  //   （实测在整屏、中带、小窗上都对，贴线时靠余量兜住）。
  if (opts.zoom !== false) {
    const need = Math.max(target.expectSize ?? opts.expectSize ?? 64, 64);
    const z = await refineByZoom(vlm, provider, img, target.ask, {
      maxRounds: opts.zoomRounds ?? 4,
      expectSize: need,
    });
    if (z.ok) {
      // ⚠️ 别只信二分最后那一个框：目标贴着中线时模型可能把这一侧说成那一侧。
      // 于是沿着它走过的区域链（由大到小），**从小往大**让像素各试一次 ——
      // 最小的那个区域最不容易认错，谁先锁上就用谁；都锁不上才退回最后框的中心。
      const cands = (Array.isArray(z.chain) && z.chain.length ? z.chain : [z.box]).slice().reverse();
      let locked = null;
      for (const reg of cands) {
        // 区域可能比元素还小 → 先撑回元素尺度，再让像素锁
        const win = (boxW(reg) < need || boxH(reg) < need)
          ? expandBox(reg, Math.round(need * 0.6), img)
          : reg;
        const s2 = snapToElement(img, win, { ...opts, expectSize: need });
        if (s2.ok) { locked = s2; break; }
      }
      const at = locked ? [locked.cx, locked.cy] : boxCenter(z.box);
      out.ok = true;
      out.at = rel(at[0], at[1]);
      out.box = locked ? locked.box : z.box;
      out.source = "zoom";
      out.how = `${z.rounds} 轮二分缩到 ${Math.round(boxW(z.box))}×${Math.round(boxH(z.box))}`
        + (locked ? "后像素锁定" : "（像素没锁上，取区域中心）")
        + (z.note ? `；${z.note}` : "");
      out.log = z.log;
      return finish(out);
    }
    out.why = out.why || `二分没定到（${z.why}）`;
  }

  // ⑤ 最后兜底：才回头问模型要个"大概框"。
  //    实测它可能偏 500px 上下，所以**只在二分也说"整屏没这东西"时才用**，并如实标注低置信。
  //    没有 b64 就跳过（二分自己能编码裁剪块，不需要 b64）。
  if (opts.b64) {
    const prop = await proposeTarget(vlm, provider, opts.b64, target.ask, img);
    if (prop.found) {
      const s = snapToElement(img, prop.box, opts);
      const c = boxCenter(prop.box);
      out.ok = true;
      out.at = rel(s.ok ? s.cx : c[0], s.ok ? s.cy : c[1]);
      out.box = s.ok ? s.box : prop.box;
      out.source = s.ok ? "pixel" : "model";
      out.see = prop.see;
      out.why = `${out.why}；退回模型给的框（绝对坐标不可靠，精度低）`;
      return finish(out);
    }
    return finish({ ...out, why: `${out.why}；模型也没给出可用框` });
  }
  return finish({ ...out, why: `${out.why}（没有 b64，无法再问模型要框）` });
}

/**
 * 独立入口：在一片区域里找**一排/一格里 N 个同类元素**（卡组槽位、背包格子）。
 *
 * 和 `locate(..., {count})` 是同一件事，单独导出是因为"读一排格子"本身就该是
 * 一个能直接调的动词 —— 调用方（背包读格子、读身上装备）不必伪造一个完整 target。
 *
 * @return { ok, items:[{at,box,n}], itemsPixel, at, box, region, see, how, score }
 */
export async function locateGrid(vlm, provider, img, target = {}, opts = {}) {
  const cache = opts.cache || loadCache(null);
  const out = { ok: false, at: null, box: null, source: null, see: null, why: "", items: null };
  return persist(cache, target, await regionItems(vlm, provider, img, target, opts, out), opts.cachePath);
}

/**
 * 独立入口：找**数量不定**的一堆同类元素（天赋节点、可点图标）。
 * 用法和 locateGrid 一样，只是目标应当是 `{ ask, variable: true }`。
 */
export async function locateItems(vlm, provider, img, target = {}, opts = {}) {
  return locateGrid(vlm, provider, img, { ...target, variable: true }, opts);
}

/**
 * 把模型给的一个**点**校正到真实元素上（不花模型调用）。
 *
 * 模型报坐标经常差 30~60px（实测）。它在 loading/dead/ingame 分支里直接给我们一个点，
 * 而"点周围应该有个元素"是像素能免费验证的 —— 所以拿这个点当搜索窗中心，做一次
 * snapToElement：找得到就用像素质心，找不到就**原样保留**模型那个点（不判失败，
 * 因为调用方本来就在用低精度坐标，这里只做"能更好就更好"）。
 *
 * @return { ok, at, box, source:"pixel"|"model", moved, why }
 */
export function snapPoint(img, at, opts = {}) {
  if (!at || !img) return { ok: false, at: at || null, source: "model", moved: 0, why: "没有可校正的点" };
  const size = opts.expectSize ?? 48;
  const cx = at[0] * img.width, cy = at[1] * img.height;
  const box = [
    Math.round(cx - size / 2), Math.round(cy - size / 2),
    Math.round(cx + size / 2), Math.round(cy + size / 2),
  ];
  const s = snapToElement(img, box, { ...opts, expectSize: size });
  if (!s.ok) {
    return { ok: false, at, box, source: "model", moved: 0, why: `像素没校正成功（${s.why}），保留模型坐标` };
  }
  const moved = Math.round(Math.hypot(s.cx - cx, s.cy - cy));
  return {
    ok: true,
    at: [Number((s.cx / img.width).toFixed(4)), Number((s.cy / img.height).toFixed(4))],
    box: s.box,
    source: "pixel",
    moved,
    candidates: s.candidates,
    why: moved ? `像素把点挪了 ${moved}px` : "像素确认了模型给的点",
  };
}
