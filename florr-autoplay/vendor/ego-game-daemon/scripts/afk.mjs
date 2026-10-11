// ego-game-daemon / afk.mjs —— 反挂机检查（AFK Check）的识别与解除。
//
// 为什么单独一个模块：florr.io 的 AFK 检查不是"点一下就行"的弹窗，而是一道**图形题**：
//   ┌────────────────────────────┐
//   │ AFK Check                  │   ← 标题（白字，占上边约 1/5）
//   │ Drag the circle until end  │   ← 说明文字
//   │        ╭──────╮            │
//   │   ╭────╯      ╰──◯         │   ← 浅灰粗通道；一端是彩色圆点，另一端是圆圈
//   │   ●  ← 要按住它拖          │
//   └────────────────────────────┘
// 必须**按住鼠标把圆点沿通道拖到终点的圈里**。拖动由像素算出来（不是模型估坐标），
// 因为容差只有通道的宽度（几十像素），模型给的坐标根本不够准。
//
// 参考实现：GitHub 上的 Shiny-Ladybug/florr-auto-afk。它的思路是
//   YOLO 检测窗口/起终点 → YOLO 分割通道 → 改进 Dijkstra 找"最大间隙路径" → RDP 简化 → 按住鼠标拖过去。
// 我们**没有**它的 PyTorch 权重，也不需要：
//   · 检测窗口 —— 我们的截图就是浏览器视口，没有"桌面窗口标题"这回事，直接整屏找通道；
//   · 分割通道 —— 通道是"亮而低饱和"的粗带子，用 Otsu 在低饱和像素上自适应取阈值就能分出来，
//                 再用"厚度 + 长宽比"过滤掉标题文字、白色 UI 和玩家的花瓣；
//   · 找路径 —— 同一套思路照搬：距离变换 + 最大间隙路径（widest path），保证走在通道中轴上。
// 于是本模块只依赖 ego-browser-core 的像素几何，不需要任何模型文件。
//
// 它**做不了**什么也照实说：florr-auto-afk 自己承认解不了 "WORM-LIKE" 那类（通道细到几像素）。
// 那种情况这里会判 ok:false，交给上层去点绿色 Ready 重连。
//
// ⚠️ 风险提示（来自参考仓库的 CAUTION，必须让用户知道）：
//   M28（作者）会给玩家发**私信**。能解检查但不会回话的行为，可能被判定为脚本 -> BAN。
//   本模块只解图形检查，不碰聊天。

const CAL = 2;   // 厚度 = 最大间隙 × 2（距离变换给的是"到边界的距离"，也就是半宽）

const lum = (c) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
const sat = (c) => Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]);

/**
 * 局部对比掩码：挑出"比**周围**亮一个台阶"的像素（而不是"绝对够亮"）。
 *
 * 为什么不能用全局阈值（Otsu 也不行）：AFK 面板是**盖在实时游戏画面上的半透明板**，
 * 底色就是被调暗的游戏世界。而 florr 的地图里本来就有大片浅色地面（泥土小径），
 * 被调暗之后它的亮度和通道**重叠**，全局阈值必然把它一起圈进来 ——
 * 实测真实截图里就漏进了右上角一大片，解出来的"路径"直接从通道外斜穿过去。
 *
 * 通道的本质是"画在背景之上的一层亮带"（实测 ≈ 背景 +30% 白），所以正确判据是
 * **局部亮度差**。取两个尺度的窗口均值取较小的那个（= 更强的响应），
 * 于是"比窗口内其他像素亮"的带子无论宽窄都能被抓住，而"整片都亮"的区域响应为 0。
 *
 * @returns { mask, lum, m1 } 掩码 + 亮度场（后面判"暗标记"还要用）
 */
function localContrastMask(pixels, im, W, H, opts = {}) {
  const N = W * H;
  const delta = opts.delta ?? 15;
  const lumArr = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const cy = (i / W) | 0;
    const c = pixels.rgbAt(im, i - cy * W, cy);
    lumArr[i] = c ? lum(c) : 0;
  }
  const minWH = Math.min(W, H);
  const radii = [...new Set([Math.max(4, Math.round(minWH * 0.18)), Math.max(3, Math.round(minWH * 0.08))])];
  // 积分图求窗口均值（可分离，O(N)）
  const integ = (r) => {
    const iw = W + 1;
    const s = new Float64Array(iw * (H + 1));
    for (let y = 0; y < H; y++) {
      let row = 0;
      for (let x = 0; x < W; x++) {
        row += lumArr[y * W + x];
        s[(y + 1) * iw + (x + 1)] = s[y * iw + (x + 1)] + row;
      }
    }
    const mean = new Float32Array(N);
    for (let y = 0; y < H; y++) {
      const y0 = Math.max(0, y - r), y1 = Math.min(H - 1, y + r);
      for (let x = 0; x < W; x++) {
        const x0 = Math.max(0, x - r), x1 = Math.min(W - 1, x + r);
        const area = (x1 - x0 + 1) * (y1 - y0 + 1);
        const sum = s[(y1 + 1) * iw + (x1 + 1)] - s[y0 * iw + (x1 + 1)] - s[(y1 + 1) * iw + x0] + s[y0 * iw + x0];
        mean[y * W + x] = sum / area;
      }
    }
    return mean;
  };
  const means = radii.map(integ);
  const mask = new Uint8Array(N);
  let n = 0;
  for (let i = 0; i < N; i++) {
    if (lumArr[i] >= 240) continue;                 // 接近纯白 -> 是文字/UI，不是通道
    let m = Infinity;
    for (const mm of means) if (mm[i] < m) m = mm[i];
    if (lumArr[i] - m > delta) { mask[i] = 1; n++; }
  }
  return { mask, lum: lumArr, n };
}

/** 把通道里被包住的"洞"找出来（终点那个圆圈就是最大的洞）。 */
function findHoles(compMask, W, H, bbox, pixels) {
  const { x0, y0, x1, y1 } = bbox;
  // 往外扩 1 像素当"外圈"：连到外圈的补集是背景，没连上的才是洞
  const px0 = Math.max(0, x0 - 1), py0 = Math.max(0, y0 - 1);
  const px1 = Math.min(W - 1, x1 + 1), py1 = Math.min(H - 1, y1 + 1);
  const w = px1 - px0 + 1, h = py1 - py0 + 1;
  const inv = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      inv[y * w + x] = compMask[(py0 + y) * W + (px0 + x)] ? 0 : 1;
    }
  }
  const comps = pixels.labelComponents(inv, w, h, { connectivity: 4, minSize: 1 });
  const out = [];
  for (const c of comps) {
    if (c.x0 === 0 || c.y0 === 0 || c.x1 === w - 1 || c.y1 === h - 1) continue;  // 连到外圈 = 背景
    out.push({ n: c.n, cx: c.cx + px0, cy: c.cy + py0, x0: c.x0 + px0, y0: c.y0 + py0, x1: c.x1 + px0, y1: c.y1 + py0 });
  }
  return out.sort((a, b) => b.n - a.n);
}

