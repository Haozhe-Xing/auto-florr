// florr-doctor / measure.mjs —— 用真实帧**算**出阈值，而不是让模型**猜**一个数字。
//
// 立场：大模型擅长"该修哪个旋钮"，不擅长"旋钮该调到几"。
// 让它直接给 tol=12 这种数字，等于让它凭空编 —— 而阈值这种东西是能从数据里算出来的。
// 所以分工是：模型选动作（recalibrate_panel_tol），**我们**用真实帧把数算出来。
//
// 核心手法：**无监督双峰标定**。
// 我们没有"这张帧是开着背包的、那张是关着的"这种标签（要人工标 640 张不现实）。
// 但 panelPx 的分布天然是**双峰**的：关着时 ~1.3 千，开着时 ~5.7 万。
// 于是问题变成"找一个 tol，让这组帧的 panelPx 分布最双峰" —— 这是可计算的（Otsu）。
//
// 关键加速：对每张帧**只算一次**逐像素距离直方图，之后任意 tol 的 panelPx 都是前缀和。
// 否则 200 帧 × 40 个候选 tol = 8000 次全图扫描，根本跑不动。

/** 逐像素"到目标色的最大通道距离"直方图（0..255）。
 *  countColor 的判据是"三个通道的差都 ≤ tol"，等价于 max(|Δr|,|Δg|,|Δb|) ≤ tol。
 *  所以一张直方图就能回答任意 tol 下的计数。 */
export function distHistogram(img, color, opts = {}) {
  const { width, height, bpp, data, colorType, palette } = img;
  const box = opts.box || [0, 0, width, height];
  const step = Math.max(1, opts.step || 1);
  const [x0, y0, x1, y1] = [
    Math.max(0, box[0] | 0), Math.max(0, box[1] | 0),
    Math.min(width, box[2] | 0), Math.min(height, box[3] | 0),
  ];
  const [cr, cg, cb] = color;
  const hist = new Uint32Array(256);
  if (colorType === 3 && !palette) return hist;

  for (let y = y0; y < y1; y += step) {
    let o = (y * width + x0) * bpp;
    for (let x = x0; x < x1; x += step, o += bpp * step) {
      let r, g, b;
      if (colorType === 3) { const i = data[o] * 3; r = palette[i]; g = palette[i + 1]; b = palette[i + 2]; }
      else if (colorType === 0 || colorType === 4) { r = g = b = data[o]; }
      else { r = data[o]; g = data[o + 1]; b = data[o + 2]; }
      const d = Math.max(Math.abs(r - cr), Math.abs(g - cg), Math.abs(b - cb));
      hist[d > 255 ? 255 : d]++;
    }
  }
  return hist;
}

/** 前缀和：panelPx(tol) = 距离 ≤ tol 的像素数。step>1 时按比例还原成全分辨率计数。 */
export function cumulative(hist, step = 1) {
  const cum = new Float64Array(256);
  let s = 0;
  for (let d = 0; d < 256; d++) { s += hist[d]; cum[d] = s; }
  if (step > 1) { const k = step * step; for (let d = 0; d < 256; d++) cum[d] *= k; }
  return cum;
}

export function pxAt(cum, tol) {
  const t = Math.max(0, Math.min(255, Math.round(tol)));
  return cum[t];
}

/**
 * Otsu：给定一组标量，找使**类间方差**最大的切分点。
 * 返回 score = 类间方差 / 总方差 ∈ [0,1]，越接近 1 说明越双峰。
 * 总方差为 0（所有值一样）时 score=0 —— 这时根本不存在"开/关"两种状态，标定无意义。
 */
export function otsu(values) {
  const v = values.filter((x) => Number.isFinite(x)).slice().sort((a, b) => a - b);
  const n = v.length;
  if (n < 2) return { threshold: null, score: 0, lowMean: v[0] ?? 0, highMean: v[0] ?? 0 };
  let total = 0;
  for (const x of v) total += x;
  const mean = total / n;
  let varTotal = 0;
  for (const x of v) varTotal += (x - mean) ** 2;
  if (varTotal <= 0) return { threshold: null, score: 0, lowMean: mean, highMean: mean };

  let best = { threshold: v[0], score: -1, lowMean: mean, highMean: mean };
  let cumN = 0, cumS = 0;
  for (let i = 0; i < n - 1; i++) {
    cumN++; cumS += v[i];
    const w0 = cumN / n, w1 = 1 - w0;
    if (w0 <= 0 || w1 <= 0) continue;
    const m0 = cumS / cumN, m1 = (total - cumS) / (n - cumN);
    const bcv = w0 * w1 * (m0 - m1) ** 2;
    const score = bcv / varTotal;
    // 只在"值真的跳了一下"的地方切，避免切在一堆相同值的中间
    if (score > best.score && v[i + 1] !== v[i]) {
      best = { threshold: (v[i] + v[i + 1]) / 2, score, lowMean: m0, highMean: m1 };
    }
  }
  if (best.score < 0) best.score = 0;
  return best;
}

/**
 * 标定颜色容差 tol。
 *
 * @param hists  distHistogram() 的结果数组（每张帧一个）
 * @param opts   { tolMin, tolMax, tolStep, step }
 * @returns { ok, tol, minPx, lowPx, highPx, score, tried }
 */
