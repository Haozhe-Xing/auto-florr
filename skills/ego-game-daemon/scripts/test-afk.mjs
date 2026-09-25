// ego-game-daemon / test-afk.mjs —— afk.mjs 的离线回归测试。
//
// 为什么不联网、不截图也能测：afk.mjs 的 analyze() 是**纯函数**（图进、坐标出），
// 所以可以自己造一张 AFK 检查面板出来，断言"解出来的路径确实走在通道里"。
//
// 两件事：
//   ① 合成用例（默认）：按 florr 的版式画一张假的 AFK 面板（灰通道 + 绿圆点 + 深色圆圈 + 白标题），
//      断言 起点/终点/路径 都落在真值附近。合成图随代码走，不依赖任何第三方素材。
//   ② 真实截图（可选）：`node test-afk.mjs <某个AFK检查截图.png>` 直接跑真图，
//      并把解出来的路径画回去存成 <名字>.solved.png，用眼睛复核。
//
// 用法：
//   node test-afk.mjs                     # 只跑合成用例
//   node test-afk.mjs /path/to/afk.png    # 合成用例 + 真图，输出标注图
//   node test-afk.mjs /path/to/plain.png --none
//                                         # **负样本**：这张图里没有 AFK 面板，必须**认不出来**。
//                                         # 锁的是"误报"这一类 bug（实测踩过：天赋树那张红色
//                                         # 大底板得分比真通道还高，被当成通道了）。