/**
 * 看一眼截图里有没有 AFK 检查面板，有就把"从哪拖到哪"算出来。
 *
 * 外层只做一件事：**全屏那遍只用来找那颗圆球**，找到就用球锚一个小 ROI，再用近原生分辨率
 * 重算一遍（真正解题用第二遍的结果）。为什么非要这样，见下面两处注释：
 *   · 圆球在高倍降采样下形状会糊（factor=4 时只剩 9×9），但它有"圆度"这个极干净的特征；
 *   · 通道是"亮带"，在高倍降采样下会被**切碎成好几块**（实测实机截图里被切成两块），
 *     而裁成 ROI 到近原生分辨率后它是一整块 —— 真实面板的三张素材都验证过。
 * 所以两级各司其职：粗的那遍负责"有没有、球在哪"，细的那遍负责"通道怎么走"。
 *
 * @returns {found, ok, reason, start, end, path, corridorThickness, lenRatio, ...}
 *   found=false           画面里没有 AFK 面板（绝大多数步都是这个结果）
 *   found=true, ok=false  像是面板但解不出来（通道太细/找不到圆点）-> 上层走 Ready 兜底
 *   坐标一律是**原图像素**（内部降采样算完会乘回去）。
 */
export function analyze(img, opts = {}) {
  const out = {};
  const a = analyzeCore(img, opts, out);
  // 已经解出来了、或本来就是"在 ROI 里算"的、或没找到球 -> 不折腾
  if (a.ok || opts.box || opts.noBallRoi || !out.ballAt) return a;
  const box = ballBox(out.ballAt, img, opts);
  if (!box) return a;
  const b = analyzeCore(img, { ...opts, box, noBallRoi: true }, {});
  // 细的那遍失败就退回粗的那遍的结果（best effort，别把信息丢了）
  return b.ok ? { ...b, retried: "ballRoi", firstReason: a.reason, ballAt: out.ballAt } : a;
}

/**
 * 用圆球锚一个正方形 ROI：球在面板里，通道从球往外伸。
 *
 * 边长取 16×球直径 —— 这个系数是量出来的：实测面板里通道的跨度约是球直径的 5 倍
 * （球直径 ≈ 0.75×通道宽，通道长 ≈ 7×通道宽），再留一倍余量。球直径本身由半径峰值给出，
 * 所以换地图/换分辨率都不用改常数。上限取屏的 90%（超过就没意义了）。
 */
function ballBox(ball, img, opts) {
  const side = Math.max(120, Math.round(ball.dia * (opts.ballBoxK ?? 16)));
  const half = Math.min(side, Math.round(Math.min(img.width, img.height) * 0.9)) / 2;
  const x0 = Math.max(0, Math.round(ball.x - half)), y0 = Math.max(0, Math.round(ball.y - half));
  const x1 = Math.min(img.width, Math.round(ball.x + half)), y1 = Math.min(img.height, Math.round(ball.y + half));
  if (x1 - x0 < 40 || y1 - y0 < 40) return null;
  return [x0, y0, x1, y1];
}