export function calibrateTol(hists, opts = {}) {
  const tolMin = opts.tolMin ?? 4;
  const tolMax = opts.tolMax ?? 48;
  const tolStep = opts.tolStep ?? 2;
  const step = opts.step ?? 2;
  if (!hists || hists.length < 8) {
    return { ok: false, why: `帧太少（${hists ? hists.length : 0} 张），标不准 —— 至少需要 8 张` };
  }

  const cums = hists.map((h) => cumulative(h, step));
  const tried = [];
  for (let tol = tolMin; tol <= tolMax; tol += tolStep) {
    const vals = cums.map((c) => pxAt(c, tol));
    const o = otsu(vals);
    tried.push({ tol, score: +o.score.toFixed(4), low: Math.round(o.lowMean), high: Math.round(o.highMean) });
  }
  if (!tried.length) return { ok: false, why: "没有可用的候选 tol" };

  // 选哪个 tol：不是"双峰分得最开的那个"，而是**"低峰还没被污染的前提下，最宽的那个"**。
  //
  // 为什么不能直接用 Otsu score 的最大值：score 在一段区间里几乎是**平的**
  // （实测 tol=8..16 全是 0.0081，因为开/关相差 100 倍，score 对这个差已经不敏感了），
  // 取最大值等于随机挑一个。而真正决定成败的是 tol 再大一点就会把背景色吸进来 ——
  // 实测 tol 16→18 时"关闭态"的计数从 1009 蹦到 2164（海水开始被计入），判据就此失效。
  //
  // 所以：先找出低峰的地板（最干净时的计数），再在"低峰不超过地板 ×(1+slack)"的
  // 那一段里取**最大的 tol** —— 既留足了抗色彩漂移的余量，又保证误检进不来。
  const slack = opts.slack ?? 0.15;
  const lowFloor = Math.min(...tried.map((t) => t.low));
  const clean = tried.filter((t) => t.low <= lowFloor * (1 + slack) && t.low > 0);
  const chosen = clean.length ? clean[clean.length - 1] : tried[0];
  const cleanMax = clean.length ? clean[clean.length - 1].tol : null;

  // minPx 用 Otsu 的切分点，而不是两峰的中点。
  // 两峰中点看着"最公平"，实际很危险：开/关相差 100 倍时中点被高峰拽得很高
  // （这里会算到 5.4 万），而真实的"打开"态计数可能只有 5.7 万 —— 余量太薄，会漏判成"没开"。
  // Otsu 的切分点紧挨着低峰（约 3.4 万），既远高于关闭态的 1009，又给"打开但只露了一部分"
  // 的情况留足空间。漏判的代价（以为没开、又点一次）远小于误判（跳过点击、对着普通画面找格子）。
  const chosenVals = cums.map((c) => pxAt(c, chosen.tol));
  const chosenOtsu = otsu(chosenVals);
  const best = {
    tol: chosen.tol,
    lowMean: chosen.low,
    highMean: chosen.high,
    score: chosen.score,
    threshold: chosenOtsu.threshold ?? (chosen.low + chosen.high) / 2,
  };

  // 「两态各得有几张帧」—— 只有 1 张"打开"态也敢标定的话，会标出一个危险值。
  // 实测踩过：80 张里只有 1 张开着背包，Otsu 照样切得很开心，
  // 而这唯一 1 张的配色恰好不靠海 → 低峰没被污染 → 干净区间一路延伸到 tol=36。
  // 可海水与面板蓝只差 18，tol=36 一旦站到海边就全线崩溃。
  // 所以：**样本里某一态少于 minStateFrames 张，就承认"没数据支撑"，拒绝标定。**
  const minState = opts.minStateFrames ?? 3;
  const thr = best.threshold;
  const highN = chosenVals.filter((v) => v > thr).length;
  const lowN = chosenVals.filter((v) => v <= thr).length;
  if (highN < minState || lowN < minState) {
    return {
      ok: false,
      why: `样本里两态不均衡：「像打开」${highN} 张、「像关闭」${lowN} 张，都至少要 ${minState} 张才敢标定。`
         + `这说明这一轮几乎没成功打开过面板 —— 该修的是「打不开」，不是阈值。`,
      tried, frames: hists.length,
    };
  }
  best.highN = highN; best.lowN = lowN;

  // 双峰必须真的分开：高/低两峰至少差 5 倍，否则这组帧里压根没有"开/关"两种状态，
  // 硬标一个阈值只会得到一个随机数。
  const ratio = best.lowMean > 0 ? best.highMean / best.lowMean : Infinity;
  if (!(ratio >= 5)) {
    return {
      ok: false,
      why: `这组帧里没分出「开/关」两态（两峰只差 ${ratio === Infinity ? "∞" : ratio.toFixed(1)} 倍，需要 ≥5 倍）。可能整轮都没成功打开过面板 —— 那该修的是「打不开」，不是阈值。`,
      bestScore: best.score, tried,
    };
  }

  return {
    ok: true,
    tol: best.tol,
    minPx: Math.round(best.threshold ?? (best.lowMean + best.highMean) / 2),
    lowPx: Math.round(best.lowMean),
    highPx: Math.round(best.highMean),
    ratio: +ratio.toFixed(1),
    score: +best.score.toFixed(4),
    frames: hists.length,
    highN: best.highN ?? null,
    lowN: best.lowN ?? null,
    lowFloor,
    cleanMaxTol: cleanMax,     // 低峰开始被污染之前，能取到的最大 tol
    tried,
  };
}