const SELF = decodeURIComponent(import.meta.url.replace(/^file:\/\//, ""));
const SCRIPTS_DIR = SELF.slice(0, SELF.lastIndexOf("/"));            // <skill>/scripts
const SKILL_DIR = SCRIPTS_DIR.slice(0, SCRIPTS_DIR.lastIndexOf("/")); // <skill>
const SKILLS_ROOT = SKILL_DIR.slice(0, SKILL_DIR.lastIndexOf("/"));   // .../skills
const pixels = await import(`${SKILLS_ROOT}/ego-browser-core/scripts/pixels.mjs`);
const afk = await import(`${SCRIPTS_DIR}/afk.mjs`);
const fs = await import("node:fs/promises");

let pass = 0, fail = 0;
const ok = (cond, label, detail = "") => {
  if (cond) { pass++; console.log(`  ✓ ${label}${detail ? "  " + detail : ""}`); }
  else { fail++; console.log(`  ✗ ${label}${detail ? "  " + detail : ""}`); }
};
const near = (a, b, tol) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= tol;

// ---------------------------------------------------------------- 合成用例

/** 造一张 AFK 面板：噪声彩色底 + 浅灰通道 + 绿色起点圆点 + 深色终点圆圈 + 白色标题。 */
function makeSynthetic(opts = {}) {
  const W = opts.w ?? 320, H = opts.h ?? 400;
  const T = opts.thickness ?? 34;                 // 通道宽度
  const data = new Uint8Array(W * H * 3);
  // mulberry32：确定性的伪随机。**不要**用 `seed*1103515245 & 0x7fffffff` 那种 LCG ——
  // JS 的乘法在 2^53 上会丢低位，序列退化成有偏的图案（实测把噪点堆成了块，
  // 于是"背景噪声"整片越过 Otsu 阈值），害得测试结果假红。
  let seed = 0x9e3779b9;
  const rnd = () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  // 真值通道中心线（一条 Z 字形，和官方截图里的形状同构）
  const bend = [
    [0.34, 0.72], [0.20, 0.60], [0.18, 0.44], [0.42, 0.40], [0.66, 0.34],
  ].map((p) => [p[0] * W, p[1] * H]);
  const segDist = (p, a, b) => {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const L2 = dx * dx + dy * dy || 1;
    let t = ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / L2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
  };
  const distToPath = (x, y) => {
    let d = 1e9;
    for (let i = 0; i < bend.length - 1; i++) d = Math.min(d, segDist([x, y], bend[i], bend[i + 1]));
    return d;
  };

  // 底：亮绿草地（和真机一致 —— 游戏里大片地面是饱和绿），随后会被面板遮罩压暗
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const n = (rnd() - 0.5) * 22;
      const o = (y * W + x) * 3;
      data[o] = Math.max(0, Math.min(255, 96 + n));
      data[o + 1] = Math.max(0, Math.min(255, 178 + n));
      data[o + 2] = Math.max(0, Math.min(255, 82 + n * 0.6));
    }
  }
  // ★ 面板遮罩：把**背景**整体压暗。
  //
  // 这不是装饰，是"真面板长什么样"的核心特征之一：AFK 面板 = 一层**全屏半透明遮罩** +
  // 上面一张深色卡片，所以整屏都会暗下来。afk.mjs 的「面板存在性闸门」正是靠这一点
  // 把真假面板分开的（2026-09-19 实测：真面板 darkFrac 0.20~0.74 且 greenFrac <0.04；
  // 普通游戏画面 darkFrac <0.06、greenFrac 0.19~0.82）。
  // 之前的 fixture 没画这层遮罩，于是它测的是"一个现实中不存在的亮背景面板" ——
  // 闸门一上就把这个合成用例判成了假面板。补上遮罩后，fixture 才和官方截图同构。
  //
  // 只压背景：通道 / 圆圈 / 圆点是画在遮罩**之上**的 UI，保持原亮度。
  const SCRIM = opts.scrim ?? 0.45;
  for (let i = 0; i < W * H * 3; i++) data[i] = Math.round(data[i] * SCRIM);
  // 通道：低饱和浅灰（162,156,144），比底色亮一截
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (distToPath(x, y) > T / 2) continue;
      const n = (rnd() - 0.5) * 8;
      const o = (y * W + x) * 3;
      data[o] = 162 + n; data[o + 1] = 156 + n; data[o + 2] = 144 + n;
    }
  }
  // 终点：深色圆圈。半径要比通道半宽小一圈 —— 官方截图里就是这样（圆圈整圈被通道包住，
  // 于是在通道掩码里留下一个"洞"，洞心就是真正要拖到的位置）。
  const endC = bend[0], endR = T * 0.3, ringW = Math.max(3, T * 0.1);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const d = Math.hypot(x - endC[0], y - endC[1]);
      if (Math.abs(d - endR) > ringW) continue;
      const o = (y * W + x) * 3;
      data[o] = 58; data[o + 1] = 56; data[o + 2] = 52;
    }
  }
  // 起点：高饱和圆点，盖在通道另一头（和官方图一样，圆点压在通道端头上）
  const startC = bend[bend.length - 1], startR = T * 0.5;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (Math.hypot(x - startC[0], y - startC[1]) > startR) continue;
      const o = (y * W + x) * 3;
      data[o] = 35; data[o + 1] = 208; data[o + 2] = 132;
    }
  }
  // 标题：上边 1/5 放白色字块（不该被当成通道）
  for (const [bx, by, bw, bh] of [[26, 22, 150, 26], [26, 62, 240, 12]]) {
    for (let y = by; y < by + bh && y < H; y++) {
      for (let x = bx; x < bx + bw && x < W; x++) {
        const o = (y * W + x) * 3;
        data[o] = 255; data[o + 1] = 255; data[o + 2] = 255;
      }
    }
  }
  return { img: { width: W, height: H, bpp: 3, colorType: 2, data }, truth: { bend, endC, startC, T, distToPath } };
}

/** 把图统一转成 3 通道，方便 encodePng 画标注。 */
function toRgb(img) {
  if (img.bpp === 3) return img;
  const data = new Uint8Array(img.width * img.height * 3);
  for (let i = 0, n = img.width * img.height; i < n; i++) {
    data[i * 3] = img.data[i * img.bpp];
    data[i * 3 + 1] = img.data[i * img.bpp + 1];
    data[i * 3 + 2] = img.data[i * img.bpp + 2];
  }
  return { width: img.width, height: img.height, bpp: 3, colorType: 2, data };
}