// ---------------------------------------------------------------- 面板存在性闸门
//
// 参考实现（Shiny-Ladybug/florr-auto-afk）的流程是**两段式**：
//   ① 先检测"AFK 窗口 + 起点球 + 终点圈"（YOLO）—— 判定这一帧到底有没有面板；
//   ② 有，才去分割通道、找最大间隙路径、拖着走。
// 本模块当初移植时只搬了 ②，把 ① 省掉了，理由是"我们的截图就是浏览器视口、整屏找通道即可"。
// 这个省略在 2026-09-19 被证明是**误报的直接来源**：真机上一整轮 134 次"检测到面板"里，
// 抽样 12 帧**没有一帧含真面板**，全是普通游戏画面（亮绿草地 + 通道状浅色带）；
// 而"解开了 76 次"是空炮 —— 误报后乱拖一遍、复检发现本来就没面板 → 判成功。
//
// 所以这里把 ① 补回来，用两个**与界面语言无关**的证据（都是像素量，不需要模型/权重）：
//
//   · 证据 A「被拖的那个球真的被认出来了」= dot != null。
//     这是参考实现里 "start point" 的对应物，也是我们在真面板上唯一验证过的强特征
//     （实测 dot.circ=0.98、area=692）。今天那张误报帧 `dotCands=0, dot=null`，
//     因为它本来就没有球 —— 只有"看着像通道的浅色带"。
//
//   · 证据 B「画面被面板整体压暗了」= 亮饱和绿（草地）占比骤降。
//     AFK 面板是一层**全屏半透明遮罩** + 一张深色卡片，所以整屏都会暗下来：
//       真面板实测 greenFrac 0.0024~0.0108、darkFrac 0.12~0.73；
//       普通游戏画面 greenFrac 0.23~0.82（大片亮绿草地）、darkFrac 0.008~0.06。
//     两者相差 20 倍以上，阈值取 0.06 有很宽的余量。
//     为什么不用参考实现的 OCR 找 "AFK" 字样：中文客户端上标题是「挂机检测」，
//     英文才是 "AFK Check"（两张真面板截图都在 /tmp/florr-afk-ref）—— 搜 "AFK" 会漏。
//
//   · 证据 C「通道是细带而不是一大片」= 厚度落在合理区间。
//     误报里出现过 thickness=96/136 的"整片浅色区域"（真面板实测 36）。
//
// 判据失效的方向是**安全**的：漏判 → 当成没面板 → 面板真在时会掉线，由 clickReady 点绿按钮重进；
// 而误判 → 在游戏画面上乱拖一通，既浪费回合又可能点飞。所以宁可漏，不可误。
const _LUM = (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b;

function panelEvidence(im, W, H, extra = {}, opts = {}) {
  // ⚠️ 统计必须在一个**固定尺寸**的块平均图上做，不能直接吃 analyzeCore 传进来的工作图。
  //
  // 为什么（2026-09-19 踩到）：工作图的尺度 = 原图 / factor，而 factor 随视口变
  // （`ceil(max(w,h)/520)`，视口从 496x496 到 1910x842 都可能）。块平均会把"纯绿草地"的
  // 像素和旁边的杂色平均掉，于是 greenFrac 会随 factor 单调变小 —— 阈值就不再是阈值，
  // 而是"视口的函数"。实测后果：一张原分辨率 greenFrac=0.25（明显是正常游戏画面）的帧，
  // 在工作图上算出来 <0.06，被闸门放过去了。
  // 所以这里先统一归一化到 ~200px 宽再统计，阈值才对所有视口成立。
  const px = opts.pixels;
  const k = px ? Math.max(1, Math.round(W / 200)) : 1;
  const s = px && k > 1 ? px.downscale(im, k) : im;
  const d = s.data;
  const N = s.width * s.height;
  let green = 0, dark = 0;
  for (let i = 0; i < N; i++) {
    const r = d[i * 3], g = d[i * 3 + 1], b = d[i * 3 + 2];
    if (g > 150 && r < 120 && b < 140) green++;          // 亮饱和绿：草地
    if (_LUM(r, g, b) < 70) dark++;                      // 深色：被遮罩压暗
  }
  const greenFrac = green / N;
  const darkFrac = dark / N;
  const hasBall = !!extra.dot;
  // 「被压暗」用两个量一起判，缺一不可：
  //   · greenFrac：亮饱和绿（草地）占比骤降 —— 面板遮罩把草地压暗了；
  //   · darkFrac ：深色像素占比明显升高 —— 遮罩本身贡献的暗部。
  // 只用 greenFrac 不够：深色地形（石头地/夜间）本来就没多少绿，会混过去；
  // 只用 darkFrac 也不够：暗色地形一样能让它升高。两个一起用，实测能分开：
  //   真面板 darkFrac 0.196~0.735、greenFrac 0.001~0.035；
  //   被挡掉的 16 帧 darkFrac 0.047~0.132、greenFrac 0.19~0.82。
  const dimmed = darkFrac >= (opts.panelDarkMin ?? 0.15) && greenFrac < (opts.panelGreenMax ?? 0.06);

  // 证据 B′「那颗球坐在一块**又暗又不绿**的底板里」（2026-09-22 加，见下面 why 的注释）。
  // 只统计球周围一小块（边长 ≈ 0.14×短边），坐标用的是**工作图**尺度（和 extra.dot 同一套）。
  let localDark = null, localGreen = null;
  if (extra.dot && extra.dot.cx != null) {
    const imd = im.data;
    const half = Math.max(6, Math.round(0.07 * Math.min(W, H)));
    const cx = Math.round(extra.dot.cx), cy = Math.round(extra.dot.cy);
    let n = 0, ld = 0, lg = 0;
    for (let y = Math.max(0, cy - half); y <= Math.min(H - 1, cy + half); y++) {
      for (let x = Math.max(0, cx - half); x <= Math.min(W - 1, cx + half); x++) {
        const i = (y * W + x) * 3;
        const r = imd[i], g = imd[i + 1], b = imd[i + 2];
        n++;
        if (_LUM(r, g, b) < 70) ld++;
        if (g > 150 && r < 120 && b < 140) lg++;
      }
    }
    localDark = ld / Math.max(n, 1);
    localGreen = lg / Math.max(n, 1);
  }
  const onCard = localDark != null
    && localDark >= (opts.panelLocalDarkMin ?? 0.45)
    && localGreen <= (opts.panelLocalGreenMax ?? 0.15)
    // 还得**明显比整屏暗**：否则一片暗色地形（本来就不绿）就能把它顶上来
    && localDark >= Math.max(0.45, darkFrac * (opts.panelLocalDarkK ?? 3));

  const th = extra.thicknessPx;
  const thicknessOk = th == null || (th >= (opts.panelThMin ?? 6) && th <= (opts.panelThMax ?? 80));
  // ⚠️ 为什么改成 `dimmed || onCard`（2026-09-22）：florr 的挂机检测**改版了** ——
  // 不再是"全屏半透明遮罩 + 深色卡片"，而是**一张直接盖在草地上的卡片**，画面整体一点没暗。
  // 实测那 6 帧：全屏 darkFrac 0.049~0.05、greenFrac 0.35~0.67 —— 完全落在"正常游戏画面"
  // 那一档，于是只认"整屏被压暗"的老判据把真面板 **100% 漏掉**（`ball=true, th=39` 却
  // 全部 `not_dimmed`），机器人被踢回标题页、白丢一局。
  // 新证据不看整屏、只看球周围那一小片：真面板上球是画在卡片里的，实测 ±60px 内
  // dark=0.75 / green=0.00（同帧全屏 dark=0.06 / green=0.39~0.68）。
  // 判据仍然是**放宽**（多一条 OR），老的真面板（整屏压暗）照旧放行，不会把已验证的行为改坏。
  const why = !hasBall ? "no_ball" : !(dimmed || onCard) ? "not_dimmed" : !thicknessOk ? "thickness_out_of_range" : null;
  return {
    ok: !why, why, greenFrac: +greenFrac.toFixed(4), darkFrac: +darkFrac.toFixed(3),
    sampleW: s.width, hasBall, thickness: th ?? null,
    dotCirc: extra.dot ? extra.dot.circ : null,
    localDark: localDark == null ? null : +localDark.toFixed(3),
    localGreen: localGreen == null ? null : +localGreen.toFixed(3),
    onCard: !!onCard, dimmed: !!dimmed,
  };
}

function analyzeCore(img, opts = {}, out = null) {
  const pixels = opts.pixels;
  if (!pixels) throw new Error("analyze 需要 opts.pixels（ego-browser-core/pixels.mjs）");

  // ROI：模型说"面板在这一块"时只算这一块。
  // 这一步很关键 —— 全屏找通道在**真实游戏画面上会认错**（实测：天赋树那些连线又粗又长，
  // 评分比真的通道还高），而 AFK 面板本身只有一两百像素宽，全屏降采样后通道只剩几像素，
  // 连终点的圆圈都糊掉了。裁出 ROI + 原分辨率分析，两个问题一起解决。
  const roi = opts.box
    ? [Math.max(0, Math.floor(opts.box[0])), Math.max(0, Math.floor(opts.box[1])),
       Math.min(img.width, Math.ceil(opts.box[2])), Math.min(img.height, Math.ceil(opts.box[3]))]
    : null;
  const src = roi && roi[2] - roi[0] > 8 && roi[3] - roi[1] > 8 ? pixels.crop(img, roi, 1) : img;
  const offX = roi && src !== img ? roi[0] : 0;
  const offY = roi && src !== img ? roi[1] : 0;

  // 降采样到 ~520px 宽再算：连通域/距离变换/寻路都是 O(像素数)，这一步省掉一个数量级，
  // 而通道有几十像素宽，缩 3~4 倍后仍有十几像素，够算中轴。
  const factor = opts.factor ?? Math.max(1, Math.ceil(Math.max(src.width, src.height) / 520));
  const im = factor > 1 ? pixels.downscale(src, factor) : src;
  const W = im.width, H = im.height, N = W * H;
  // 回原图坐标：工作坐标 × factor + ROI 偏移
  const OX = offX, OY = offY;
  let bestIdx = -1;
  let cmask = null;
  let dbgState = null;
  // 注意 bestIdx/cmask 是在下面才算出来的，mkDbg 要用**调用时**的值（对象字面量会当场拷贝，所以在这里拼）
  const mkDbg = () => (opts.withMask
    ? (dbgState ? { ...dbgState, bestIdx, cmask } : { mask: null, labels: null, cmask: null, bestIdx: -1, w: 0, h: 0, factor, comps: [] })
    : null);
  const fail = (reason, extra) => ({ found: false, ok: false, reason, factor, ...extra, dbg: mkDbg() });

  // ---- 1) 通道掩码：局部的"亮带"（见 localContrastMask 里的解释）----
  const { mask, lum: lumArr, n: maskPx } = localContrastMask(pixels, im, W, H, opts);
  if (maskPx < N * 0.004) return fail("no_band", { delta: opts.delta ?? 15 });

  const dist = pixels.distanceTransform(mask, W, H);
  const comps = pixels.labelComponents(mask, W, H, {
    connectivity: 8,
    minSize: Math.max(60, Math.round(N * 0.002)),
    withLabels: true,
  });
  const labels = comps.labels;
  for (const c of comps) c.maxClear = 0;
  for (let i = 0; i < N; i++) {
    const l = labels[i];
    if (l >= 0) { const d = dist[i]; if (d > comps[l].maxClear) comps[l].maxClear = d; }
  }
  // 调试快照：**失败路径也要能拿到**（不然只能靠猜为什么没认出来）
  // ox/oy 是这次分析用的 ROI 偏移（外层可能只裁了面板那一块），坐标换算要靠它。
  dbgState = { mask, labels, w: W, h: H, factor, ox: OX, oy: OY,
    comps: comps.map((c) => ({ n: c.n, maxClear: +c.maxClear.toFixed(2), x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1 })) };

  // ---- 2) 挑"通道"：够厚、够长、够大但不占满屏 ----
  // 厚度判据 = 距离变换峰值（半宽）：文字笔画、细线过不了。
  // 长度判据 = 面积 / 厚度² ≈ 长宽比：圆形（花瓣、圆形按钮）只有 0.79，长通道能到 10 以上。
  // 面积上限 = 屏的 20%：整片沙地/白色 UI 底板虽然又厚又低饱和，但不会是"一条带子"。
  // 排序用 **面积 × 厚度**（"带子的体量"），不用 面积 × 长宽比：
  //   实测真实截图里，面板那圈**细亮边框**面积不小、长宽比还更大，按长宽比排它会盖过真正的通道。
  //
  // 长宽比门限分两档，因为"全屏找"和"在模型给的 ROI 里找"风险完全不同：
  //   · ROI 内：面板里的通道可能**又短又粗**（实测游戏内那道只有 3.7），门限放到 2.2；
  //   · 全屏：宽容度必须收紧到 3.5，否则天赋树连线那类结构会被当成通道。
  const thicknessMin = opts.thicknessMin ?? Math.max(3.5, 0.012 * Math.min(W, H));
  const elongMin = opts.elongMin ?? (roi ? 2.2 : 3.5);

  // ---- 2a) 先筛"起手圆点"的候选（判据不依赖通道宽度）----
  // 为什么要把它提到挑通道**之前**："亮带"这种形状在真实游戏画面里满地都是 ——
  // 实测 1910×842 的实机截图里，天赋树那张红色大底板的得分（面积×厚度）比真的通道高 6 倍，
  // 于是先挑通道的写法会把整块底板当成通道，真面板就在旁边却不选。
  // 而"圆球"要独特得多 —— 它是这个任务里**最可信**的特征。所以改成：先找圆点候选，
  // 再要求"通道必须和某个圆点贴在一起"（互证），两者一起才认。
  //
  // 圆度用 **面积 / (π·最大内切半径²)**，不用外接矩形的实心度。实测（见下）：
  //   真圆球 0.93~1.11（任何倍率、任何素材都稳），而花瓣 7.15、球状图标 4.4~8.8、
  //   工具条方块 4.1~6.4 —— 差了一个数量级，门限 [0.80, 1.30] 分得极干净。
  //   为什么实心度不行：它按**外接矩形**归一，形状越"方"越吃亏被低估；
  //   而这个指标按**内切圆**归一，正好抓住"是不是一个圆盘"。
  //
  // 圆点还要在**更细的一档**上找（dotF 只有 factor 的一半）：实测 1910×842 降 4 倍后
  // 圆球只剩 9×9 像素，实心度从 0.78 掉到 0.68、圆度也开始飘 —— 形状在这个尺度已经糊了。
  // 通道几何不怕粗（它是几十像素宽的带子），圆点怕，所以两者用不同的倍率。
  const dotF = Math.max(1, Math.ceil(factor / 2));
  const dotSrc = dotF > 1 ? pixels.downscale(src, dotF) : src;
  const dW = dotSrc.width, dH = dotSrc.height, dN = dW * dH;
  const { mask: dotMask } = pixels.toMask(dotSrc, (c) => sat(c) > 70 && lum(c) > 70);
  const dotComps = pixels.labelComponents(dotMask, dW, dH, {
    connectivity: 8,
    minSize: Math.max(12, Math.round(dN * 0.0004)),
    withLabels: true,
  });
  const dDist = pixels.distanceTransform(dotMask, dW, dH);      // 圆点内为 0，外面是到圆点的距离
  const dLabels = dotComps.labels;
  const KW = dotF / factor;                                     // 圆点帧像素 -> 工作帧像素 的缩放比（≤1）
  const dotAreaCap = N * (opts.dotAreaCap ?? 0.03);             // 圆点不会占屏 3% 以上（那是 UI 底板）
  const dotCands = [];
  for (let ci = 0; ci < dotComps.length; ci++) {
    const d = dotComps[ci];
    const bw = d.x1 - d.x0 + 1, bh = d.y1 - d.y0 + 1;
    let maxR = 0;
    for (let y = d.y0; y <= d.y1; y++) {
      for (let x = d.x0; x <= d.x1; x++) {
        const i = y * dW + x;
        if (dLabels[i] === ci && dDist[i] > maxR) maxR = dDist[i];
      }
    }
    if (maxR <= 0) continue;
    const circ = d.n / (Math.PI * maxR * maxR);
    if (circ < (opts.dotCircMin ?? 0.80)) continue;
    if (circ > (opts.dotCircMax ?? 1.30)) continue;
    if (Math.max(bw, bh) > Math.min(bw, bh) * 1.6) continue;    // 圆点近似各向同性
    const nWork = d.n * KW * KW;
    if (nWork > dotAreaCap) continue;
    dotCands.push({ idx: ci, nWork, circ: +circ.toFixed(2), maxR, d, cx: d.cx * KW, cy: d.cy * KW });
  }
  // 只留"最圆的"少数几个：每个都要算一张距离场。门限很严，实测一屏只筛出 1~2 个，
  // 所以这里的排序基本不影响结果，留着是为了防病态输入把 CPU 吃掉。
  dotCands.sort((a, b) => (b.circ >= 1 ? 2 - b.circ : b.circ) - (a.circ >= 1 ? 2 - a.circ : a.circ) || (b.nWork - a.nWork));
  const topDots = dotCands.slice(0, opts.maxDots ?? 8);
  // 把"球在哪"透出给外层：外层用它锚一个 ROI 到近原生分辨率重算一遍（见 analyze 的注释）。
  // 这里先用"最像圆的那个"当锚，后面若挑到了"真跟通道贴住的球"，会把它换成更可信的那个。
  if (out && topDots.length) {
    const d0 = topDots[0];
    out.ballAt = { x: Math.round(d0.cx * factor) + OX, y: Math.round(d0.cy * factor) + OY, dia: Math.round(2 * d0.maxR * dotF) };
  }

  // 对每个候选圆点：把它映射到工作帧 -> 一张"到该圆点的距离场" -> 一次 O(N) 统计出
  // **每个连通域**离它多远。于是"哪个通道贴着哪个圆点、贴得多紧"全都算出来了。
  const dotAttach = [];
  for (const d of topDots) {
    const dm = new Uint8Array(N);
    let cnt = 0;
    for (let y = d.d.y0; y <= d.d.y1; y++) {
      for (let x = d.d.x0; x <= d.d.x1; x++) {
        if (dLabels[y * dW + x] !== d.idx) continue;
        const wx = Math.min(W - 1, Math.floor(x * KW)), wy = Math.min(H - 1, Math.floor(y * KW));
        dm[wy * W + wx] = 1; cnt++;
      }
    }
    if (!cnt) continue;
    // 注意 distanceTransform 的语义：**掩码内**像素到"掩码外"最近像素的距离。
    // 我们要的是"任意像素到圆点的距离"，所以传**补集**进去（不然背景全是 0，每个连通域都算成贴着圆点）。
    const inv = new Uint8Array(N);
    for (let i = 0; i < N; i++) inv[i] = dm[i] ? 0 : 1;
    const f = pixels.distanceTransform(inv, W, H);      // 圆点内 0，外面是到圆点的距离
    const gap = new Float32Array(comps.length).fill(1 << 30);
    for (let i = 0; i < N; i++) {
      const l = labels[i];
      if (l >= 0 && f[i] < gap[l]) gap[l] = f[i];
    }
    dotAttach.push({ dot: d, gap });
  }

  // ---- 2b) 挑"通道"：够厚、够长、够大但不占满屏；并且**优先**能跟圆点互证的那些 ----
  // 厚度判据 = 距离变换峰值（半宽）：文字笔画、细线过不了。
  // 长度判据 = 面积 / 厚度² ≈ 长宽比：圆形（花瓣、圆形按钮）只有 0.79，长通道能到 10 以上。
  // 排序用 **面积 × 厚度**（"带子的体量"），不用 面积 × 长宽比：
  //   实测真实截图里，面板那圈**细亮边框**面积不小、长宽比还更大，按长宽比排它会盖过真正的通道。
  //
  // 长宽比门限分两档，因为"全屏找"和"在模型给的 ROI 里找"风险完全不同：
  //   · ROI 内：面板里的通道可能**又短又粗**（实测游戏内那道只有 3.7），门限放到 2.2；
  //   · 全屏：宽容度必须收紧到 3.5，否则天赋树连线那类结构会被当成通道。
  let best = null, bestScore = 0, bestAtt = null;        // 有圆点互证的通道
  let plain = null, plainScore = 0, plainIdx = -1;       // 只是"像通道"（ROI 模式下的兜底）
  comps.forEach((c, idx) => {
    if (c.maxClear < thicknessMin) return;
    if (c.n > N * (opts.areaCap ?? 0.45)) return;
    const th = c.maxClear * CAL;
    const elong = c.n / (th * th);
    if (elong < elongMin) return;
    // 排除"贴满整屏、又只有几像素厚"的框线（面板外沿、截图边）
    const cbw = c.x1 - c.x0 + 1, cbh = c.y1 - c.y0 + 1;
    if (cbw > W * 0.95 && cbh > H * 0.95 && th < Math.min(W, H) * 0.06) return;
    const score = c.n * c.maxClear;
    // 跟某个圆点候选贴得住吗？贴住的取"最近的那个"
    let att = null;
    for (const a of dotAttach) {
      const g = a.gap[idx];
      if (g <= th * 0.9 + 4 && (!att || g < att.g)) att = { dot: a.dot, g };
    }
    if (att) { if (score > bestScore) { bestScore = score; best = c; bestIdx = idx; bestAtt = att; } }
    else if (score > plainScore) { plainScore = score; plain = c; plainIdx = idx; }
  });
  if (!best) {
    // 没有"圆点+通道"的组合。在 ROI 里可以退回"只是像通道"（ROI 本身已经是可信来源给的），
    // 全屏则**直接不认** —— 单独一条亮带在实机画面里满地都是，认了就会乱拖鼠标。
    if (roi || opts.requireDot === false) { best = plain; bestIdx = plainIdx; }
    else {
      return { found: false, ok: false, reason: "no_dot_corridor", factor, comps: comps.length,
        dotCands: dotCands.length, maskPx, dbg: mkDbg() };
    }
  }
  if (!best) {
    return { found: false, ok: false, reason: "no_corridor", factor, comps: comps.length,
      dotCands: dotCands.length, maskPx, dbg: mkDbg() };
  }
  if (dbgState) {
    dbgState.dotF = dotF;
    dbgState.KW = +KW.toFixed(3);
    dbgState.dots = topDots.map((d) => ({ cx: Math.round(d.cx), cy: Math.round(d.cy), n: Math.round(d.nWork), circ: d.circ }));
    dbgState.pick = { bestIdx, attached: !!bestAtt, attachGap: bestAtt ? +bestAtt.g.toFixed(1) : null, plainIdx };
  }
  // 挑到"真跟通道贴住的球"了 -> 用它当锚（比"最像圆的"更可信）
  if (out && bestAtt) {
    out.ballAt = { x: Math.round(bestAtt.dot.cx * factor) + OX, y: Math.round(bestAtt.dot.cy * factor) + OY, dia: Math.round(2 * bestAtt.dot.maxR * dotF) };
  }

  const thickness = best.maxClear * CAL;            // 通道宽度（工作坐标）
  cmask = new Uint8Array(N);
  const outside = new Uint8Array(N);
  let mnx = W, mxx = -1, mny = H, mxy = -1;
  let lumSum = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (labels[i] === bestIdx) {
        cmask[i] = 1;
        lumSum += lumArr[i];
        if (x < mnx) mnx = x;
        if (x > mxx) mxx = x;
        if (y < mny) mny = y;
        if (y > mxy) mxy = y;
      } else {
        outside[i] = 1;
      }
    }
  }
  const corridorLum = lumSum / Math.max(1, best.n);   // 通道自身亮度（后面判"暗标记"的参照）
  const bbox = { x0: mnx, y0: mny, x1: mxx, y1: mxy };
  const bw = mxx - mnx + 1, bh = mxy - mny + 1;
  // 只挡"几像素的小斑点"。门限**必须松**：实机 1910×842 的截图里，真面板只是屏幕中间
  // 一小块（通道 bbox 连屏宽的 8% 都不到），全屏尺度下端点的圆圈也就几十像素。
  // 挡"不是通道"的活早就不靠这个门限了（靠圆点互证 + 长宽比），所以这里只留个下限。
  if (bw < W * 0.08 && bh < H * 0.08) return fail("corridor_too_small", { factor, thickness });

  const cdist = pixels.distanceTransform(cmask, W, H);
  const outDist = pixels.distanceTransform(outside, W, H);   // 外部像素到通道的距离（用来判"紧挨着"）

  // ---- 3) 先定通道的**两个几何端头**（纯几何，完全不看颜色）----
  // 双扫法：从任意通道像素扫到最远点 A，再从 A 扫到最远点 B；A/B 就是这条通道在测地
  // 意义下的两端（"一条带子的两端互相最远"）。
  //
  // 为什么把这一步提到最前面：早先是"先用彩色圆点定起点、再扫出终点"的写法，在真实面板上
  // 翻过车 —— 场上一朵花（饱和度/实心度都够）被当成了圆点，起点于是被定到通道的反方向那头，
  // 整条拖动路径直接反了。几何端点不依赖任何颜色，是这个任务里唯一稳的锚。
  // 彩色圆点降级为"只回答哪头是起点"，永远不许它改终点。
  const idxOf = (p) => p.y * W + p.x;
  const endA = pixels.geodesicFarthest(cmask, W, H, best.seed);
  if (!endA) return { found: true, ok: false, reason: "no_far_point", factor, thickness, dbg: mkDbg() };
  const endB = pixels.geodesicFarthest(cmask, W, H, idxOf(endA));
  // 测地跨度 ≈ 通道有多长（沿通道走的步数，比面积/宽度更实在）
  const trace = endB ? endB.dist : endA.dist;
  if (trace < thickness * 3) {
    return { found: false, ok: false, reason: "corridor_too_short", factor, thickness, trace, need: Math.round(thickness * 3), dbg: mkDbg() };
  }
  // 退化：两端几乎重合（通道又短又粗，"宽 > 长"），没有可拖的方向。
  if (trace < thickness * 1.5) {
    return { found: false, ok: false, reason: "corridor_degenerate", factor, thickness, trace, dbg: mkDbg() };
  }

  // ---- 4) 端点判据 A：终点标记（通道里的洞 / 端头附近的暗环）----
  // 这两个判据都不依赖颜色，可以分别对 A、B 两头各算一次，于是"哪头是终点"变成了
  // 一个两头对称的比较，而不是"先假定一头"。
  const holes = findHoles(cmask, W, H, bbox, pixels);
  // 全屏模式下再加一道便宜的保险：真面板的通道里只会有 1~2 个洞（终点圆圈）。
  // 实测误报那张（天赋树底板）有 21 个洞 —— 这种"满是洞的碎片带"根本不是通道。
  if (!roi && holes.length > (opts.maxHoles ?? 10)) {
    return fail("too_many_holes", { factor, thickness, holes: holes.length, dotCands: dotCands.length });
  }
  const holeMax = Math.round(best.n * 0.3);
  const holeNear = (ex, ey) => holes.find((h) =>
    h.n <= holeMax
    && h.n >= Math.max(4, thickness * 0.4)
    && Math.hypot(h.cx - ex, h.cy - ey) <= thickness * 3.5 + 6) || null;

  // 洞没形成时的退路：终点那个圆圈比通道还宽、探出边了，掩码上就只剩一个缺口而没有洞。
  // 这时在端头附近找一小块**暗而低饱和**的圆环，用它的重心当终点 ——
  // 通道端头除了这个标记不会再有别的暗东西，所以这个窗口很小、判据也很紧。
  const darkNear = (ex, ey) => {
    const R = Math.ceil(thickness * 2.5 + 4);
    const wx0 = Math.max(0, ex - R), wy0 = Math.max(0, ey - R);
    const wx1 = Math.min(W - 1, ex + R), wy1 = Math.min(H - 1, ey + R);
    // "暗"的判据跟着通道自身亮度走（corridorLum × 0.62），不写死 110 ——
    // 换张地图/换个主题，通道和标记的整体亮度都会变。
    const darkThr = corridorLum * 0.62;
    const sub = pixels.toMask(im, (c, x, y) => lumArr[y * W + x] < darkThr && sat(c) < 70, [wx0, wy0, wx1 + 1, wy1 + 1]);
    const darkBlobs = pixels.labelComponents(sub.mask, sub.w, sub.h, { connectivity: 8, minSize: Math.max(6, Math.round(thickness * thickness * 0.05)) });
    for (const d of darkBlobs) {
      const w = d.x1 - d.x0 + 1, h = d.y1 - d.y0 + 1;
      if (w > thickness * 3.5 || h > thickness * 3.5) continue;              // 面板黑框那一类长条
      if (d.n / (w * h) < 0.25) continue;                                    // 太散 -> 不是标记
      if (d.n > thickness * thickness * 1.6) continue;                       // 太大 -> 不是标记
      return { x: d.cx + sub.x0, y: d.cy + sub.y0 };
    }
    return null;
  };
  const markAt = (e) => {
    const h = holeNear(e.x, e.y);
    if (h) return { x: h.cx, y: h.cy, from: "hole" };
    const d = darkNear(e.x, e.y);
    if (d) return { x: d.x, y: d.y, from: "nearDark" };
    return null;
  };
  const markA = markAt(endA), markB = markAt(endB);

  // ---- 5) 起手圆点：取 2a/2b 互证出来的那个（它只用来回答"哪头是起点"）----
  // 为什么不按调色板匹配（参考实现那样）：圆点颜色会变（实测官方截图里是 #23D084，
  // 不在它列的那 8 个稀有度色里），而"实心圆斑 + 压在通道端头上"这个组合才是稳定特征。
  //
  // 这里再用**依赖通道宽度**的两条尺度自洽判据复核一遍（2a 里算不了，那时还不知道通道多宽）：
  //   · 圆点中心到通道的最近距离 ≤ 0.8×通道宽 + 4 —— 圆点必须压在通道上/紧贴通道；
  //   · 圆点面积 / 通道宽² ∈ [0.30, 3.2]        —— 圆球直径和通道宽度是同一量级
  //     （实测真面板那颗球略小于通道宽：直径 ≈ 0.75×通道宽 -> 比值 ≈ 0.44，所以下界放到 0.30）。
  let dot = null;
  if (bestAtt) {
    const dcx = Math.round(bestAtt.dot.cx), dcy = Math.round(bestAtt.dot.cy);
    const gap = outDist[Math.min(H - 1, Math.max(0, dcy)) * W + Math.min(W - 1, Math.max(0, dcx))];
    const areaRatio = bestAtt.dot.nWork / Math.max(1, thickness * thickness);
    if (gap <= thickness * 0.8 + 4 && areaRatio >= 0.30 && areaRatio <= 3.2) {
      dot = { cx: dcx, cy: dcy, n: bestAtt.dot.nWork, circ: bestAtt.dot.circ, gap, areaRatio: +areaRatio.toFixed(2) };
      dot.end = Math.hypot(dot.cx - endA.x, dot.cy - endA.y) <= Math.hypot(dot.cx - endB.x, dot.cy - endB.y) ? "A" : "B";
    }
  }

  // ---- 6) 定起点/终点 ----
  // 优先级：圆点（明确的"手要按的地方"）> 终点标记 > 几何默认。
  // 注意 markA/markB 可能是**同一个错觉**：圆点若在通道掩码上挖了个洞，起点那头也会
  // 被算出一个"洞"，所以圆点存在时，终点只能从**另一头**的标记里取。
  let startEnd, end, endFrom;
  if (dot) {
    startEnd = dot.end === "A" ? endA : endB;
    const farEnd = dot.end === "A" ? "B" : "A";
    const m = farEnd === "A" ? markA : markB;
    end = m ? { x: m.x, y: m.y } : { x: (farEnd === "A" ? endA : endB).x, y: (farEnd === "A" ? endA : endB).y };
    endFrom = m ? m.from : "far";
  } else if (markA && !markB) {
    startEnd = endB; end = { x: markA.x, y: markA.y }; endFrom = markA.from;
  } else if (markB && !markA) {
    startEnd = endA; end = { x: markB.x, y: markB.y }; endFrom = markB.from;
  } else {
    // 两个标记都有（或都没有）：无法用标记分辨 → 用圆点已经排除，这里退回几何默认 A→B。
    startEnd = endA; end = { x: endB.x, y: endB.y }; endFrom = "far";
  }

  // 鼠标要按在圆点上（有圆点就用圆心，否则用通道端头）；寻路始终从**通道端头**起，
  // 这样折线一定覆盖整条通道，按下点又在手上。
  const startSeed = idxOf(startEnd);
  const startPx = dot ? [dot.cx, dot.cy] : [startEnd.x, startEnd.y];

  // ---- 7) 路径：最大间隙（中轴）→ 简化 → 往终点外多推一点 ----
  const raw = pixels.widestPath(cmask, cdist, W, H, [startSeed % W, (startSeed / W) | 0], [end.x, end.y]);
  if (!raw || raw.length < 3) return { found: true, ok: false, reason: "no_path", factor, thickness, dbg: mkDbg() };
  const eps = opts.rdpEps ?? Math.max(1.2, thickness * 0.25);
  const line = pixels.rdp(raw, eps);
  // 终点最后一段：指针要一直推到**圆环中心**（end 就是洞心）。
  // 为什么不能停在路径最后一点：那是"离洞心最近的那块通道"，离洞心还有一段
  //   （实测 11px），指针停在那儿，球就停在圈外。
  // 为什么也不能推过头：参考实现有个 extendLength（默认 30px）是"指针领先球一点"的意思，
  //   可实测按 1.2×通道宽推，指针会落到洞心外 25px（圈内半径才 11px）——那是把球拖出圈了。
  // 所以：认准了圆环（endFrom=hole）就直接把指针终点设在洞心，不早不晚；
  //       终点只是猜的（暗环/最远点）才沿最后一段多推 0.3 个通道宽，赌"球跟手有延迟"。
  const a = line[line.length - 2], b = line[line.length - 1];
  const dd = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  if (endFrom === "hole") {
    line.push([Math.round(end.x), Math.round(end.y)]);
  } else {
    const ext = thickness * (opts.extendLenK ?? 0.3);
    line.push([Math.round(b[0] + ((b[0] - a[0]) / dd) * ext), Math.round(b[1] + ((b[1] - a[1]) / dd) * ext)]);
  }
  line.unshift([Math.round(startPx[0]), Math.round(startPx[1])]);   // 起点用圆点重心


  const px = (p) => [Math.round(p[0] * factor) + OX, Math.round(p[1] * factor) + OY];
  const pathPx = line.map(px);
  let lenPx = 0;
  for (let i = 1; i < pathPx.length; i++) lenPx += Math.hypot(pathPx[i][0] - pathPx[i - 1][0], pathPx[i][1] - pathPx[i - 1][1]);
  const thicknessPx = thickness * factor;
  // ★ 参考实现的第 ① 段（"这一帧到底有没有面板"）在这里补回来 —— 见 panelEvidence 的长注释。
  //   放在**几何都算完之后**：闸门要用的 dot/厚度正好已经有了，不必为了判定多跑一遍像素。
  const panel = opts.panelGate === false
    ? { ok: true, why: null, skipped: true }
    : panelEvidence(im, W, H, { dot, thicknessPx: Math.round(thicknessPx) }, opts);
  if (!panel.ok) return fail(`no_panel_evidence:${panel.why}`, { panel, dot, holes: holes.length, thickness: Math.round(thicknessPx) });
  return {
    found: true, ok: true, reason: "ok", factor, delta: opts.delta ?? 15,
    panel,
    corridor: { x0: bbox.x0 * factor, y0: bbox.y0 * factor, x1: bbox.x1 * factor, y1: bbox.y1 * factor },
    corridorArea: best.n * factor * factor,
    corridorThickness: Math.round(thicknessPx),
    traceWork: trace,
    holes: holes.length,
    dotCands: dotCands.length,
    dot: dot ? { area: Math.round(dot.n * factor * factor), gap: +(dot.gap * factor).toFixed(1), circ: dot.circ, areaRatio: dot.areaRatio, end: dot.end } : null,
    // 两头的终点标记证据（洞/暗环）：null 表示那头没有标记
    markEnds: { A: markA ? markA.from : null, B: markB ? markB.from : null },
    start: px(startPx),
    end: px([end.x, end.y]),
    endFrom,
    path: pathPx,
    pathLen: Math.round(lenPx),
    dbg: mkDbg(),
    // 难度 ≈ 长度/宽度（参考仓库 difficulty 公式的主项，越大越难拖）
    lenRatio: +(lenPx / Math.max(1, thicknessPx)).toFixed(1),
  };
}

