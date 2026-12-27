// 确定性瞄准：纯函数、零 token、无浏览器依赖。
// 输入是页面内采样到的"疑似敌人"像素点 + 当前准星坐标；输出是朝最近敌人的小步位移。
// 页面侧的像素采样在 fps_lane.mjs 内联（颜色阈值用这里导出的同一套常量）。
//
// 设计约束（都由本地 fps3d.html 的真实配色逼出来）：
//  - 敌人蛋形是暖色高亮（#fffdf7→#e8c9a0），地面是偏暗棕色，天空是冷色蓝，武器/阴影很暗；
//  - 准星本身是纯白，必须先按"准星邻域"排除，否则会把自己当成目标；
//  - 顶部 HUD 白字、底部武器枪口火光也在高亮区，用上下带过滤。

export const AIM = {
  sampleStep: 4,          // 页面采样步长（px）
  topBand: 90,            // 顶部 HUD 带，跳过
  bottomFrac: 0.90,       // 底部武器带，跳过 y > H*frac
  excludeRadius: 52,      // 准星邻域半径，跳过（避免瞄准自己）
  clusterRadius: 30,      // 聚类合并半径（px）
  minClusterPixels: 6,    // 一个目标至少要有这么多采样点，滤掉噪点
  deadzone: 7,            // 目标已在准星容差内 → 不再移动，交给射击
  maxStep: 46,            // 单次 mouse_delta 上限（px），小步逼近避免过冲
  // 暖色高亮判定：敌人蛋形（含核心白、边缘米色）通过；地面/天空/武器不通过。
  minR: 175, minG: 155, minB: 120,
  minBright: 168,
  maxRGap: 12,            // r - g 允许的最小值（敌人 r≥g）
  maxGBGap: 18,           // g - b 允许的最小值（敌人 g≥b）
};

export const AIM_COLORS = Object.freeze({
  minR: AIM.minR, minG: AIM.minG, minB: AIM.minB, minBright: AIM.minBright,
  maxRGap: AIM.maxRGap, maxGBGap: AIM.maxGBGap,
});

/** 与页面采样同款的颜色判定（供单测与文档核对，采样函数在浏览器侧内联实现）。 */
export function isEnemyPixel(r, g, b, t = AIM) {
  const bright = (r + g + b) / 3;
  return r >= t.minR && g >= t.minG && b >= t.minB && bright >= t.minBright &&
         (r - g) >= -t.maxRGap && (g - b) >= -t.maxGBGap;
}

/** 网格哈希聚类：把邻近采样点并成敌人团块，返回 [{x,y,n}]（质心+点数）。 */
export function clusterPoints(points, cfg = AIM) {
  const cell = Math.max(4, Number(cfg.clusterRadius || AIM.clusterRadius));
  const buckets = new Map();
  for (const p of (points || [])) {
    const x = Number(p?.x), y = Number(p?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const kx = Math.floor(x / cell), ky = Math.floor(y / cell);
    const key = kx + "," + ky;
    let b = buckets.get(key);
    if (!b) { b = { sx: 0, sy: 0, n: 0, kx, ky }; buckets.set(key, b); }
    b.sx += x; b.sy += y; b.n++;
  }
  // 桶内先成一个团；再把质心距离 < clusterRadius 的相邻桶合并（一个蛋会跨多桶）。
  let clusters = Array.from(buckets.values()).map((b) => ({
    x: b.sx / b.n, y: b.sy / b.n, n: b.n, kx: b.kx, ky: b.ky, merged: false,
  }));
  for (let i = 0; i < clusters.length; i++) {
    if (clusters[i].merged) continue;
    let sx = 0, sy = 0, sn = 0;
    for (let j = i; j < clusters.length; j++) {
      const a = clusters[i], c = clusters[j];
      if (c.merged) continue;
      if (Math.hypot(a.x - c.x, a.y - c.y) <= cell * 1.7) {
        c.merged = true; sx += c.x * c.n; sy += c.y * c.n; sn += c.n;
      }
    }
    clusters[i] = { x: sx / sn, y: sy / sn, n: sn };
  }
  return clusters.filter((c) => c.n >= Number(cfg.minClusterPixels || AIM.minClusterPixels))
                 .map((c) => ({ x: Math.round(c.x), y: Math.round(c.y), n: c.n }));
}

/** 选目标：滤掉准星邻域，按"点数充足的前提下离准星最近"打分。 */
export function pickTarget(clusters, cursor, cfg = AIM) {
  const ex = Number(cfg.excludeRadius ?? AIM.excludeRadius);
  const cx = Number(cursor?.x) || 0, cy = Number(cursor?.y) || 0;
  let best = null, bestScore = -Infinity;
  for (const c of (clusters || [])) {
    const d = Math.hypot(c.x - cx, c.y - cy);
    if (d <= ex) continue;                       // 准星自己的白点，跳过
    const score = Number(c.n) - d * 0.35;        // 点多为先，距离为辅
    if (score > bestScore) { bestScore = score; best = { ...c, dist: Math.round(d) }; }
  }
  return best;
}

/** 小步逼近：朝目标移动，受 maxStep 限制；进入 deadzone 则不动（等待射击）。 */
export function stepTo(target, cursor, cfg = AIM) {
  if (!target) return { dx: 0, dy: 0, arrived: false };
  const cx = Number(cursor?.x) || 0, cy = Number(cursor?.y) || 0;
  const ddx = Number(target.x) - cx, ddy = Number(target.y) - cy;
  const d = Math.hypot(ddx, ddy);
  const dz = Number(cfg.deadzone ?? AIM.deadzone);
  if (d <= dz) return { dx: 0, dy: 0, arrived: true };
  const cap = Math.max(1, Number(cfg.maxStep || AIM.maxStep));
  const f = Math.min(1, cap / d);
  return { dx: Math.round(ddx * f), dy: Math.round(ddy * f), arrived: false };
}

/** 组合：采样点 + 准星 → 目标与位移。 */
export function selectAim(points, cursor, cfg = AIM) {
  const clusters = clusterPoints(points, cfg);
  const target = pickTarget(clusters, cursor, cfg);
  const delta = stepTo(target, cursor, cfg);
  return { clusters, target, delta };
}