console.log("=== 合成用例：能不能把通道/起点/终点/路径解对 ===");
{
  const { img, truth } = makeSynthetic();
  const t0 = Date.now();
  const a = afk.analyze(img, { pixels });
  const ms = Date.now() - t0;
  console.log(`  analyze: ${ms}ms  ${JSON.stringify({ found: a.found, ok: a.ok, reason: a.reason, thickness: a.corridorThickness, lenRatio: a.lenRatio, endFrom: a.endFrom, dot: a.dot })}`);
  ok(a.found && a.ok, "识别出 AFK 面板", `reason=${a.reason}`);
  if (a.ok) {
    ok(near(a.start, truth.startC, truth.T * 0.6), "起点落在绿色圆点上",
      `解出 ${a.start} 真值 ${truth.startC.map(Math.round)}`);
    ok(near(a.end, truth.endC, truth.T * 0.8), "终点落在圆圈中心附近",
      `解出 ${a.end} 真值 ${truth.endC.map(Math.round)} (来源 ${a.endFrom})`);
    // 关键断言：除了**最后那个外推点**（故意多推出去一点，保证拖进圈里），
    // 路径每个点都必须走在通道里（离中心线不超过半宽）。
    const body = a.path.slice(0, -1);
    const worst = Math.max(...body.map((p) => truth.distToPath(p[0], p[1])));
    const tail = truth.distToPath(a.path[a.path.length - 1][0], a.path[a.path.length - 1][1]);
    ok(worst <= truth.T * 0.6, "路径主体全程不越界",
      `最大偏离 ${worst.toFixed(1)}px / 半宽 ${truth.T / 2}px`);
    ok(tail <= truth.T * 1.6, "外推点没有离谱地冲出去", `末点离中心线 ${tail.toFixed(1)}px`);
    // 锯齿检测：折线反复折返说明寻路坏了（踩过一次，堆溢出导致）
    let flips = 0;
    for (let i = 2; i < a.path.length; i++) {
      const v1 = [a.path[i - 1][0] - a.path[i - 2][0], a.path[i - 1][1] - a.path[i - 2][1]];
      const v2 = [a.path[i][0] - a.path[i - 1][0], a.path[i][1] - a.path[i - 1][1]];
      const dot = v1[0] * v2[0] + v1[1] * v2[1];
      if (dot < -1) flips++;
    }
    ok(flips <= 1, "路径没有来回折返", `反向折返 ${flips} 次`);
    ok(a.path.length >= 4 && a.path.length <= 40, "折线被简化到合理点数", `${a.path.length} 个点`);
    ok(a.pathLen > truth.T * 4, "路径长度合理", `${a.pathLen}px`);
  }
  const out = `/tmp/afk-synth.solved.png`;
  const ann = pixels.drawPolyline(toRgb({ ...img, data: Buffer.from(img.data) }), a.path || [], [255, 0, 0], 2);
  await fs.writeFile(out, pixels.encodePng(ann));
  console.log(`  标注图: ${out}`);
}

// ---------------------------------------------------------------- 负样本（合成）

/**
 * 造一张"很像 AFK 面板但其实不是"的图 —— 复刻实机截图上把检测带偏的那个场景：
 * 一大块**平坦的亮底板**（天赋树那张红色面板：面积×厚度 比真通道还高）+ 底板上一堆
 * **十字/花瓣状图标**（高饱和、够大，但圆度远大于 1）+ 一条亮工具条。
 *
 * 断言必须"认不出来"。锁的是**误报**这一类 bug：早期按"最像通道的亮带"排序，
 * 整块底板被选中，于是在正常游玩画面里也会开始拖鼠标。
 */