/**
 * 每步用的"到底有没有 AFK 面板"判定。
 *
 * 为什么不用模型判：面板有**时限**，多等一次模型（1~3 秒）可能就来不及；
 * 而且随机拖动是有代价的（模型若误判成 ingame，就会对着面板按住左键乱打）。
 * 这里连拍两张（间隔 ~140ms）都要算出**同一条通道、同一对端点**才认 ——
 * 游戏画面在动，误命中很难连续两帧都稳定复现，所以这个双帧确认把误报压得很低。
 *
 * @returns {found, ok, analysis, frames, ms}
 */
export async function detectStable(page, core, pixels, opts = {}) {
  const fs = await import("node:fs/promises");
  const t0 = Date.now();
  const key = opts.key || "florr";
  const shots = [];
  for (let i = 0; i < (opts.frames ?? 2); i++) {
    const s = i === 0 && opts.screenshot ? { screenshot: opts.screenshot } : await core.shot(page, key, `afk-d${i}`);
    const img = pixels.decodePng(await fs.readFile(s.screenshot));
    const vp = await core.viewport(page);
    const a = analyze(img, { pixels, factor: opts.factor });
    shots.push({ a, vp, shot: s.screenshot });
    if (i === 0 && !a.found) return { found: false, ok: false, analysis: a, frames: 1, ms: Date.now() - t0, shot: s.screenshot };
    if (i < (opts.frames ?? 2) - 1) await page.waitForTimeout(opts.gapMs ?? 140);
  }
  const [f1, f2] = shots;
  if (!f1.a.found || !f2.a.found) return { found: false, ok: false, analysis: f2.a, frames: 2, ms: Date.now() - t0 };
  if (!f1.a.ok || !f2.a.ok) {
    // 两次都"像面板"但至少一次解不出来 -> 认面板，交给 solve（它内部会再判一次）
    return { found: true, ok: false, analysis: f2.a.ok ? f2.a : f1.a, frames: 2, ms: Date.now() - t0, shot: shots[1].shot };
  }
  // 双帧一致性：起点/终点不能飘（面板是静态的，通道不会挪）
  const tol = Math.max(6, f1.a.corridorThickness * 0.5);
  const drift = Math.max(
    Math.hypot(f1.a.start[0] - f2.a.start[0], f1.a.start[1] - f2.a.start[1]),
    Math.hypot(f1.a.end[0] - f2.a.end[0], f1.a.end[1] - f2.a.end[1]),
  );
  if (drift > tol) return { found: false, ok: false, analysis: f2.a, frames: 2, drift, ms: Date.now() - t0 };
  return { found: true, ok: true, analysis: f2.a, frames: 2, drift, ms: Date.now() - t0, shot: shots[1].shot };
}