function makeTrapScreen() {
  const W = 477, H = 210;
  const data = new Uint8Array(W * H * 3);
  let seed = 0x1234567;
  const rnd = () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const put = (x, y, r, g, b) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const o = (y * W + x) * 3; data[o] = r; data[o + 1] = g; data[o + 2] = b;
  };
  // 暗绿噪声底（游戏世界）
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const n = (rnd() - 0.5) * 26;
    put(x, y, 44 + n, 78 + n, 40 + n);
  }
  // 平坦亮底板（红，就是"得分最高的那条"
  for (let y = 44; y <= 84; y++) for (let x = 23; x <= 183; x++) {
    const n = (rnd() - 0.5) * 10;
    put(x, y, 198 + n, 62 + n, 58 + n);
  }
  // 底板上一堆十字花瓣图标：高饱和、够大，但圆度极大（十字 = 面积铺开 + 内切半径小）
  const cross = (cx, cy, L, Wd) => {
    for (let d = -L; d <= L; d++) for (let t = -Wd; t <= Wd; t++) {
      put(cx + d, cy + t, 236, 238, 232);
      put(cx + t, cy + d, 236, 238, 232);
    }
  };
  for (const [cx, cy] of [[56, 58], [96, 58], [136, 58], [60, 76], [100, 76], [140, 76]]) cross(cx, cy, 13, 3);
  // 顶部工具条（第二个"像通道"的候选）
  for (let y = 12; y <= 18; y++) for (let x = 199; x <= 292; x++) put(x, y, 225, 226, 218);
  return { img: { width: W, height: H, bpp: 3, colorType: 2, data } };
}

console.log("\n=== 负样本：正常游玩画面（大亮底板 + 十字花瓣）不能认成 AFK 面板 ===");
{
  const { img } = makeTrapScreen();
  const t0 = Date.now();
  const a = afk.analyze(img, { pixels });
  console.log(`  analyze: ${Date.now() - t0}ms  ${JSON.stringify({ found: a.found, ok: a.ok, reason: a.reason })}`);
  ok(!a.found, "没有误报成 AFK 面板", `reason=${a.reason}`);
}

// ---------------------------------------------------------------- 面板闸门：`dimmed || onCard`（2026-09-22）
//
// 起因：florr 的挂机检测**改版**了 —— 不再是"全屏半透明遮罩 + 深色卡片"，而是**一张直接盖在
// 草地上的卡片**，画面整体一点没暗（实测全屏 darkFrac 0.049~0.05、greenFrac 0.35~0.67，
// 完全落在"正常游戏画面"那一档）。只认"整屏被压暗"的老判据于是把真面板 **100% 漏掉**：
// 连续 6 帧 `ball=true, th=39` 却全部 `not_dimmed`，机器人被踢回标题页、白丢一局。
// 放宽成"整屏被压暗 **或** 球坐在一块又暗又不绿的底板上"，并把判据钉在这里，
// 免得以后有人把 `onCard` 当成冗余分支删掉（一删就是静默掉线）。
{
  const src = await fs.readFile(`${SCRIPTS_DIR}/afk.mjs`, "utf8");
  ok(/dimmed \|\| onCard/.test(src), "源码契约：闸门是 dimmed || onCard（onCard 不能删）");
  ok(/panelLocalDarkMin \?\? 0\.45/.test(src), "源码契约：onCard 的暗部下限 0.45 仍在");
  ok(/panelLocalGreenMax \?\? 0\.15/.test(src), "源码契约：onCard 的绿地上限 0.15 仍在");
  ok(/darkFrac \* \(opts\.panelLocalDarkK \?\? 3\)/.test(src), "源码契约：onCard 要求局部明显比整屏暗");

  // 直接喂一张"整屏不暗"的真 AFK 卡片帧：只靠 onCard 才能认出来。
  const cardPath = `${SKILL_DIR}/fixtures/panel-afk-card-2026-09-22.png`;
  try {
    const a = afk.analyze(pixels.decodePng(await fs.readFile(cardPath)), { pixels });
    ok(!!a.found, "不压暗的卡片型 AFK 面板要能认出来", `found=${a.found} reason=${a.reason}`);
    ok(a.panel?.dimmed === false, "这一帧整屏确实没被压暗（所以走的是 onCard 那条路）",
      `dark=${a.panel?.darkFrac} green=${a.panel?.greenFrac}`);
    ok(a.panel?.onCard === true, "onCard 证据命中（球坐在暗底板上）",
      `localDark=${a.panel?.localDark} localGreen=${a.panel?.localGreen}`);
  } catch (err) {
    if (err?.code === "ENOENT") console.log(`  （缺夹具 ${cardPath}，跳过真帧断言）`);
    else throw err;
  }

  // 反过来：一张**整屏压暗**的老式真面板，走 dimmed 那条路也必须照旧认出来（不能因为改判据而退化）。
  const oldPath = `${SKILL_DIR}/fixtures/panel-real-fullscreen.png`;
  try {
    const a = afk.analyze(pixels.decodePng(await fs.readFile(oldPath)), { pixels });
    ok(!!a.found, "老式全屏遮罩面板照旧要能认出来", `found=${a.found} reason=${a.reason}`);
  } catch (err) {
    if (err?.code === "ENOENT") console.log(`  （缺夹具 ${oldPath}，跳过）`);
  }
}

// ---------------------------------------------------------------- 真实截图

const real = process.argv[2];
const expectNone = process.argv.includes("--none");
if (real) {
  console.log(`\n=== 真实截图：${real}${expectNone ? "（负样本：必须认不出来）" : ""} ===`);
  const img = pixels.decodePng(await fs.readFile(real));
  console.log(`  尺寸 ${img.width}x${img.height} ratio=${(img.width / img.height).toFixed(3)}`);
  const t0 = Date.now();
  const a = afk.analyze(img, { pixels, withMask: true });
  console.log(`  analyze: ${Date.now() - t0}ms`);
  console.log(`  ${JSON.stringify({ found: a.found, ok: a.ok, reason: a.reason, factor: a.factor, thickness: a.corridorThickness, lenRatio: a.lenRatio, start: a.start, end: a.end, endFrom: a.endFrom, holes: a.holes, dot: a.dot, pathLen: a.pathLen, points: a.path ? a.path.length : 0 }, null, 2)}`);
  if (expectNone) {
    ok(!a.found, "负样本：没有被误认成 AFK 面板", `reason=${a.reason}`);
  } else {
    ok(a.found && a.ok, "真实截图能解出完整路径", `reason=${a.reason}`);
  }
  if (a.dbg) {
    console.log(`  连通域（降采样 ${a.dbg.w}x${a.dbg.h}，factor=${a.dbg.factor}，dotF=${a.dbg.dotF}，KW=${a.dbg.KW}）:`);
    a.dbg.comps.slice(0, 12).forEach((c, i) => console.log(`    #${i}${i === a.dbg.bestIdx ? " <-选中" : ""} n=${c.n} th=${(c.maxClear * 2).toFixed(1)} bbox=[${c.x0},${c.y0}]-[${c.x1},${c.y1}]`));
    console.log(`  圆球候选(工作坐标): ${JSON.stringify(a.dbg.dots ?? [])}`);
    console.log(`  挑选结果: ${JSON.stringify(a.dbg.pick ?? null)}`);
    const { w, h } = a.dbg;
    // ⚠️ 失败路径上 cmask 可能是 null（还没挑出通道就返回了）—— 别直接索引
    if (a.dbg.cmask) {
      const mi = { width: w, height: h, bpp: 3, colorType: 2, data: Buffer.alloc(w * h * 3) };
      for (let i = 0; i < w * h; i++) {
        const o = i * 3;
        if (a.dbg.cmask[i]) { mi.data[o] = 255; mi.data[o + 1] = 60; mi.data[o + 2] = 60; }       // 选中的通道
        else if (a.dbg.mask[i]) { mi.data[o] = 220; mi.data[o + 1] = 220; mi.data[o + 2] = 80; }   // 其它候选
        else { mi.data[o] = 25; mi.data[o + 1] = 25; mi.data[o + 2] = 35; }
      }
      const mp = real.replace(/\.png$/i, "") + ".mask.png";
      await fs.writeFile(mp, pixels.encodePng(mi));
      console.log(`  掩码图: ${mp}`);
    }
    // 关键断言（客观、不靠眼睛）：路径**主体**（除首点与故意外推的末点）必须落在选中的通道掩码里。
    // 首点为什么豁免：它是"鼠标按下去的地方"= 圆点圆心，圆点本来就压在通道端头上，
    //   圆心落在掩码外一点点是正常的（实测 tight 那张是 23px）；末点也是故意多推出去的。
    //   这两点是**设计如此**，不是越界。
    if (a.ok && a.path) {
      const f = a.dbg.factor, ox = a.dbg.ox || 0, oy = a.dbg.oy || 0;
      const inMask = (p) => {
        const x = Math.round(p[0] / f) - ox, y = Math.round(p[1] / f) - oy;
        if (x < 0 || y < 0 || x >= w || y >= h) return false;
        return !!a.dbg.cmask[y * w + x];
      };
      const body = a.path.slice(1, -1);
      const out = body.filter((p) => !inMask(p));
      ok(out.length === 0, "路径主体全部落在通道掩码内",
        out.length ? `有 ${out.length} 个点越界：${JSON.stringify(out.slice(0, 4))}` : `共 ${body.length} 个点`);
      // 这条断言才是真正能抓住"起点锚到了通道另一头/离得老远的杂物"的：
      // 路径的**第一个主体点**离"按下点"不能超过一个通道宽 —— 按下点必须贴着通道。
      if (body.length) {
        const gap = Math.hypot(body[0][0] - a.path[0][0], body[0][1] - a.path[0][1]);
        ok(gap <= a.corridorThickness * 1.1 + 4, "按下点紧贴通道（没有锚到场外的东西）",
          `按下点 ${JSON.stringify(a.path[0])} 到路径主体 ${gap.toFixed(1)}px，通道宽 ${a.corridorThickness}px`);
      }
    }
  }
  if (a.path && a.path.length) {
    const ann = pixels.drawPolyline(toRgb({ ...img, data: Buffer.from(img.data) }), a.path, [255, 0, 0], 3);
    const p = real.replace(/\.png$/i, "") + ".solved.png";
    await fs.writeFile(p, pixels.encodePng(ann));
    console.log(`  标注图: ${p}`);
  }
  const r = afk.locateReady(img, { pixels });
  console.log(`  locateReady: ${JSON.stringify(r)}`);
}