/**
 * 找绿色的「Ready」按钮（AFK 检查失败/被踢下线后出现，点它重新进服）。
 *
 * 刻意**不用模板匹配**：参考仓库带了一张 Ready.PNG，但那是 Windows 上截的，
 * 我们的截图来自浏览器、缩放完全不同，模板匹配的尺度窗口很难覆盖。
 * 改成结构判据：高饱和的绿块 + 按钮形状（宽高比 1.6~5.5）+ 够大 + 够实心。
 */
export function locateReady(img, opts = {}) {
  const pixels = opts.pixels;
  const factor = opts.factor ?? Math.max(1, Math.ceil(Math.max(img.width, img.height) / 520));
  const im = factor > 1 ? pixels.downscale(img, factor) : img;
  const W = im.width, H = im.height, N = W * H;
  const { mask } = pixels.toMask(im, (c) => {
    if (sat(c) < 55) return false;
    if (lum(c) < 90) return false;
    return c[1] > c[0] + 18 && c[1] > c[2] + 12;   // 绿占优（florr 的按钮是 #7EEF6D 一类）
  });
  const comps = pixels.labelComponents(mask, W, H, { connectivity: 8, minSize: Math.max(40, Math.round(N * 0.0015)) });
  let best = null;
  for (const c of comps) {
    const w = c.x1 - c.x0 + 1, h = c.y1 - c.y0 + 1;
    const ar = w / h;
    const solidity = c.n / (w * h);
    if (ar < 1.6 || ar > 5.5) continue;
    if (w < W * 0.06 || h < H * 0.02) continue;
    if (solidity < 0.45) continue;
    if (!best || c.n > best.n) best = { ...c, w, h, solidity };
  }
  if (!best) return { found: false };
  return {
    found: true,
    at: [Math.round(best.cx * factor), Math.round(best.cy * factor)],
    box: [best.x0 * factor, best.y0 * factor, best.x1 * factor, best.y1 * factor],
    area: best.n * factor * factor,
    w: best.w * factor, h: best.h * factor,
    solidity: +best.solidity.toFixed(2),
  };
}