// ---------------------------------------------------------------- 真图回归（夹具）
//
// 为什么要有这一段：合成用例只覆盖"我们知道要画什么"的情形，抓不住"误报"这类 bug ——
// 2026-09-19 的误报正是这样发生的：真机上一整轮 134 次"检测到面板"，抽样 12 帧**没有一帧**
// 有面板，全是普通游戏画面（亮绿草地 + 一条看着像通道的浅色带）；而"解开了 76 次"是空炮。
// 合成用例当时是**全绿**的，因为它画的背景与真机不同构。
//
// 所以把真实截图固化成夹具，按文件名约定断言：
//   fixtures/panel-*.png  → **必须**被认出（含未解的真面板）
//   fixtures/plain-*.png  → **必须认不出来**（普通游戏画面、以及本地服务后台页）
// 命名即契约：以后往 fixtures/ 丢图不用改代码。
const FIX = `${SKILL_DIR}/fixtures`;
try {
  const names = (await fs.readdir(FIX)).filter((n) => n.endsWith(".png") && !n.includes(".solved")).sort();
  if (names.length) {
    console.log(`\n=== 真图回归：${FIX}（${names.length} 张夹具）===`);
    for (const n of names) {
      const p = `${FIX}/${n}`;
      const a = afk.analyze(pixels.decodePng(await fs.readFile(p)), { pixels });
      const want = n.startsWith("panel-");
      const got = !!a.found;
      const detail = `found=${got} reason=${a.reason || "-"}` +
        (a.panel ? ` panel=${JSON.stringify(a.panel)}` : "");
      ok(want === got, `${n} → ${want ? "必须认出" : "必须认不出"}`, detail);
    }
  }
} catch (err) {
  if (err?.code !== "ENOENT") console.log(`  夹具目录读取失败：${String(err?.message || err)}`);
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