/**
 * 沿折线把鼠标拖一遍。
 *
 * 分步移动、**不是**一步跳过去：florr 的拖动是游戏循环每帧读一次指针位置，
 * 一步瞬移它只看到"起点"和"终点"，中间不连续 -> 判为没沿通道走。
 * 速度参考 Shiny-Ladybug/florr-auto-afk 的 mouseSpeed=100px/s（偏保守，
 * 1000px 的通道要 10 秒，而检查可能有时限），这里默认 260px/s。
 */
async function dragAlong(page, pts, opts = {}) {
  const speed = opts.speed ?? 260;        // 视口像素/秒
  const stepPx = opts.stepPx ?? 5;
  const t0 = Date.now();
  await page.mouse.move(pts[0][0], pts[0][1], { label: "afk:grab" });
  await page.mouse.down();
  await page.waitForTimeout(120);
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
    const d = Math.hypot(x1 - x0, y1 - y0);
    const steps = Math.max(1, Math.ceil(d / stepPx));
    const dwell = Math.max(8, Math.round((d / speed) * 1000 / steps));
    for (let s = 1; s <= steps; s++) {
      await page.mouse.move(Math.round(x0 + ((x1 - x0) * s) / steps), Math.round(y0 + ((y1 - y0) * s) / steps));
      await page.waitForTimeout(dwell);
    }
  }
  await page.waitForTimeout(160);
  await page.mouse.up();
  return Date.now() - t0;
}

/**
 * 拖完之后抖一下 —— 对应参考实现的 `moveAfterAFK`。
 *
 * 为什么要它：服务器会**另外**查"你人到底动没动"（不只是图形题）。答完题却一动不动，
 * 下一次检查会来得更快更难。所以随机走几步再回到原处：净位移为零，但"动过"。
 */
async function wiggle(page, core, opts = {}) {
  const vp = await core.viewport(page);
  const cx = Math.round(vp.w / 2), cy = Math.round(vp.h / 2);
  const r = opts.wiggleRadius ?? 0.16;
  const n = opts.wiggleSteps ?? 3;
  for (let i = 0; i < n; i++) {
    const ang = Math.random() * Math.PI * 2;
    const rr = r * (0.6 + Math.random() * 0.6);
    await page.mouse.move(Math.round(cx + Math.cos(ang) * rr * vp.w * 0.5), Math.round(cy + Math.sin(ang) * rr * vp.h * 0.5));
    await page.waitForTimeout(120 + Math.round(Math.random() * 180));
    await page.mouse.move(cx, cy);
    await page.waitForTimeout(60 + Math.round(Math.random() * 80));
  }
}

/**
 * 完整解除一次 AFK 检查：算 → 拖 → **复检** → 不成功再试 → 抖一下。
 *
 * 复检是必须的：拖歪了面板还在，就得重拖；"我以为拖完了"不算数。
 *
 * @param opts.analysis  已经算好的 analyze 结果（detectStable 给过了就别重算）
 * @param opts.screenshot 已经截好的图
 * @param opts.onEvent   async (ev) => {} 记日志
 */
export async function solve(page, core, pixels, opts = {}) {
  const fs = await import("node:fs/promises");
  const t0 = Date.now();
  const trace = [];
  const ev = async (e) => { trace.push(e); if (opts.onEvent) await opts.onEvent(e); };
  const key = opts.key || "florr";
  const vp = await core.viewport(page);
  const maxTries = opts.maxTries ?? 2;
  const readImg = async (p) => pixels.decodePng(await fs.readFile(p));

  let img = null;
  if (opts.analysis) {
    const sp = opts.screenshot || (await core.shot(page, key, "afk")).screenshot;
    img = await readImg(sp);
  } else {
    const s = await core.shot(page, key, "afk");
    img = await readImg(s.screenshot);
  }
  let a = opts.analysis || analyze(img, { pixels });
  if (!a.found) return { solved: false, reason: a.reason || "not_found", tries: 0, ms: Date.now() - t0, trace };
  if (!a.ok) return { solved: false, reason: a.reason || "unsolvable", analysis: a, tries: 0, ms: Date.now() - t0, trace };

  // 原图像素 -> 视口 CSS 像素。截图就是视口大小，所以是纯缩放（通常 1:1）。
  const sx = vp.w / img.width, sy = vp.h / img.height;
  const toVp = (p) => [Math.round(p[0] * sx), Math.round(p[1] * sy)];

  let tries = 0;
  let last = a;
  while (tries < maxTries) {
    tries++;
    const pts = last.path.map(toVp);
    await ev({
      event: "afk_drag", try: tries, start: toVp(last.start), end: toVp(last.end), endFrom: last.endFrom,
      points: pts.length, pathLen: last.pathLen, lenRatio: last.lenRatio,
      thickness: last.corridorThickness, holes: last.holes, dot: last.dot,
    });
    const dragMs = await dragAlong(page, pts, opts);
    await page.waitForTimeout(opts.settleMs ?? 700);

    // 复检：面板没了才算解开
    const s2 = await core.shot(page, key, `afk-check${tries}`);
    const a2 = analyze(await readImg(s2.screenshot), { pixels });
    if (!a2.found) {
      await ev({ event: "afk_solved", try: tries, dragMs, totalMs: Date.now() - t0 });
      if (opts.wiggle !== false) { try { await wiggle(page, core, opts); } catch { /* 抖动失败不影响结论 */ } }
      return { solved: true, tries, dragMs, ms: Date.now() - t0, analysis: last, trace, screenshot: s2.screenshot };
    }
    await ev({ event: "afk_retry", try: tries, stillThere: true, nextOk: !!a2.ok, nextReason: a2.reason });
    if (!a2.ok) break;
    last = a2;   // 面板还在、这次也算出来了 -> 拿新的点位重拖一次
  }

  await ev({ event: "afk_failed", tries, ms: Date.now() - t0, analysis: last });
  return { solved: false, reason: "still_there", tries, ms: Date.now() - t0, analysis: last, trace };
}

/** 点绿色 Ready（原图像素 -> 视口）。返回是否点到了。 */
export async function clickReady(page, core, pixels, img, onEvent) {
  const r = locateReady(img, { pixels });
  if (!r.found) return { ok: false, reason: "no_ready_button" };
  const vp = await core.viewport(page);
  const x = Math.round(r.at[0] * (vp.w / img.width));
  const y = Math.round(r.at[1] * (vp.h / img.height));
  await page.mouse.click(x, y, { label: "afk:ready" });
  if (onEvent) await onEvent({ event: "afk_ready_click", at: [x, y], box: r.box, w: r.w, h: r.h, solidity: r.solidity });
  return { ok: true, at: [x, y], ...r };
}
