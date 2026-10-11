// monitor.mjs —— HUD 进度读取：**等级/经验条** 与 **卡组（花瓣）**。
//
// 为什么单独做一层：
//   等级原来只靠 VLM 每步回报（`stats.level`），有两个问题：
//     ① 只有"整数级"，看不到**这一级打到多少了**（升到下一级还要多久无从判断）；
//     ② 每步都问模型贵且偶尔读错。
//   经验条本身就是一条**纯像素**的进度条，读它几乎是零成本，还能给出连续的进度曲线；
//   卡组槽位的底色编码了稀有度、图标形状编码了"是哪张卡"，于是"花瓣进度"也能纯像素地
//   检测到变化，只在**真变了**的时候才去问一次模型"变的是哪几张卡"。成本趋近于零。
//
// 分工（和 AFK 那套一致）：**像素判"有没有变"，模型判"是什么"**。
//
// 真机实测基准（视口 1910×842，见 SKILL.md 的「HUD 进度监控」一节）：
//   名字条  : 亮绿块，x 40..295, y 78..127
//   经验条  : 黑色圆角框 x 114..278, y 130..148（宽 164 / 高 18，宽高比 9.1）
//             填充色 ≈ (224,208,96) 黄；空槽 ≈ (16,16,16) 近黑
//   卡组上排: 7 格，内底 69×69，首格中心 x=716，中心距 79.5，中心 y=723.8（跨 689~758.5）
//   卡组下排: 7 格（带 [1]..[7] 快捷键），内底 49×49，首格中心 x=784.75，中心距 56.5，中心 y=793.8
//     ⚠️ 两排**不是左对齐**：上排起点比下排靠左 68.75px（2026-09-24 1px 级实测）
// 所有几何都用**比例**存（除以基准宽高），换视口尺寸自动跟着缩。

const SELF = decodeURIComponent(import.meta.url.replace(/^file:\/\//, ""));
const SCRIPTS_DIR = SELF.slice(0, SELF.lastIndexOf("/"));
const SKILL_DIR = SCRIPTS_DIR.slice(0, SCRIPTS_DIR.lastIndexOf("/"));
const SKILLS_ROOT = SKILL_DIR.slice(0, SKILL_DIR.lastIndexOf("/"));
const pixels = await import(`${SKILLS_ROOT}/ego-browser-core/scripts/pixels.mjs`);
// 等级数字靠**专用识别器**读（见下方 `readLevel` 的长注释）—— 与卡名认字共用同一套
// "多尺度裁剪 → 一次进程识别"的原语。识别器没编时整条链路 fail-soft，不报错、只退化。
const ocrMod = await import(`${SCRIPTS_DIR}/ocr.mjs`);
// 稀有度底色改成**RGB 向量上的最近邻查询**（2026-09-27 用户定调："不再考虑具体的名字，
// 而是通过转为 RGB 的向量在向量空间中找相似"）。同目录、只依赖 node 内置、无循环 → 静态导入。
// ⚠️ 别在这里再抄一份"参考色"：种子锚点就在下面 SEED_ANCHORS，判定逻辑全在 colorvec.mjs。
const cv = await import(`${SCRIPTS_DIR}/colorvec.mjs`);

const BASE_W = 1910, BASE_H = 842;

/** 视野里唯一能确定是"经验条填充"的颜色（真机实测）。 */
const isFill = (p) => p && p[0] > 195 && p[1] > 185 && p[2] < 150 && Math.abs(p[0] - p[1]) < 70;
const isDark = (p) => p && p[0] < 45 && p[1] < 45 && p[2] < 45;

/** 名字条亮绿（只用来在找不到经验条时做兜底定位）。 */
const NAME_GREEN = [128, 192, 64];

// ---------------------------------------------------------------- 卡组几何（比例）

// ⚠️⚠️ 2026-09-24 **二次**修正（上一次只改对了一半 —— 别再凭记忆改回去）
//
// 上一次修的病根是「把**第一个格的左边界**当成**第一个格的中心**」（`x0` 少半个格宽、
// `size=59` 比真格 69 小 10px → 采样框跨在缝上，取到"缝 + 半格"混合色）。这部分是对的，保留。
// **但修完把 `x0` 定成了 795.5 —— 那是第二格的中心，不是首格。** 于是整排**右移一格**，
// 最左那张「石头」卡（黄框 + 灰底）**永远落在所有采样框之外，从来没被读过**。
//
// 2026-09-24 真帧 1px 级实测（视口 1910×842、7+7=14 格全解锁；全程不用任何代码常数）：
//   上排 7 格中心 x = **716.0** 795.75 875.25 954.75 1034.25 1113.75 1193.50
//     格宽 69（跨 681.5~750.5 / 761.0~830.5 …），缝宽 10~10.5，中心距 **79.5**
//     纵向跨 689.0~758.5 → 中心 y = **723.8**
//   下排 7 格中心 x = **784.75** 841.25 898.25 954.75 1011.25 1068.25 1124.75
//     格宽 49，中心距 **56.5**；纵向跨 769.0~818.5 → 中心 y = **793.8**
//   ⚠️ 两排**不是左对齐**：上排比下排靠左 68.75px（是 florr 的布局，不是量歪了）。
//
// 上排最左那格的三方交叉证据（同一帧）：
//   ① 视觉：裁图里就是一张「黄框 + 灰石头 + 卡下写着"石头"」；
//   ② 像素：框心(716,724) size69 → `tileFillColor` = rgb(216,216,96) → `unusual`（黄）；
//      对照框心(795.5,724) → rgb(152,128,200) → `null`（那是第二格「玻璃」的位置）；
//   ③ 模型：hover(716,724) 读弹层 = {name:"石头", rarity:"罕见", damage:66} → 归一 "rock"。
//
// **病根有两处，缺一还是读不到**：
//   ① 常量 `x0` 写成了第二格中心（795.5）；
//   ② `probeDeck` 里"x0 与兜底常数互相校验"那段**把探测到的真值丢掉**：
//      探测层其实**已经**推出来了首格 = 第一条缝 − pitch/2 = 754.5 − 39.75 = **714.75**
//      （见该函数 ④ 的注释，里面"真机：上排最左的「石头」格中心 716"说的就是这件事），
//      但 `|714.75 − 795.5| = 80.75 > 0.6×pitch` → 判"探测错了" → **采信错常量**。
//      把常量改对后两者只差 1.25px，探测值会被正常采信并归位到栅格上。
//
// 实测同一帧对照：老几何 `valid=8/12`、上排 `found=2/6`；修正后 `valid=14/14`。
//
// ⚠️⚠️ 但**几何常数本身就是错的设计**（2026-09-24 用户点出）：槽位数会随解锁涨
//   （5→6→…→7→还会继续），把 `count` 写死就是"每解锁一格就要改一次代码"，
//   而漏改的表现是**静默**的（新格读不到、配装只优化半副卡组）。
//   所以现在改成：**下面这组只是"初值/兜底"，运行时用 `probeDeck(img)` 从像素里
//   真的数出有几格、每格在哪**（见该函数）。`count` 只在探测失败时才会被用到。
// ⚠️⚠️ `count` 是 **fallback 上限**，不是"现在有几格"（2026-10-01 改）：
//   它同时被 `probeDeck` 当成格数硬顶（`count = min(探测值, 本排常量)`）。
//   原来写 7，于是 2026-10-01 的真机帧（天赋改版后卡组变成 **2×5**）被放过去 13 个假槽。
//   ✅ **5 = 2026-10-01 真机逐帧实测**（装备排 玻璃/豌豆/豌豆/豌豆/刺，
//      卡组排 豌豆/玫瑰/轻/花粉/蜂蜡，两排各 5 格，pitch 仍是 79.5/56.5 没变）。
//   UI 真改成别的格数时，改这一行 + 跑一次 `probeDeck` 的真机对撞，别写进探测里。
// ⚠️⚠️ 2026-10-01 **再**修正（这次是天赋刷新改版，不是量歪了）：
//   2026-10-01 之前这两排还是「7+7」，首格中心 716 / 784.5（上面那批注释拍的）。
//   天赋刷新后卡组变成 **2×5**，而**整排往右挪了一个 pitch**：真机 8/8 帧逐像素实测
//     · 上排 首格中心 x = **795.5**（格宽 70，稳定），即旧值 716 + 79.5 = +1 pitch
//     · 下排 首格中心 x = **841.5**（格宽 49，稳定），即旧值 784.5 + 57 = +1 pitch
//   而像素缝探测在新 UI 下探不出新位置，`probeDeck` 里「探测值与兜底常数互相校验」那步
//   （见 653 行那段）反而把 x0 **钉回这个过期常量** → 首格采样框压在草地上（ok=false、
//   rarity:"?"），i=1..4 采到的是**左邻那格** = 整排错位一格。
//   也就是说：光改 `count` 7→5 **不够**，x0 不改的话格数对了、位置全错。
//   ⚠️ 这不是"凭感觉调数"：下面 modelRowsToGeometry 的兜底/校验全靠这组值当先验，
//   所以**模型主路失效时**必须能靠它兜住；而它过期就等价于主路 + 兜底一起瞎。
// ⚠️ 导出只为测试：test-monitor/test-layout 要拿这组常量当"先验"去造模型答的几何，
//    不导出就只能把 795.5/841.5 抄一遍，抄歪了测试还绿 —— 那等于没测。
export const DECK_ROWS = [
  // 上排：大槽（真帧格 70×70，中心距 79.5）
  // ⚠️ x0 = **795.5**（2026-10-01 真机重测的首格中心）。写 716 会整排左移一格 → 最左那格读不到。
  { y: 724 / BASE_H, x0: 795.5 / BASE_W, pitch: 79.5 / BASE_W, size: 69 / BASE_W, count: 5 },
  // 下排：小槽，带 [1]..[5] 键位（真帧格 49×49，中心距 56.5）
  { y: 794 / BASE_H, x0: 841.5 / BASE_W, pitch: 56.5 / BASE_W, size: 49 / BASE_W, count: 5 },
];

// ---------------------------------------------------------------- 卡组几何探测（动态）
//
// **为什么不写死格数**：`count` 是"当前账号解锁到几格"，随等级涨。写死 = 每解锁一次改一次代码，
// 漏改就是静默失效。这里改成**从像素里数**：
//   ① 卡组栏的两排格子 = 屏幕上唯一一组"**等间距排列的实心矩形块**"，且底色是
//      饱和的稀有度色（紫/蓝/黄/绿…）；格与格之间留 10px 草地缝。
//   ② 判据完全不依赖"格数"：沿排中心线做**一维游程**，把"非草地"的连续段当作候选格，
//      再按"宽度接近该排的典型宽度、间距接近典型间距"筛掉噪声（花瓣、怪物、HUD 文字）。
//   ③ 两排的中心 y 也探测（老值 724/794 只是兜底）：在底部带里找"非草地长条"最多的那两行。
//   ④ 探测失败（不在局内 / 面板盖住 / 画面太花）→ **回落到 DECK_ROWS 的 count**，
//      并如实把 `probed:false` 报出去，别假装知道。
//
// 返回 { ok, rows:[{y,x0,pitch,size,count}], why }，坐标系是**归一化比例**（和其它几何一致）。

/**
 * 上一次**成功探测**出来的卡组格数（跨帧记忆）。
 *
 * 用途见 `probeDeck` 里「格数只能涨不能跌」那条防抖：它的 floor 必须取这个
 * **真数出来的**值，而不是可能被游戏改版过期的 `DECK_ROWS[].count`。
 * 只有一帧没探全时不该丢格（用 floor 兜住），但也不能让过期的常量把新格数压回去。
 *
 * ⚠️⚠️ 2026-10-01 补的坑（`__lastRowsImg`）：这个 floor 是**跨帧**记忆，而"跨帧"必须
 * 以**帧（img）为单位**才安全。原先只存一个裸数字，结果 `readDeck` 变成了
 * **带历史的非纯函数**：真机上同一张旧夹具，进程内第一次探得 `valid=6`（floor 还没被
 * 抬起来），之后再探同一个文件却是 `valid=10`（floor 已经被前面几帧抬到 5）。
 * 同一份输入、同一条 band、两次读数不一致 —— 排查时「到底是帧不同还是记忆串味」根本分不清，
 * 而 `test-layout` 的「退化等价」断言正是被它打红的（同带两次、valid 6 vs 7）。
 * ✅ 现在 floor 记的是 `(上一帧的 img, 数字)`：
 *    · **同一张图（引用相同）** → 用这一帧自己刚算出的 floor，**同帧幂等**，读数可复现；
 *    · **换了一帧** → 才继承上一次的 floor，只增不减的防抖语义原样保留。
 */
let __lastRowsCount = null;
/** 上一次 floor 是哪一帧算出来的（配合 `__lastRowsCount` 用，见上面的坑）。 */
let __lastRowsImg = null;

/** 草地/泥土底色判定：卡组栏背后的地板色（实测 ≈ 89,63,43 与 80,48,32 两种深棕）。 */
const isGround = (p) =>
  p && p[0] >= 55 && p[0] <= 125 && p[1] >= 28 && p[1] <= 85 && p[2] >= 14 && p[2] <= 70 &&
  p[0] > p[1] && p[1] > p[2];

/**
 * 探测卡组栏的真实几何（**不写死格数**）。
 *
 * ⚠️⚠️ 算法（踩了**六轮**才定下来，前面几种思路都是死路，别再退回去）：
 *
 *   ❌ 思路一「数非背景块」：卡组栏上下的邻居都能扫出等间距块，**一定选错行** ——
 *      · "伤害：72"半透明横幅 → 块数 8（比真实 7 还多）→ 误选，y 偏到 705；
 *      · 格子的顶边行 → 块最宽 → 误选，y 偏到 720（真值 724）；
 *      · 把邻近行并成簇再取中点 → 横幅和卡组被并到一起，y 又偏到 705。
 *
 *   ❌ 思路二「数高饱和底色块」：格内的**花瓣图标**（黄色花粉、粉色玫瑰、绿色叶子…）
 *      本身也是高饱和的，且图标会把底色切开成好几小段 —— 同一行实测扫出 14~17 段
 *      （真值 7），全靠"间隙 ≤8px 就合并"去粘连，可**格与格之间的缝只有 9~10px**，
 *      与"图标造成的内部空隙"同量级 → 边界无法区分。**原理上走不通。**
 *
 *   ❌ 思路三「按固定的"草地棕色"判缝」：只对**泥土地图**成立。真机踩到：
 *      同一账号换个区域，卡组栏背后是**绿草地**（实测 78,142,74 一类）→ 判据全灭 → no_rows。
 *
 *   ✅ 思路四「找分隔缝」+ 通用背景判据（现在这个）：**格的边界才是唯一干净的特征**。
 *      格与格之间是一条 5~16px 的背景缝，而**格子内部（含图标、含边框）从不是"画面背景"**。
 *      所以不需要知道背景是什么颜色 —— 只要问"这个像素是不是**卡组格的组成部分**"：
 *        格 = 高饱和底色 **或** 格的亮色描边 **或** 格内的图标/文字（白/黑/彩色）
 *      反过来，"背景"就是那些**低饱和、且亮度不落在格内典型范围**的像素。
 *      逐行找"背景"的连续段（宽 5~16px）= 缝；缝的**中心**就是格的边界；
 *      相邻缝中心之差 = **pitch**；两缝之间就是一个格 → **格数 = 缝数 + 1**。
 *      **不依赖格数、不依赖图标颜色、不依赖解锁到几格、也不依赖背景是泥还是草。**
 *
 * 两排的识别：缝中心间距**均匀**（抖动 < 8%）且缝宽 5~16px 的那些行 = 卡组排。
 *
 * @returns { ok, rows:[{y,x0,pitch,size,count}], why }  坐标全部是**归一化比例**。
 */
export function probeDeck(img, opts = {}) {
  const W = img.width, H = img.height;
  // 搜索带：**优先用 `opts.roi`**（区域分类给的粗框，见 ego-ui-locate/scripts/layout.mjs），
  // 没给就用实测出来的那段常量。这正是"UI 一挪就不再静默失手"的那一步 ——
  // 常量写死的是"卡组栏在这一带"，而卡组栏搬了家之后常量不会报错、只会一直找不到。
  const roi0 = Array.isArray(opts.roi) && opts.roi.length === 4 ? opts.roi : null;
  // ⚠️ 模型给的框再大也是"粗框"，但**太窄的框必须拒绝**：缝探测要在一条带上找
  //    "等距缝"，带子窄到装不下两排，结果一定是 `no_rows` —— 那还不如用常量带。
  //    判据取"至少 4% 屏高、10% 屏宽"（真卡组带实测约 24% 高、48% 宽，余量很大）。
  const roiOk = !!roi0 &&
    (roi0[3] - roi0[1]) * H >= Math.max(8, Math.round(0.04 * H)) &&
    (roi0[2] - roi0[0]) * W >= Math.max(40, Math.round(0.10 * W));
  const roi = roiOk ? roi0 : null;
  const yTop = Math.round((opts.y0 ?? (roi ? roi[1] : 0.76)) * H);
  const yBot = Math.round((opts.y1 ?? (roi ? roi[3] : 0.995)) * H);
  const xL = Math.round((roi ? roi[0] : 0.30) * W), xR = Math.round((roi ? roi[2] : 0.78) * W);
  const band = [xL / W, yTop / H, xR / W, yBot / H];      // 实际用了哪条带（排查用）
  const minGap = Math.max(3, Math.round(0.0028 * W));    // 缝最窄 5px（1910 宽下）
  const maxGap = Math.max(8, Math.round(0.0085 * W));    // 缝最宽 16px（1910 宽下）
  //
  // 「背景还是格」判据（**第六轮最终版**）。
  //
  // 踩坑记录 —— 背景色**不能靠猜**，实测到的两种地图：
  //   泥土 (89,63,43) → sat 46、lum 68
  //   亮草 (110,190,105) → sat 85、lum 162     ← 饱和度 85，比很多格的底色还"鲜艳"
  //   暗草 (78,142,74)  → sat 68、lum 115
  // 所以「低饱和 = 背景」直接失效（亮草会把假缝判成格）。
  // **真正区分的是"格"的构成**：格 = 【描边 + 稀有度底色 + 图标 + 文字】，
  // 它有一个**背景永远不具备**的性质 —— **格内一定有"极亮"或"极暗"的像素**
  // （白色文字/图标高光 lum ≥ 232，黑色描边/暗罩 lum ≤ 45），
  // 而两种背景的亮度都稳稳落在 60..200 之间。
  // 于是判据改成**沿"整格高度"的两个方向一起看**：一个 x 位置是不是"格的组成部分"，
  // 看它这一列在格高范围内**是否通过"极亮或极暗"检验**。
  // 这样背景（无论泥/亮草/暗草）一律被排除，且格的描边/图标/文字都被算进"格"。
  const isSlotPixel = (c) => {
    if (!c) return false;
    const mx = Math.max(c[0], c[1], c[2]), mn = Math.min(c[0], c[1], c[2]);
    const lum = 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
    if (lum >= 232 || lum <= 45) return true;          // 极亮 or 极暗 —— 背景不会有
    if (mx - mn >= 100) return true;                   // 强彩色（稀有度底色 / 花瓣图标）
    if (c[2] > c[1] + 45 && c[2] > 150) return true;   // 蓝/紫描边（格的边框特征色）
    return false;
  };
  /**
   * 一行里的"背景缝"：返回 [{c,w}]（按 x 升序），只保留宽度落在合理区间的段。
   *
   * 判定"这个 x 位置是不是格"时**不能只看这一行**：排中心线上恰好可能穿过图标里
   * 一片与背景同色的区域（例：叶子花瓣的绿 = 亮草绿）。所以要**纵向取样**：
   * 取这一点上下各 ±6px 的窗口，只要窗口内出现"极亮/极暗/强彩/紫描边"就判为"格"。
   * 窗口只有 13 行，成本 O(W × 13)，可接受。
   */
  const WIN = Math.max(3, Math.round(0.008 * H));        // 纵向取样半径（842 高下 ≈7px）
  const gapsAt = (y) => {
    const out = [];
    let s = null;
    for (let x = xL; x <= xR; x++) {
      let on = true;                                     // 先假设是背景
      for (let dy = -WIN; dy <= WIN && on; dy++) {
        const q = pixels.rgbAt(img, x, y + dy);
        if (isSlotPixel(q)) on = false;                  // 只要有一行像"格" → 这一列不是缝
      }
      if (on && s === null) s = x;
      else if (!on && s !== null) {
        const w = x - s;
        // 🔴 **贴着搜索带边缘的背景段不是缝**（2026-09-26，test-layout 的"挪位 + 贴边粗框"
        //    用例抓到）：它是**搜索带把背景裁断**出来的产物 —— 带外既有可能是背景（模型框
        //    只比卡组大一点点，边上就留一条 5~16px 的草，正好落进"缝"的宽度区间），也有可能
        //    是格子。把它当真缝 → 这一排的缝数比对面多 1 → "两排缝数必须一致"这条**最硬的
        //    判据**直接不成立 → 整帧探测失败（band 正确、框合法，却什么也认不出来）。
        //    真缝一定是被两侧的格夹住的，绝不会碰到带子的边界，所以按边界丢掉是无损的。
        if (s > xL && x < xR && w >= minGap && w <= maxGap) out.push({ c: (s + x - 1) / 2, w });
        s = null;
      }
    }
    return out;
  };
  /**
   * ⚠️⚠️ 把缝"对齐到栅格"—— **这一步是整套探测的关键**（踩了七轮才补上）。
   *
   * 为什么必须有：不是每一格都有"极亮/极暗/强彩"的像素。真机逐缝实测（上排，同一帧）：
   *   754.5 835.0 915.0 994.0 1074.0 1153.5   ← 6 条**真缝**，间距 79~80，完美等距
   *   717.5(w10) 792.0(w13)                   ← 2 条**假缝**
   * 假缝从哪来：**「石头」「玻璃」这类灰/浅色图标本身没有极亮或极暗像素**，
   * 它的"图标内部"就与地面一样"平平无奇" → 被判成背景 → 冒出一条假缝。
   * 后果：缝数 8 → 格数算成 9（真值 7），且 pitch 被平均成 62（真值 79.5）→ **整排全错位**。
   *
   * 修法：**真缝一定构成一条等距栅格**（pitch 是固定的 79.5 / 56.5），假缝则随机落在格内。
   *   ① 先估 pitch：对所有缝求"相邻间距"，取**出现次数最多、且落在合理区间**的那个
   *      （真缝有 5~6 条 → 间距 79.5 出现 5 次；假缝的间距 37/43 各出现一两次）；
   *   ② 再沿栅格走：从左端第一条缝出发，每 pitch 取一个"最近的缝"，把不在栅格上的**剔除**；
   *   ③ 若某条栅格位置上**没有**缝（图标完全盖住那一条），允许"补"一条（因为 pitch 已知）。
   */
  const snapToLattice = (gaps) => {
    if (gaps.length < 2) return { mids: gaps.map((g) => g.c), pitch: 0 };
    const cs = gaps.map((g) => g.c).sort((a, b) => a - b);
    // ① 估 pitch：**"相邻间距的众数"**（不是"任意跨 k 格间距的众数"）。
    //    为什么必须限定"相邻"：真缝之间的相邻间距就是 pitch 本身（79.5），出现 5~6 次；
    //    而"跨 2 格"的间距是 159，也会被统计到，若不限制就会把 pitch 估成 159
    //    → 两排 pitch 比例算成 1.00 → 被 `pitch_ratio` 校验拒掉（真机踩到，整批 fallback）。
    //    假缝（灰/浅色图标的内部空隙）的相邻间距是 37/43 之类，出现次数远少于真 pitch。
    const near = cs.slice(1).map((v, k) => v - cs[k]);
    const legal = near.filter((p) => p >= 0.012 * W && p <= 0.075 * W);
    if (!legal.length) return { mids: cs, pitch: 0 };
    // 分箱（1.5px 容差）取众数；同票数取**更大**的（避免被"半 pitch"的假缝抢走）
    legal.sort((a, b) => a - b);
    const bins = [];
    for (const p of legal) {
      const last = bins[bins.length - 1];
      if (last && p - last[last.length - 1] <= 1.5) last.push(p);
      else bins.push([p]);
    }
    // ⚠️ 相邻间距的众数可能只是"半 pitch"（两排都出假缝时）。用**一致性打分**再确认：
    //    对每个候选 pitch，数"有多少对缝的距离是它的整数倍（±8%）"，取分数最高者；
    //    同分取**最小**的 pitch（真 pitch 一定能解释所有真缝，而它的整数倍也能，
    //    但真 pitch 更小 → 取小者更安全）。
    const score = (p) => {
      let n = 0;
      for (let i = 0; i < cs.length; i++) {
        for (let j = i + 1; j < cs.length; j++) {
          const r = (cs[j] - cs[i]) / p;
          if (Math.abs(r - Math.round(r)) < 0.08 && Math.round(r) >= 1) n++;
        }
      }
      return n;
    };
    const cands = [...new Set(bins.map((b) => b[b.length - 1]).concat(legal))].filter((p) => p >= 0.012 * W && p <= 0.075 * W);
    const pitch = cands
      .map((p) => ({ p, s: score(p) }))
      .sort((a, b) => (b.s - a.s) || (a.p - b.p))[0].p;
    // ② 沿栅格走：以第一条缝为锚，每 pitch 找"最近的缝"（容差 pitch×0.25），其余的丢弃
    const anchor = cs[0];
    const mids = [];
    const tol = pitch * 0.25;
    let expect = anchor;
    let idx = 0;
    while (expect <= cs[cs.length - 1] + tol && mids.length < 64) {
      let bestK = -1, bestD = Infinity;
      for (let k = idx; k < cs.length; k++) {
        const d = Math.abs(cs[k] - expect);
        if (d < bestD) { bestD = d; bestK = k; }
        if (cs[k] > expect + tol) break;
      }
      if (bestK >= 0 && bestD <= tol) {
        mids.push(cs[bestK]);
        idx = bestK + 1;
      } else {
        mids.push(expect);                       // 栅格位置上缺缝 → 按 pitch 补上
      }
      expect += pitch;
    }
    return { mids, pitch };
  };
  /**
   * 这一行像不像"某一排卡组"。
   * @returns { mids, pitch, n, jitter } | null   n = 缝数（栅格对齐后的）
   */
  const rowShape = (y) => {
    const gaps = gapsAt(y);
    if (gaps.length < 3) return null;
    const { mids, pitch } = snapToLattice(gaps);
    if (mids.length < 3 || !pitch) return null;
    if (pitch < 0.012 * W || pitch > 0.075 * W) return null;
    const d = mids.slice(1).map((v, k) => v - mids[k]);
    const jitter = Math.max(...d.map((v) => Math.abs(v - pitch))) / pitch;
    if (jitter > 0.06) return null;
    const meanW = gaps.reduce((s, g) => s + g.w, 0) / gaps.length;
    return { gaps, mids, pitch, n: mids.length, jitter, meanW };
  };
  // ① 逐行收集"像卡组排"的行，按 y 聚簇（**只并真正连续的**：间隙 ≤2 行）
  const cands = [];
  for (let y = yTop; y <= yBot; y++) {
    const sh = rowShape(y);
    if (sh) cands.push({ y, ...sh });
  }
  // ⚠️ 每一条失败路径都要带上 `band`/`roi`：事件里"这一帧到底用的哪条带"是排查这一层
  //    有没有生效的**唯一**线索，少一条路径就会变成"看不出来"（本项目的老毛病）。
  if (cands.length < 2) return { ok: false, why: "no_rows", rows: null, band, roi: !!roi };
  cands.sort((a, b) => a.y - b.y);
  const clusters = [];
  for (const c of cands) {
    const last = clusters[clusters.length - 1];
    if (last && c.y - last[last.length - 1].y <= 2) last.push(c);
    else clusters.push([c]);
  }
  // ⚠️⚠️ **必须再并一次"同 pitch 的相邻簇"**（真机踩到，这是最后一块拼图）：
  //   下排实测被切成两截 —— y=769..782 与 y=802..818，中间 783..801 有 **19 行空缺**。
  //   原因：那一段的缝被**花瓣图标与冷却暗罩**盖住（图标跨过缝），缝宽超出 5~16px 的合理区间
  //   → 那些行被判为"不是卡组排" → 簇断成两截。
  //   后果：取第一截当整排 → y 中心 775.5（真值 793.5，偏 18px = 1/3 格高）→
  //   采样框整体上移，下排底色读数全靠运气。
  //   判据：两簇**pitch 几乎相同**（差 < 3%）且**中间的空缺小于一个格高**（< pitch）
  //   → 它们是同一排被遮断的两截，合并。
  const mergedClusters = [];
  for (const c of clusters) {
    const last = mergedClusters[mergedClusters.length - 1];
    if (last) {
      const py = last[last.length - 1].y, cy = c[0].y;
      const lp = last[0].pitch || last[last.length - 1].pitch;
      const cp = c[0].pitch || c[c.length - 1].pitch;
      const samePitch = lp && cp && Math.abs(lp - cp) / Math.max(lp, cp) < 0.03;
      if (samePitch && (cy - py) < lp) { last.push(...c); continue; }
    }
    mergedClusters.push([...c]);
  }
  // ② 只保留"**缝数一致**"的簇 —— 上下两排格数必然相同（florr 两排同步解锁），
  //    这是区分"真卡组"与"恰好看起来像一排"的最硬判据（草地纹理偶尔也能凑出 3 条缝）。
  //    ⚠️ 缝数取**该簇的众数**：某几行可能因为图标/花瓣压住一条缝而少一条。
  const byCount = new Map();
  for (const c of mergedClusters) {
    const freq = new Map();
    for (const x of c) freq.set(x.n, (freq.get(x.n) || 0) + 1);
    const [n, votes] = [...freq.entries()].sort((a, b) => b[1] - a[1])[0];
    if (n < 3) continue;
    if (!byCount.has(n)) byCount.set(n, []);
    byCount.get(n).push({ n, votes, len: c.length, y0: c[0].y, y1: c[c.length - 1].y, cluster: c });
  }
  // 取"缝数最多、且真的有两簇"的那一组；同缝数时比"投票数 × 簇长"（真卡组行几乎每行都成立）
  let pick = null;
  for (const [n, arr] of [...byCount.entries()].sort((a, b) => b[0] - a[0])) {
    if (arr.length < 2) continue;
    // ⚠️⚠️ 必须取**最上 + 最下**各一个，不能取"投票数最高的前 2 个"（2026-10-01 真机踩到）：
    //    同一排会被图标/花瓣**切成多个簇**（前面 mergedClusters 只并了同 pitch 的相邻簇），
    //    于是"投票数最高"的两个簇很可能**都来自同一排**（y 差几十 px、缝中心一模一样）。
    //    那两"排"被当成上下两排用 → 采样框一半重叠一半在草地上，而 `ok:true` 一路放行。
    //    按 y0 排序取首/末，保证是**两个不同高度**的排（上下各一）。
    const byY = arr.slice().sort((a, b) => a.y0 - b.y0);
    pick = { n, arr: [byY[0], byY[byY.length - 1]] };
    break;
  }
  // 🔴 2026-10-01「单排兜底」—— 别因为对面那一排没看清就把**能看清的这排也扔了**。
  //
  // 为什么加：florr 卡组栏是**两排同步解锁**的（7+7 / 5+5），格数必然相同，所以原代码
  // 拿"两排缝数一致"当最硬的判据。但真机实测（12:50 帧，天赋面板开着）上排能扫出 6 条缝、
  // 下排能扫出 9 条（图标/花瓣把缝压掉几条、又 spurious 冒出几条）→ 缝数不等 →
  // `no_two_aligned_rows` → 整帧探测作废 → 回落写死的 DECK_ROWS（count=7）→
  // **在 7 格的位置上采样，而屏幕上其实只有 5 格** → 识别出 14 个槽、读到底色的 10 个
  // （`deckSeen:"10/14"`，对数但对不上号）。
  // ⚠️ 这两行是**当时的**真机读数，分母 14 属于旧 UI；2026-10-01 天赋刷新改版后卡组是
  //    2×5=10，`deckSeen` 的分母自动跟着变 10，别照着 "10/14" 反推任何阈值或断言。
  //
  // 认少几格（漏 2 个槽）顶多少认两个花瓣；**按错误的格数采样是更糟的错**：
  // 采到的"格"其实是草地/横幅，于是凭空造出 14 个假槽位，日志里看得出"格数不对"但
  // 排查方向全被带偏。所以这里：**只要有一排缝数 ≥3、pitch 合理，就认这一排。**
  // ⚠️⚠️ **缝数不一致时也必须能配出"两排"**（2026-10-01，上面那段配对的前提失效）：
  //    florr 上下两排的图标不同（上排大格「玻璃/豌豆/刺」、下排小格「玫瑰/花粉」），
  //    图标压缝的程度也不一样 —— 合成帧实测**上排只探到 4 条缝、下排探到 5 条**，
  //    真机也见过 6 vs 9。于是"必须同缝数才配对"这条判据一条都配不出来 →
  //    直接掉进下面的单排兜底 → **整排丢掉**（合成帧只剩 5 格，readDeck 读到 5/10）。
  //    「两排」真正可靠的证据是 **≥2 个 y 簇**（两排永远同时存在，同一个绝不会自己裂成两簇），
  //    缝数只该用来决定"每排有几格"，不该用来决定"能不能配对"。
  //    配对后仍由后面的 `sameCenters` / `sepOk` / pitch 比三条几何校验把关。
  if (!pick && mergedClusters.length >= 2) {
    const all = [];
    for (const c of mergedClusters) {
      const freq = new Map();
      for (const x of c) freq.set(x.n, (freq.get(x.n) || 0) + 1);
      const [n] = [...freq.entries()].sort((a, b) => b[1] - a[1])[0];
      if (n >= 3) all.push({ n, cluster: c, y0: c[0].y, y1: c[c.length - 1].y });
    }
    const byY = all.slice().sort((a, b) => a.y0 - b.y0);
    const a = byY[0], b = byY[byY.length - 1];
    // 取到的是同一簇（被判成两簇但其实是同一排）→ 退回单排兜底
    if (a && b && a.cluster !== b.cluster) pick = { n: Math.min(a.n, b.n), arr: [a, b], mixed: true };
  }
  // 🔴 2026-10-01「单排兜底」—— 别因为对面那一排没看清就把**能看清的这排也扔了**。
  if (!pick) return { ok: false, why: "no_two_aligned_rows", rows: null, clusters: mergedClusters.length, band, roi: !!roi };
  // 排的 y 与格高：**用"该簇里缝数 == 众数"的那些行的首尾中点**（这些行确实是格）。
  // ⚠️ 但这个中点有系统偏差（真机实测：上排探到 730 而真值 723.5，偏 **6.5px**）。
  //    原因：簇的上边界会被"**格子上方那条「伤害：xx」半透明横幅**"向上拉长几行
  //    （横幅背景也能凑出等间距缝），而下边界是干净的 → 中点整体下移。
  //    修法：**用"缝的出现次数在 y 方向的分布"来定位格心** —— 真·格内的行几乎每一行
  //    都能扫出**全部** n 条缝；横幅那几行只能凑出**部分**缝（数不对）。
  //    所以取"**缝数 == 众数、且缝中心位置也一致**"的那些行的中位数 y 作为格心。
  //    再补一层：兜底常数里的 y 是逐格量出来的精确值，把它当作**参考栅格**，
  //    只要探测的 y 与它相差 < 半格就采信参考值（y 不随解锁变，和 pitch 一样是固定布局）。
  const reps = pick.arr.map((a, k) => {
    const solid = a.cluster.filter((x) => x.n === a.n);
    const rowsUsed = solid.length ? solid : a.cluster;
    const y0 = rowsUsed[0].y, y1 = rowsUsed[rowsUsed.length - 1].y;
    // ⚠️⚠️ 参考栅格要选**离探测位置最近的那排**，不能按 `DECK_ROWS[k]` 的下标配（2026-10-01）：
    //    单排兜底 / 只有下排探到时，`k=0` 会把下排配到**上排的常量**上 → 下面的 y 互校
    //    判它"偏了 63px（> 0.4 格高）"→ 硬拉回上排的 724 → 整排采在**对面那排**上。
    //    实测就是这个 bug 让合成帧"读到 5 格却读的是上排"。
    //    y 间距（70px）远大于单排的抖动（≤7px），取最近的一定是同一排。
    const detY = (a.y0 + a.y1) / 2;
    let gi = 0, gd = Infinity;
    for (let qi = 0; qi < DECK_ROWS.length; qi++) {
      const d = Math.abs(DECK_ROWS[qi].y * H - detY);
      if (d < gd) { gd = d; gi = qi; }
    }
    const g = DECK_ROWS[gi];
    let y = (y0 + y1) / 2;
    // 与兜底常数的 y 互相校验：偏差 > 0.4 个格高 → 采信兜底常数（探测被横幅拉偏了）
    // 🔴 **roi 生效时不许做这一条**（2026-09-26，test-layout 抓到的真 bug）：互校的容差是
    //    0.4 个格高（69×0.4 ≈ 28px），它本来只用来压掉"伤害：xx"横幅造成的 ≤6.5px 系统偏差。
    //    但卡组真的搬了家（UI 改版 / 窗口比例变了）时偏移必然远超 28px → 这条会把**探测到的
    //    正确 y** 硬拉回旧常量，于是"换了搜索带"也照样在旧位置采样 —— 整层形同虚设且**完全静默**
    //    （日志里 band 是新带、读数却还是老格子）。模型框已经明说了卡组在哪一带，就该以框内
    //    探测到的位置为准，常量只留作 pitch/size 的参考。
    if (!roi && g && Math.abs(y - g.y * H) > g.size * W * 0.4) y = g.y * H;
    return { y0, y1, yc: y, n: a.n, cluster: a.cluster, rowsUsed };
  }).sort((a, b) => a.yc - b.yc);
  // ③ 缝中心 = 该排**所有行**里"经过栅格对齐的缝"的**中位数**（单行会被花瓣压住某条缝 → 少一条；
  //    多行取中位就稳）。这里直接复用 rowShape 已经算好的 `mids`（它已对齐到栅格）。
  const rows = reps.map((r) => {
    // 每一条栅格缝位置收集该排所有行的观测，取中位数
    const perSlot = new Map();                     // key = 栅格序号 → 观测到的缝中心列表
    for (const row of r.rowsUsed) {
      const mids = row.mids || [];
      mids.forEach((m, k) => {
        if (!perSlot.has(k)) perSlot.set(k, []);
        perSlot.get(k).push(m);
      });
    }
    const ks = [...perSlot.keys()].sort((a, b) => a - b);
    const mids = ks.map((k) => {
      const v = perSlot.get(k).sort((a, b) => a - b);
      return v[Math.floor(v.length / 2)];
    });
    if (mids.length < 2) return null;
    const pitch = (mids[mids.length - 1] - mids[0]) / (mids.length - 1);
    if (!pitch) return null;
    // ④ 格 = 相邻两条缝之间 → 格中心 = 缝中心的中点。最左/最右两条缝外侧**也可能是格**
    //    （真机：上排最左的「石头」格中心 716 < 第一条真缝 754.5），所以两个外侧候选都要
    //    先放进候选集，再靠"该位置上是否真有底色"去伪（见下面的 verify）。
    const centers = [mids[0] - pitch / 2];
    for (let k = 1; k < mids.length; k++) centers.push((mids[k] + mids[k - 1]) / 2);
    centers.push(mids[mids.length - 1] + pitch / 2);
    return {
      y: r.yc / H, y0: r.y0 / H, y1: r.y1 / H, pitchRaw: pitch,
      centersRaw: centers, countRaw: centers.length,
    };
  });
  if (rows.some((r) => !r)) return { ok: false, why: "degenerate", rows: null, band, roi: !!roi };
  // ⑤ 用"真实底色"验证两端的外推格：**假的外推中心下面没有格的底色**。
  //    真机对照（同一帧、上排）：
  //      外推左候选 715 → 真是「石头」格（黄框 + 灰底）→ 必须保留
  //      下排外推左候选 725 → 那里**没有格**（下排最左格中心是 784）→ 必须丢掉
  //    两者只差 60px，**不能靠坐标硬编码**，所以直接问像素：这个位置上有没有"格的底色"。
  //    判据用**整格范围**（不是一条线）：格内底色像素占比 ≥ 25% 才算真有格。
  const isSlotFill2 = (c) =>
    c && Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]) >= 45 &&
    0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2] >= 45 &&
    0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2] < 245;
  /** 这个候选格中心下面，格内底色像素占多少（用整格范围采样）。 */
  const fillFracAt = (cx, y0, y1, pitch) => {
    const hw = Math.round(pitch * 0.30);           // 只采样格中央 60% 宽，避开描边/缝
    const cy = Math.round((y0 + y1) / 2);
    const hh = Math.round((y1 - y0) * 0.30);
    let n = 0, tot = 0;
    for (let y = cy - hh; y <= cy + hh; y++) {
      for (let x = Math.round(cx) - hw; x <= Math.round(cx) + hw; x++) {
        tot++;
        if (isSlotFill2(pixels.rgbAt(img, x, y))) n++;
      }
    }
    return tot ? n / tot : 0;
  };
  /**
   * ⚠️ 同上，但**只数"真·格底色"**（把草地/杂色也算进去的那一版会让 grass 也得分）。
   *
   * 为什么单独来一版：卡组栏**下面就是草地**，而 `isSlotFill2` 的判据（高饱和 + 中亮）
   * 草地同样满足（亮草 110,190,105：差 85、lum 162）→ 光靠它分不出"格"和"草地"。
   * 真正的分界线是 `isJunkBg`：草地在杂色名单里、格底色不在。
   * 于是"这个中心到底压在格上还是草上"这个问题才问得动。
   */
  const chipFracAt = (cx, y0, y1, pitch) => {
    const hw = Math.round(pitch * 0.35);           // ⚠️ 窗口要比图标宽：图标（白/浅色）不算格底色
    const h = y1 - y0;
    const ya = y0 + h * 0.58, yb = y0 + h * 0.70;   // 竖直方向避开图标（上 36%）和名字条（下 72~88%）
    let n = 0, tot = 0;
    for (let y = Math.round(ya); y <= Math.round(yb); y++) {
      for (let x = Math.round(cx) - hw; x <= Math.round(cx) + hw; x++) {
        tot++;
        const c = pixels.rgbAt(img, x, y);
        if (isSlotFill2(c) && !isJunkBg(c)) n++;
      }
    }
    return tot ? n / tot : 0;
  };
  // 🔴🔴 **相位二选一**（2026-10-01，合成帧实测抓到，真机也同源）：
  //    `centers` 是怎么来的？假设 **每条 mid 都是"两格之间那条缝"** → 格心 = mid ± pitch/2，
  //    首格 = mid[0] − pitch/2（外推），末格 = mid[last] + pitch/2（外推）。
  //    但"缝"这件事有个陷阱：**图标和底色同色时，格心自己也会被当成一条缝**
  //    （实测下排：785 是第 1 格的**格心**，却和 841/954/1011 一起被当成缝）→
  //    整排相位**错半格** → 首格被外推到 757（真值 785，偏 28px = 半格）→
  //    所有采样框压在缝/草上 → 掩膜退化成 `0000` / `3333` → 同一张卡算出三种编码。
  //    两套相位在几何上都自洽（缝 vs 格心，间距一样），**只有像素能分**：
  //    · 相位 A：首格在 `centersRaw[0]`（= 第一条缝 − pitch/2）
  //    · 相位 B：首格就在 `centersRaw[0] + pitch/2`（= 第一条缝**本身**是格心）
  //    各自数一遍"这个中心压的是真·格底色还是草地"，取分高的；都为 0（卡组被面板/暗罩
  //    压死，读不出底色）→ 保持 A（就是改之前的行为，别在信息不足时乱动）。
  for (const r of rows) {
    const y0 = r.y0 * H, y1 = r.y1 * H;
    const pitch = r.pitchRaw || 0;
    if (pitch && r.centersRaw.length) {
      // ① 先看"外推出来的首格"（= 第一条缝 − pitch/2）站不站得住：整格窗口压在格上 ≈0.6+，
      //    只压住半边（≈0.3，正好落在缝/草的边上）→ 那个"缝"其实是**格心**，整排要挪半格。
      const head = r.centersRaw[0];
      const alt = r.centersRaw.map((_, k) => head + pitch / 2 + k * pitch);
      const sHead = chipFracAt(head, y0, y1, pitch);
      const sAlt = chipFracAt(alt[0], y0, y1, pitch);
      // 兜底常数的首格（**同一个判据选最近那排**，别按下标 —— 见上面 reps 里那条同样的坑）。
      let stat = null, sd = Infinity;
      for (const gr of DECK_ROWS) {
        const d = Math.abs(gr.y * H - (y0 + y1) / 2);
        if (d < sd) { sd = d; stat = gr; }
      }
      const staticX0 = stat ? stat.x0 * W : head;
      if (process.env.DECK_DEBUG) console.log(`   [phase] head=${Math.round(head)} s=${sHead.toFixed(2)} alt=${Math.round(alt[0])} s=${sAlt.toFixed(2)} static=${Math.round(staticX0)}`);
      if (sHead < 0.45) {
        // 外推格站不住 → 整排重建（两级：先试"缝本身是格心"，再退回兜底常数的首格）
        // ⚠️ roi 生效时**不许用兜底常数当锚**：框已经说了卡组在哪，常量只当参考。
        // ⚠️⚠️ 2026-10-01 修正这条禁令的**写法**（禁令本身要留，别删）：
        //    原写法是 `else if (!roi)` —— 只要这一帧带了 roi 就**禁用常数锚**。
        //    后果很实：相位判不出来（sHead/sAlt 都 < 0.45）的帧会白白丢掉**整排**
        //    （真机/夹具实测：同一张图不传 roi 读 10 格、传 roi 只读 8 格，a/b 对不上）。
        //    常数不是"答案"，它只是一个**先验位置**：落在本帧探测带内 → 配当锚；
        //    落在带外（UI 改版、卡组挪了家）→ 它已经过期，当锚会把栅格拉到空地上采假槽，
        //    那才是真禁令要防的事。所以判定条件从"有没有 roi" 换成 "锚在带内吗"。
        const anchorUsable = !Array.isArray(band) || band.length !== 4
          || (staticX0 >= band[0] * W - pitch && staticX0 <= band[2] * W + pitch);
        if (sAlt >= 0.45) r.centersRaw = alt;
        else if (anchorUsable) r.centersRaw = r.centersRaw.map((_, k) => staticX0 + k * pitch);
      }
    }
    // 左端：假的就 shift
    while (r.centersRaw.length > 3) {
      if (fillFracAt(r.centersRaw[0], y0, y1, r.pitchRaw) >= 0.25) break;
      r.centersRaw.shift();
    }
    // 右端：假的就 pop
    while (r.centersRaw.length > 3) {
      if (fillFracAt(r.centersRaw[r.centersRaw.length - 1], y0, y1, r.pitchRaw) >= 0.25) break;
      r.centersRaw.pop();
    }
    // 🔴 **中间的假缝也要剔**（2026-10-01，上面两段只管两端）：
    //    卡在中间、由"图标与背景同色"造出来的假缝不会被 shift/pop 碰到，
    //    于是 `count = centers.length` 直接把它算成格 —— 真机实测下排扫出 9 条缝
    //    → count=10，而那一排其实只有 **5 格**（天赋改版后的 2×5 布局）。
    //    逐格问一次"这个中心下面有没有格底色"就够了（≤12 次采样，可忽略）。
    //    全都不通过（整排被冷却暗罩/面板压死，底色判据失效）→ **留原样**，
    //    宁可多算几格，也不能因为暗罩把已有格全扔了（这就是上面那段 while 的同一取舍）。
    if (r.centersRaw.length > 3) {
      const keep = r.centersRaw.filter((cx) => fillFracAt(cx, y0, y1, r.pitchRaw) >= 0.25);
      if (keep.length >= 3) r.centersRaw = keep;
    }
  }
  // ⑥ 精度说明（**不做额外"精修搜索"**，那条路是错的）：
  //    诊断：真缝中心实测 754.5, 835.0, 915.0, 994.0, 1074.0, 1153.5（相邻差 ~79.6），
  //    真格中心实测 795.5, 875, 954.5, 1034, 1113.5（相邻差 ~79.5）。两者**间距一致**，
  //    只是锚点差半格 → 格1中心 = 754.5 − 79.6/2 ≈ **714.7**（1px 级实测真值 **716.0**，残差 1.3px）。
  //    ⚠️⚠️ 上排那串"真格中心 795.5, 875, …"是**第 2~6 格**，不是第 1 格起 —— 别拿它当头
  //    （曾经的错常量 795.5 就是这么来的：把这一串的**第一个值**当成了首格中心 → 整排右移一格，
  //     最左「石头」卡从此读不到。2026-09-24 已改回 716，证据见上面 DECK_ROWS 的长注释）。
  //    ⚠️ 试过"在 ±4px 内搜底色占比最大的位置来精修"，结果**更差**（偏到 705）——
  //    因为底部格的底色上方还叠着"伤害：xx"横幅与格外的草地高光，占比极值点不在几何中心。
  //    1.3px 的残差在 67px 宽的格上只占 2%，采样框（67×67）完全落在格内，
  //    **收益为零而风险很大**，所以就此打住：几何精度以"缝中心"为准。


  const rows2 = rows.map((r, k) => {
    const centers = r.centersRaw;
    const pitch = centers.length > 1 ? (centers[centers.length - 1] - centers[0]) / (centers.length - 1) : r.pitchRaw;
    // ⚠️ 锚点（x0）与 pitch 的**最终取值策略**（2026-09-24 定稿）：
    //   探测给出的 pitch 有小残差（实测 80.2 vs 真值 79.5、56.8 vs 56.5，偏 0.3~0.9%），
    //   而**兜底常数是从真帧逐格量出来的精确值**。两者的取舍很明确：
    //     · **格数（count）**：只有探测能知道（它会随解锁涨）→ **一律用探测结果**。
    //     · **pitch / size**：兜底常数更准（它是"真值"）→ 但**槽位解锁后 pitch 不会变**
    //       （florr 的格间距是固定布局，加格是往右侧延伸），所以直接用兜底常数的 pitch 最稳。
    //     · **x0（首格中心）**：用探测结果与兜底常数**互相校验**：若两者相差超过半个格，
    //       说明探测出的"第 1 格"其实不是真的第 1 格（假缝导致的整体错位）→ 采信兜底常数。
    //       否则取探测值（它能跟随视口/布局的细微变化）。
    const g = DECK_ROWS[k] || DECK_ROWS[DECK_ROWS.length - 1];
    const staticPitch = g ? g.pitch * W : pitch;
    const staticX0 = g ? g.x0 * W : centers[0];
    const usePitch = staticPitch;                       // pitch 永远用兜底常数（最准）
    // x0：以探测到的首格中心为基准，但必须与兜底常数对齐（差 < 0.6 格才采信探测）
    // 🔴 **roi 生效时不许硬拉回常量**（同一个 bug 的横向版本）：卡组横着搬了家（> 半个格）时，
    //    这条会把整排拽回旧位置 → 7 个格子全部错位（而 readDeck 只会报 valid 变低，不会报错）。
    // 🔴 最左那个 `centers[0]` 是**外推格**（= 第一条缝 − pitch/2），它本来就是"猜"的：
    //    真机上排真值 716，而那一帧的外推给 619 —— 619 那里是**天赋面板的红色边缘**
    //    （`isSlotFill2` 只问"是不是高饱和中亮色"，红面板和传说红格都过 → 误判成格）。
    //    拿它当地基 → 整排往左偏 97px，第一格采在面板上、hash 全丢。
    //    修法：**外推格离兜底常量太远（> 0.6 格）就别信它**，改用**第一个真正的格中点**
    //    （centers[1] = 相邻两缝的中点，它是量出来的不是外推的）。
    let x0 = Math.abs(centers[0] - staticX0) > usePitch * 0.6 ? centers[1] : centers[0];
    if (!roi && Math.abs(x0 - staticX0) > usePitch * 0.6) x0 = staticX0;
    // ⚠️ 更稳的做法：把探测到的 centers 整体"归位"到兜底栅格上 ——
    //   取"离每个探测中心最近的兜底栅格点"，用它们的**平均偏移**当统一修正量 δ，
    //   然后 x0 ← 探测首格中心 + δ。这样既保留了探测的"格数/存在性"信息，
    //   又借用了兜底常数的**精确栅格**。
    // 🔴 但 δ 只能修**小**的相位残差（真机实测 1~2px），**不许拿它把整排拖回去**：
    //   卡组搬了 0.4 个格时，所有点都落在容差内 → δ ≈ 整个位移量 → 等于把卡组又拉回旧位置。
    //   所以只在 |δ| ≤ 0.15 个格时才采信（正常情形下 δ 远小于这个数，搬家时会被挡住）。
    let delta = 0, dn = 0;
    for (let i = 0; i < centers.length; i++) {
      const grid = staticX0 + i * usePitch;
      const off = grid - centers[i];
      if (Math.abs(off) <= usePitch * 0.45) { delta += off; dn++; }
    }
    if (dn >= Math.max(2, Math.ceil(centers.length * 0.5)) && Math.abs(delta / dn) <= usePitch * 0.15)
      x0 = centers[0] + delta / dn;
    return {
      y: r.y, x0: x0 / W, pitch: usePitch / W,
      size: Math.max(0.01, (usePitch - Math.max(6, 0.005 * W)) / W),
      // ★ 格数 = 缝数 + 1（剔掉假的之后），**再被兜底常数的 count 钳住**：
      //   探测会把"半 pitch 的图标假缝"当成格（真机实测：上排扫出 13 个候选中心，
      //   间距 33px，而真 pitch 是 79.5）→ 不钳就是 13 格、钳到 5 才是真实的 5 格。
      //   宁可少算一格（漏读一个便宜的花瓣），也不要按错误的格数采出一堆假槽位 ——
      //   后者会污染认名投票表，而且日志上只看得到"格数不对"，排查方向全被带偏。
      //   UI 真把格数改大时，同步把 `DECK_ROWS[].count` 改大即可（那里有真机实测注释）。
      count: g ? Math.min(centers.length, g.count) : centers.length,
      y0: r.y0, y1: r.y1,
    };
  });
  // ⑥ 两排格数应当相同；若不等，取**较小**的那个（多的那排一定是把花瓣/怪物凑成了缝）
  //    ⚠️ 2026-10-01：单排兜底时 `rows2` 只有 1 排，不能再按下标 `rows2[1].count` 取（会抛
  //    `Cannot read properties of undefined`）—— 整个天赋面板挡住下排的帧都会走这条路。
  let nmin = rows2.length ? Math.min(...rows2.map((r) => r.count)) : 0;
  // ⚠️⚠️ **格数基本只增不减**（2026-09-24 定稿，防抖仍然要保留）：
  //   `count` 一般只随解锁变，所以探测出来的 count **低于历史值**时，多半是"这一帧没探测全"
  //   （花瓣压住缝、图标与背景同色、暗罩…），而不是"槽位变少了"。真机踩到：某帧只探到
  //   n=[4,4]，`valid` 从 14 掉到 8 —— 白丢 6 个格。
  //
  //   🔴🔴 但这条防抖 **2026-10-01 必须改**（原写法是 `max(探测值, DECK_ROWS.count)`）：
  //     floor 取的是**兜底常量里的写死 count（历史值 7）**，于是只要常量过期，
  //     探测老老实实数出来的 5 会被 `max(5, 7)` 抬回 7 → 拿 7 格的栅格去采 5 格的屏幕 →
  //     认出 14 个假槽位（`deckSeen:"10/14"`，对数但全错位）。真机 12:50 就栽在这。
  //     （同样地：`10/14` 是旧 UI 时代的读数，2×5=10 之后分母是 10。）
  //   ✅ 现在的 floor = **上一次真探测出来的 count**（`__lastRowsCount`）：
  //     · 有上一帧 → 本帧探少了（4 < 5）就用上一帧的 5，防抖照旧，格数只会在**真涨**时才涨；
  //     · 没有上一帧（进程刚起 / 之前一直在失败） → **信这一帧的探测值**，
  //       常量里的 count 只当 y/pitch/size 的参考值，不许拿它的过期数字压住探测。
  //   🔴 同帧优先：`__lastRowsCount` 归给**那一帧自己**（`__lastRowsImg`），
  //     于是同一张图上反复调用（readDeck → slotBoxes → readDeck）读到的是同一个 floor。
  //     只有真的换了一帧，才把上一次的 floor 接过来当起点（= 原来的只增不减防抖）。
  if (__lastRowsImg === img) {
    nmin = Math.max(nmin, __lastRowsCount ?? 0);
  } else {
    if (__lastRowsCount) nmin = Math.max(nmin, __lastRowsCount);
    __lastRowsImg = img;
    __lastRowsCount = nmin;
  }
  for (const r of rows2) { r.count = nmin; }
  // 🔴🔴 **两排不能是同一排**（2026-10-01，真机带 roi 的帧实测抓到）：
  //     `byCount` 会把**同一排的不同行区间**当成两个独立簇（`pick` 取前 2 个就收下了），
  //     于是 rows2 有"两排"、缝中心却一模一样（同一排的缝当然重合）→ y=708/738。
  //     两排挤在一格里 ⇒ 10 个采样框一半互相重叠、一半落在草地上 → 读数全错，
  //     而 `ok:true` 会让它一路过关，日志上只看得到"格数不对"，排查方向全被带偏。
  //     这两条校验都是**几何事实**，不是新业务规则：
  //       ① 两排的缝中心不能相同（相同 = 同一排被数了两遍）；
  //       ② 上排（大格）与下排（小格）的 y 间距 ≈ 常量实测间距（70px），太近 = 选重了。
  if (rows2.length >= 2 && rows.length >= 2 && rows[0] && rows[1]) {
    const sameCenters = JSON.stringify(rows[0].centersRaw) === JSON.stringify(rows[1].centersRaw);
    const ySep = Math.abs(rows[1].y - rows[0].y) * H;
    const expect = Math.abs(DECK_ROWS[1].y - DECK_ROWS[0].y) * H;   // 实测 70px
    const sepOk = ySep > expect * 0.5 && ySep < expect * 1.8;
    if (sameCenters || !sepOk) {
      // 失败也把两排的缝中心带出去：这条校验拦的是"选重了排"，
      // 而它到底是不是真重，只有看这两串数字才判断得了。
      return {
        ok: false, rows: null, band,
        why: sameCenters ? `same_row_twice_${JSON.stringify(rows[0].centersRaw.map(Math.round))}` : `rows_too_close_${Math.round(ySep)}`,
        dbg: { nRows: rows2.length, raw: rows.map((r) => (r && r.centersRaw ? r.centersRaw.map((c) => Math.round(c)) : null)), sep: Math.round(ySep) },
      };
    }
  }
  // 收敛性校验：两排的 pitch 比例应当接近"格宽比例"（上排大格 / 下排小格 ≈ 1.4）
  //   单排兜底时没有"两排"可比，跳过这条（那时比 pitch 比例没有意义，会直接 NaN 拒掉）。
  // ⚠️ 2026-10-01：这里的 pitch 必须取**探测出来的**（`rows[].pitchRaw`）。
  //    原来取的是 `rows2[].pitch`，而那个值就是 `DECK_ROWS` 的常量本身 →
  //    比值恒等于 79.5/56.5 = 1.41 → 这条校验**永远为真**，是个空判据
  //    （写着"两排 pitch 比例应当接近 1.4"，实际一句都没拦）。
  const pr = rows2.length >= 2 && rows[0]?.pitchRaw && rows[1]?.pitchRaw
    ? rows[0].pitchRaw / rows[1].pitchRaw : 0;
  if (rows2.length >= 2 && pr && !(pr > 1.1 && pr < 1.9)) return { ok: false, why: "pitch_ratio_" + pr.toFixed(2), rows: null, band };
  return { ok: true, rows: rows2, why: "ok", band, roi: !!roi,
           tops: rows2.map((r) => [r.x0, r.pitch, r.size, r.count]),
           // 内部诊断（排查用）：每排剔完假缝还剩哪些格中心、聚类覆盖了哪些 y。
           // 只在临时探针里读，线上没人消费 —— 留着是为了"下次卡住不用再复制一遍这套逻辑"。
           dbg: { nRows: rows2.length, raw: (rows || []).map((r) => (r && r.centersRaw ? r.centersRaw.map((c) => Math.round(c)) : null)) } };
}

/**
 * 这一帧该用哪套卡组几何 —— **优先级：模型 > 像素缝探测 > 上一次记忆 > 常量**。
 *
 * ⚠️ 顺序是被真机事故定死的（2026-10-01）：天赋刷新把卡组从 7+7 挪成 2×5 且两排各右移一 pitch，
 *    而 `probeDeck` 里「x0 与兜底常数差距过大就采信常量」那句会把**过期常量**当成"缝探测的结果"，
 *    于是像素路和常量互相确认，把整排钉死在旧位置（首格框压在草地上，其余 4 格读到左邻格）。
 *    所以像素路**只能是兜底**，主路必须是模型，「模型答得离谱」宁可退回常量也不能退回"缝探测+常量互校"。
 *
 * @returns { rows, probed, why, … }  `why` ∈ opts | static | model-cells | probe | …（失败时）
 */
/**
 * 上一次**真探测成功**的卡组几何（含数出来的 count），跨帧复用。
 *
 * ⚠️ 为什么需要这个记忆：卡组栏的 `count` 只能从像素里数，数不准的代价是**按错格数采样**
 * （见过 7 格常量被拿去采样只有 5 格的屏幕）。而几何本身（y / pitch / size / 格数）
 * 在一局之内几乎不动，探测又允许失败（面板、死亡黑屏、加载页）。
 * 所以：**成功就记住，失败就复用上一次的** —— 这比回落写死常量诚实得多，
 * 而且 `stale:true` 会留在事件里，不会假装这一帧真的数过。
 */
let __lastDeckRows = null;

/**
 * 把 122B 给的「每排中心点」翻译成 `deckGeometry` 要的 rows。
 *
 * ⚠️ 这里**必须过闸，不能照单全收**：模型 geometries 一旦错，产物不是"识别不出"而是
 *    **按错位置采出一堆假槽位**（比读不到更坑 —— 日志上看是 valid 掉了，排查方向全被带偏）。
 *    四条闸，任一条不过 → 返回 null → 交给兜底像素路（而不是硬用）：
 *    ① **配排**：每排取 y 最接近常量那一行，|Δy| > 3% 视口当作这一排没指到（别硬凑）；
 *    ② **格数**：≥3 且 ≤ 该排常量 `count`（上溢 = 又是"半 pitch 图标被当成缝"那类假格）；
 *    ③ **落点**：每格 x 必须落在视口 0.25~0.9（卡片在底部中间那一段，别让它报去天上）；
 *    ④ **间距**：首末推出的 pitch 与常量 pitch 相对误差 ≤ 35%（布局真变了才会超）。
 *
 * @param cellsRows `[{y, cells:[x…]}]`（layout.parseDeckCells 的输出）
 * @returns rows | null
 */
function modelRowsToGeometry(cellsRows, img) {
  if (!Array.isArray(cellsRows) || cellsRows.length < 2) return null;
  const out = [];
  for (let r = 0; r < DECK_ROWS.length; r++) {
    const c = DECK_ROWS[r];
    let best = null, bd = Infinity;
    for (const row of cellsRows) {
      const d = Math.abs((row.y ?? NaN) - c.y);
      if (Number.isFinite(d) && d < bd) { bd = d; best = row; }
    }
    if (!best || bd > 0.03) return null;
    const n = (best.cells || []).length;
    if (n < 3 || n > c.count) return null;
    for (const x of best.cells) if (!(x >= 0.25 && x <= 0.9)) return null;
    const pitch = n >= 2 ? (best.cells[n - 1] - best.cells[0]) / (n - 1) : 0;
    if (!(pitch > 0) || Math.abs(pitch - c.pitch) / c.pitch > 0.35) return null;
    out.push({ y: c.y, x0: best.cells[0], pitch, size: c.size, count: n });
  }
  return out;
}

export function deckGeometry(img, opts = {}) {
  // ⚠️ `geoWhy` **每条分支都必须带**：`hud_deck` / `petal_names` 事件直接把它打进日志，
  //    缺一条分支就等于"模型主路生效了"这件事在日志里**永远看不见**（退化了也看不见）。
  if (opts.rows) return { rows: opts.rows, probed: false, why: "opts", geoWhy: "opts" };
  if (opts.staticOnly) return { rows: DECK_ROWS, probed: false, why: "static", geoWhy: "static" };
  // ★ 主路：122B 直给的槽位几何（2026-10-01 用户定调「不要根据像素识别，直接让模型定位」）。
  //   过闸才用，不过闸就掉回下面的像素缝探测 —— 而不是拿假几何硬采。
  const cellsRows = opts.cells;
  if (Array.isArray(cellsRows) && cellsRows.length >= 2) {
    const rows = modelRowsToGeometry(cellsRows, img);
    if (rows) return { rows, probed: true, why: "model-cells", geoWhy: "model-cells", cells: cellsRows };
  }
  const p = probeDeck(img, opts.cells ? { ...opts, cells: undefined } : opts);
  // band/roi 一路带出去：**"这一帧用的是模型给的框还是常量带"** 必须能在事件里看到，
  // 否则「区域分类到底生效没有」就只能靠猜（这个项目已经栽过很多次"看不出来"的亏）。
  if (p.ok) {
    __lastDeckRows = p.rows;
    return { rows: p.rows, probed: true, why: "probe", geoWhy: "probe", band: p.band, roi: p.roi, n: p.rows[0]?.count ?? null };
  }
  // 🔴 探测失败时**不要直接回落 DECK_ROWS**：那是写死的格数（历史值 7），
  //    而 florr 的卡组栏是随解锁/UI 改版变的（现在实测就是 5 格）。
  //    回落成错的格数 ≠ "认不出来"，而是在错位置采样出一堆假槽位，静默且更坑。
  const used = __lastDeckRows || DECK_ROWS;
  return {
    rows: used, probed: false, why: p.why, band: p.band, roi: p.roi,
    n: used[0]?.count ?? null,
    stale: !!__lastDeckRows,        // true = 用的是上一帧的记忆值，这一帧并没数出来
    fellBack: !__lastDeckRows,      // true = 连记忆都没有，只能退回写死常量
    geoWhy: p.why,
  };
}
/** 每排的槽位数（可被 opts.rows 覆盖，供"槽位又解锁了"时快速改数而不用动几何）。 */
const rowCount = (g, r, opts) => (opts?.rows?.[r]?.count ?? g.count ?? 5);

/**
 * 稀有度底色参考表（**权威**，florr.io 官方配色：普通绿、罕见黄、稀有蓝、史诗紫、
 * 传说红、神话青、究极粉、超极荧光绿 —— 中文 wiki 与英文 wiki 一致，用户 2026-09-22
 * 也明确纠正过"黄色的是罕见"）。
 *
 * ⚠️ 历史坑：曾经这里**只写了「普通=绿」一组**，其余全靠模型 `nameDeck` 顺手回报的
 * 底色→稀有度映射落进 `hud-colors.json`。结果模型把黄/蓝/紫**全部学成了"普通"**
 * （实测 16 条学习记录里只有绿色对，其余全错），而且把绿色错配成"普通"也顺带错了
 * —— 整个稀有度识别是瘫痪的。
 *
 * 修法：① 这里补全**全部 8 档**真实配色（每个档给多个真机实测过的参考点，容差 28 覆盖
 * 明度/饱和度变体）；② `rarityOf` **先查本表、命中即返回**，learned 表只补充本表没覆盖的
 * 颜色，这样即使 learned 表被污染也污染不到权威结论。
 *
 * 参考点来源：回扫历史 `petal_names` 事件里出现的底色，按 wiki 配色反推档位后填入
 * （例：黄绿 `#d0d060`/`#e0d060`/暗黄绿 `#a0a050` = 罕见；蓝 `#4050c0`/`#5050c0` = 稀有；
 * 紫 `#6020b0`/`#7020c0`/`#502090` = 史诗；浅绿 `#80d060` = 普通）。
 */
//
// ── 🔴 2026-09-27 改版：**判定不再经过名字** ──
//   上面那条"补全 8 档参考色"的修法止血了，但它的形状还是**枚举 + 盒子**：
//   先有"这一档叫什么"，再看颜色落不落进这一档挂的 ±28 方块里。三个毛病治不掉：
//     ① 判定依赖名字 —— 8 档里只有 4 档有实测样本，没样本的档永远认不出来；
//     ② 盒子不是度量 —— L∞ 把"色相偏"和"明度偏"同等对待，而且一个颜色能同时落进两个盒子，
//        胜负由数组顺序决定；
//     ③ 认不出就退回 learned 字典去**猜**，而那条字典正是污染源。
//   现在改成：**颜色就是一个 RGB 向量，问它离哪个锚点最近、近多少**（见 `colorvec.mjs`
//   文件头那三条实测标定）。下面这些数据**一个字节都没改**，只是不再当"枚举"用了 ——
//   它们是**种子锚点**：向量空间里挂了标签的参考点。名字是标签，不是判定的输入。
//
// ⚠️ `rank` 是锚点上的一个**数字属性**（换装要"更高稀有度"时用），它不是判定输入，
//    也不参与"这个颜色属于哪一档" —— 判定只看距离和边距。
const SEED_ANCHORS = [
  { label: "普通", rank: 0, refs: [[128, 208, 96], [128, 208, 112], [128, 224, 96]] },   // 浅绿（Common）
  { label: "罕见", rank: 1, refs: [[208, 208, 96], [224, 208, 96], [160, 160, 80], [208, 208, 112]] }, // 黄/黄绿（Unusual）
  { label: "稀有", rank: 2, refs: [[64, 80, 192], [80, 80, 192], [64, 64, 208], [48, 64, 144], [64, 64, 160]] }, // 蓝（Rare，含深蓝变体 #304090/#4040a0）
  { label: "史诗", rank: 3, refs: [[96, 32, 176], [112, 32, 192], [80, 32, 144], [96, 32, 192], [64, 32, 112], [96, 32, 160]] }, // 紫（Epic）
  { label: "传说", rank: 4, refs: [[224, 32, 32]] },                                       // 红（Legendary）
  { label: "神话", rank: 5, refs: [[32, 192, 192]] },                                      // 青（Mythic）
  { label: "究极", rank: 6, refs: [[224, 96, 160]] },                                      // 粉（Ultra）
  { label: "超极", rank: 7, refs: [[64, 224, 64], [40, 200, 64]] },                       // 荧光绿（Super）
];

/** 种子锚点摊平（每个参考色 = 向量空间里的一个挂标签的点）。 */
export const RARITY_ANCHORS = SEED_ANCHORS.flatMap(({ label, rank, refs }) =>
  refs.map((vec) => ({ vec, label, rank, src: "seed" })));

// ── 🔴 `loadColors` / `mergeColors` / `colorPairs` 已于 2026-09-27 **删除** ──
//   它们维护的是一张「色号 → 稀有度名」的字典（盘上 `hud-colors.json`），
//   而这张字典正是稀有度判错的**污染源**：
//     · 模型把黄/蓝/紫**全部学成"普通"**（实测 16 条学习记录里只有绿色对）；
//     · 同一个 #409050（草地背景）被先后学成 普通/罕见/神话 **三档** —— 因为它每次都只"见过一次"。
//   替代它的是 `colorvec` 的**锚点**：从认出身份的卡牌身上长出来，进门要过三道闸
//   （必须认出是哪张卡 / 见过 ≥2 次 / 向量空间不反对），并且跨 run 落盘。
//   ⚠️ 别把它们加回来：形状上是"越跑越准"，实际上是"越跑越脏"，因为它没有任何反对意见的来源。

export const hexOf = (c) => (c ? `#${c.map((v) => v.toString(16).padStart(2, "0")).join("")}` : null);

/**
 * 这个值是不是一个**稀有度名**（而不是色号 / "?"）。
 * rarityOf 在"底色没见过"时返回的是色号本身（#xxxxxx），别把它当稀有度用。
 */
export const isRarityName = (v) =>
  typeof v === "string" && v.length > 0 && v !== "?" && v !== "null" && !v.startsWith("#");

/** 权威锚点**本身**认不认得这个颜色（不含运行时长出来的锚点）。 */
function inRarityTable(bg) {
  if (!bg) return false;
  return cv.isKnownColor(cv.vecOf(bg), RARITY_ANCHORS);
}

const satOf = (c) => (c ? Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]) : 0);

/**
 * 🔴 **杂色过滤**（2026-09-25 加）：`slotBg` 挑的是"占比最大的**有颜色**的簇"，
 *    但它**不一定是稀有度底色** —— 实测踩到三类冒牌货：
 *      · **草地背景** `#409050`=(64,144,80)，卡片没画出来/正在淡入时它占主导；
 *      · **卡片图标色(暗)** `#503020`=(80,48,32)，图标比底色面积大时它占主导；
 *      · **卡片图标色(亮)** 夹具里出现的金黄 `#f0d040`=(240,208,64)，饱和度高达 176。
 *    后果不是"少读一格"而是**稀有度判错**：谁也不认得它 → 落到被模型污染的 learned 表 →
 *    同一个 `#409050` 被先后学成 普通/罕见/神话 三档（40 帧 560 格实测里就是这个样子）。
 *
 * 判据：**只用权威配色表认不认得**。
 *    ⚠️ 别改成"饱和度高就是底色" —— 上面第三类（金黄图标 sat=176）专门打脸这条：
 *    图标色也可以非常饱和，而稀有度**只由 florr 的固定配色决定**，是个枚举不是连续量。
 *    也别加 sat 下限去"保护"暗色：深紫 (64,32,112) 这类合法暗变体 sat 只有 80，
 *    它靠的是"在权威表里"这条，不是靠 sat。
 * 实测支撑（40 帧 560 格）：真稀有度底色 455 个**全部**命中权威表；冒牌货 105 个
 *    **全部**不在权威表 —— 按"在不在表"判即可 100% 分开，不需要第二个条件。
 *    ⚠️ learned 表**不参与**这个判断：它自己就是污染源，拿它当"认得"的依据等于没过滤。
 */
export function isJunkBg(c) {
  if (!c) return false;
  return !inRarityTable(c);
}

/**
 * 这个底色是**哪一档** —— 现在是向量空间里的**最近邻查询**（2026-09-27 改版）。
 *
 * @param {number[]} bg
 * @returns {string} 稀有度名，或 `"?"`（认不出 —— **绝不猜**）。
 *   ⚠️ 认不出时**不查任何字典**：旧的「色号 → 稀有度名」字典已删除（它是污染源，见上方）。
 *   现在"认不出"的唯一补救是让锚点集长大 —— `mergeCardAnchors`（先看清楚是哪张卡，
 *   再拿它的颜色建锚点），进门过三道闸。
 */
function rarityOf(bg) {
  if (!bg) return "?";
  const got = cv.identify(cv.vecOf(bg), anchorsFor());
  return got.label || "?";
}

/**
 * 认不出时给一个**稳定身份**（同一片颜色每次得到同一个 id），让账本照旧能分组。
 *
 * 顺带导出色号→向量的转换：daemon 手里的底色是**色号**（事件里存的是 `#6020b0`），
 * 转一道才能进向量空间。转换只有这一个入口，别在各处自己 parse。
 * 这是"不再猜名字"的另一半：没有名字，但**不是没有身份**。
 */
export function colorIdOf(bg) {
  const v = cv.vecOf(bg);
  return v ? cv.quantId(v) : null;
}

/** 色号 → RGB 向量（事件里存的是色号，转一道才能进向量空间）。 */
export const vecOfHex = (h) => cv.vecOfHex(h);

/** 当前生效的锚点集 = 种子锚点 + 运行时从卡牌长出来的锚点。 */
const _extraAnchors = [];
let _anchorsCache = null;
const anchorsFor = () => (_anchorsCache ||= [...RARITY_ANCHORS, ..._extraAnchors]);

/**
 * ★ 把**卡牌观测**长成锚点（"模型通过查看具体的卡牌细节构建颜色↔稀有度关系"的落点）。
 *
 * 一条观测 =（底色向量 + 卡名 + 稀有度 + 图标指纹）。卡名/稀有度来自"看那张卡"
 * （识别器读字 / 模型看卡图），颜色来自像素 —— 两边在同一格对齐，于是
 * "什么颜色对应什么稀有度"是**从卡牌数据里长出来的**，不是人写的枚举。
 *
 * ⚠️ 进门要过 `admitAnchor`：向量空间说"这个颜色分明是另一档"的一律拒 ——
 *    这就是旧 learned 表污染的形状，只是这次有闸。
 *
 * @returns {{added:number, rejected:Array, n:number}} `rejected` 带 `why`，落事件里看得见
 */
export function mergeCardAnchors(cards, opts) {
  const r = cv.anchorsFromCards(cards, { anchors: anchorsFor(), ...(opts || {}) });
  if (r.added) {
    _extraAnchors.length = 0;
    for (const a of r.anchors) if (a.src !== "seed") _extraAnchors.push(a);
    _anchorsCache = null;                       // 让 anchorsFor 重新拼
  }
  return { added: r.added, rejected: r.rejected, n: anchorsFor().length };
}

/** 锚点集的快照（排查用：一眼看出哪些锚点是种子、哪些是长出来的）。 */
export function anchorSnapshot() {
  return anchorsFor().map((a) => ({ label: a.label, rank: a.rank, src: a.src, vec: a.vec, name: a.name || null }));
}

/** 只导出**从卡牌长出来**的那部分（种子锚点在代码里，不用落盘）。 */
export function cardAnchors() {
  return _extraAnchors.map((a) => ({ vec: a.vec, label: a.label, rank: a.rank, src: a.src, name: a.name || null, icon: a.icon || null, seen: a.seen || 1 }));
}

/** 锚点集上限：只卡"长出来的"那部分，种子锚点不算。防止跑几个月把文件撑爆、也防止查询变慢。 */
export const MAX_CARD_ANCHORS = 400;

/**
 * 把落盘的锚点装回内存。
 *
 * 🔴 **装回去的时候要重新过一遍准入闸** —— 盘上的文件是上一轮写的，但
 *   ① 它可能被人手改过；② 更现实的是：**以前写进去的时候向量空间里还没有后来那些锚点**，
 *   于是"当时不冲突"的一条，现在可能跟别的锚点打架了。重过一遍闸，冲突的直接丢掉。
 *   ⚠️ 这里 `requireCard:false`：卡名那一关它早就过了（没有卡身份的压根写不进来），
 *      但**向量那一关必须重跑**，那才是要紧的。
 *
 * @returns {{n:number, dropped:Array}} `dropped` 带 `why`，落事件里看得见
 */
export function loadCardAnchors(rows) {
  // 盘上的字段名是**存下来**的形状（`vec` / `label`），`anchorsFromCards` 吃的是
  // **观测**的形状（`bg` / `rarity`）—— 在这里转一道，别让两套字段名各自漂移。
  const asCards = (rows || []).map((r) => ({
    bg: r.vec, rarity: r.label, name: r.name, icon: r.icon, count: r.seen, rank: r.rank, src: r.src || "card",
  }));
  const r = cv.anchorsFromCards(asCards, {
    anchors: RARITY_ANCHORS, requireCard: false, minSeen: 1,
  });
  let list = r.anchors.filter((a) => a.src !== "seed");
  // 超上限就丢**最早**的（数组的头） —— 新看到的配色比很久以前的老变体更有用。
  let overflow = 0;
  if (list.length > MAX_CARD_ANCHORS) { overflow = list.length - MAX_CARD_ANCHORS; list = list.slice(overflow); }
  _extraAnchors.length = 0;
  for (const a of list) _extraAnchors.push(a);
  _anchorsCache = null;
  return { n: anchorsFor().length, card: _extraAnchors.length, dropped: r.rejected, overflow };
}

/** 读盘（`fs` 由调用方注入，跟 `loadColors` 一个写法）。 */
export async function loadAnchors(path, fs) {
  try {
    const rows = JSON.parse(await fs.readFile(path, "utf8"));
    return Array.isArray(rows) ? loadCardAnchors(rows) : { n: anchorsFor().length, card: 0, dropped: [], overflow: 0, why: "not_array" };
  } catch { return { n: anchorsFor().length, card: 0, dropped: [], overflow: 0, why: "no_file" }; }
}

/** 写盘。只写**长出来的**那部分（种子锚点在代码里，写进去只会让两份真相打架）。 */
export async function saveAnchors(path, fs) {
  const rows = cardAnchors();
  try { await fs.writeFile(path, JSON.stringify(rows, null, 1)); return { ok: true, n: rows.length }; }
  catch (e) { return { ok: false, n: rows.length, why: String(e?.code || e?.message || e) }; }
}

// ---------------------------------------------------------------- 经验条

/**
 * 读经验条。返回 { ok, ratio, level?, barBox, fillX, why }。
 * ratio 是**这一级内的进度** 0..1（不是总经验）。
 *
 * 定位思路：经验条 = 一个"横长条形的黑色圆角框"，在画面左上、名字条下方。
 * 不用名字条颜色去锚（名字条颜色会随等级/皮肤变），直接用**形状**筛：
 *   宽 5.5%~13% W、高 1.2%~3.5% H、中心在左 1/4 内。
 * 名字条的上下描边会被"高太小"滤掉，名字条整体会被"高太大"滤掉，头像圆被"宽高比"滤掉。
 */
export function readXp(img, opts = {}) {
  const W = img.width, H = img.height;
  // 搜索框：**优先用 `opts.roi`**（区域分类给的粗框），没给就用实测的左上那块。
  // 经验条搬了家的话，常量框不会报错、只会一直 `no_bar` —— 这正是要接区域分类的原因。
  const roi0 = Array.isArray(opts.roi) && opts.roi.length === 4 ? opts.roi : null;
  // 太小的框不采信：经验条本身就要"宽 5.5%~14% W"，框比它还窄就没戏
  const roiOk = !!roi0 &&
    (roi0[2] - roi0[0]) * W >= Math.max(60, Math.round(0.08 * W)) &&
    (roi0[3] - roi0[1]) * H >= Math.max(20, Math.round(0.03 * H));
  const roi = roiOk ? roi0 : null;
  const box = roi
    ? [Math.round(roi[0] * W), Math.round(roi[1] * H), Math.round(roi[2] * W), Math.round(roi[3] * H)]
    : [0, Math.round(0.09 * H), Math.round(0.26 * W), Math.round(0.26 * H)];
  const m = pixels.toMask(img, isDark, box);
  const comps = pixels.labelComponents(m.mask, m.w, m.h, { minSize: 80 })
    .map((c) => ({ ...c, x0: c.x0 + m.x0, y0: c.y0 + m.y0, x1: c.x1 + m.x0, y1: c.y1 + m.y0 }))
    .map((c) => ({ ...c, w: c.x1 - c.x0 + 1, h: c.y1 - c.y0 + 1 }));

  const cand = comps.filter((c) =>
    c.w / W >= 0.055 && c.w / W <= 0.14 &&
    c.h / H >= 0.010 && c.h / H <= 0.034 &&
    c.w / c.h >= 6.5 &&
    // "在画面左 1/4 内"这条是给**常量框**兜的（防右边别处的长条）。既然 roi 已经把
    // 搜索范围限死在那一块了，这条就该让位 —— 否则经验条挪到别处时 roi 也救不回来。
    (roi ? true : (c.x0 + c.x1) / 2 < 0.25 * W));
  if (!cand.length) return { ok: false, why: "no_bar", box, roi: !!roi, comps: comps.map((c) => [c.w, c.h]) };

  // 第二个判据：框内应当**基本只有两种东西** —— 黄的填充 + 近黑的空槽。
  // 名字条的描边也是"横长条+近黑"，但它内部是亮绿底 + 白字，这一项能把它挡掉。
  const inner = (c) => {
    let d = 0, f = 0, t = 0;
    for (let y = c.y0 + 3; y <= c.y1 - 3; y++) {
      for (let x = c.x0 + 3; x <= c.x1 - 3; x++) {
        const p = pixels.rgbAt(img, x, y);
        if (!p) continue;
        t++;
        if (isDark(p)) d++;
        else if (isFill(p)) f++;
      }
    }
    return t ? (d + f) / t : 0;
  };
  const scored = cand.map((c) => ({ c, k: inner(c) })).filter((o) => o.k >= 0.45);
  if (!scored.length) return { ok: false, why: "no_bar_inner", box, roi: !!roi, comps: cand.map((c) => [c.w, c.h]) };

  // 多个候选时取最宽的（经验条最长）
  const bar = scored.sort((a, b) => b.c.w - a.c.w)[0].c;
  const ix0 = bar.x0 + 3, ix1 = bar.x1 - 3;
  const iy0 = bar.y0 + 3, iy1 = bar.y1 - 3;
  let fillX = ix0;
  for (let x = ix0; x <= ix1; x++) {
    let f = 0, tot = 0;
    for (let y = iy0; y <= iy1; y++) {
      const p = pixels.rgbAt(img, x, y);
      if (!p) continue;
      tot++;
      if (isFill(p)) f++;
    }
    if (tot && f / tot >= 0.25) fillX = x;      // 该列大部分是黄的 → 算已填充
  }
  const ratio = Math.max(0, Math.min(1, (fillX - ix0) / Math.max(1, ix1 - ix0)));
  return { ok: true, ratio, barBox: [bar.x0, bar.y0, bar.x1, bar.y1], fillX, barW: bar.w,
           box, roi: !!roi };
}

// ---------------------------------------------------------------- 等级数字（识别器读，不是模型读）

/**
 * ★ 等级数字画在**经验条正中** —— 所以不需要另找锚点，`readXp()` 给的 `barBox` 就够。
 *
 * 真帧实测（2026-09-26 @1910×842，4 张局内帧完全一致）：
 *   `readXp().barBox` = `[114,130,278,147]`（宽 164 / 高 17）
 *   `28级` 的字身      = `[177,133]-[210,147]`（宽 33 / 高 14）
 *   → **横向居中**在条上（字心 193.5 ≈ 条心 196），纵向也基本居中。
 *   那个数字压在"填充 / 空槽"的分界上（实测填充 0.42 时数字正好骑在分界），
 *   所以它是"白字 + 深描边"，两种底色上都要能认 —— 识别器不受影响。
 *
 * 半宽取 `max(38, 0.28×条宽)`：38 是给三位数级（`100级` ≈ 48px 宽）留的余量；
 * 0.28 来自实测"字宽 33 / 条宽 164 ≈ 0.20"再加两侧余量。
 *
 * ★ 竖向半高 = `round(条高/2) + LEVEL_BOX_PAD_V`，**这个常数是量出来的，不是挑的**
 *   （2026-10-02 真帧矩阵实测，11 张黄底 + 12 张黑底 + 2 张夹具 + 4 张粘连帧）：
 *
 *   | 余量 | 黄底真帧(27级)            | 黑底真帧(28级)   | 粘连夹具(20/11/21级) |
 *   |------|---------------------------|------------------|----------------------|
 *   | 2    | ✗ 众值 2（框切进条内）    | ✓ 100% 证据      | 粘连 8 票            |
 *   | **3**| **✓ 100% 证据 / 11-11 一致 / 众值 27** | **✓ 100% / 12-12** | **粘连 2 票**  |
 *   | 4（旧）| ✗ **众值 274、粘连 28 票、证据 15%** | ✓ 100% | 粘连 9 票 |
 *   | 5    | ✗ 众值 274、粘连 13 票     | ✓ 100%           | 粘连 10 票           |
 *   | 6    | ✓ 97% / 10-11             | ✓ 100%           | 粘连 6 票            |
 *
 *   为什么旧值 +4 会炸：经验条接近满时，`27级` 这几个字压在**黄色填充**上（不是黑底），
 *   识别器会把「级」当成数字吃掉 → `274`/`279`。±1px 就能让三档倍率整体翻到粘连区。
 *   这是"没有右边界证据"的读数，本该被下面的护栏挡掉；但**它还能被采信**（旧代码只看票数不看证据，
 *   见 `pickLevelRead` 的例外②），于是被写进记账 → 跳幅 246 > `LEVEL_RESYNC_MAX` → 拒收。
 *
 *   ⚠️ 所以竖向余量**不能单独相信**：余量 3 是关键（全组唯一全对），而它旁边 ±1 就是坑。
 *      真正兜底的是 `pickLevelRead` 的"无证据读数不进记账"，几何只是让**正常路径**走对。
 *      改这个常数请一并跑 `test-ocr.mjs` ⑥ 的真帧段（黄底/黑底两组都在里面）。
 */
export const LEVEL_BOX_PAD_V = 3;

export function levelBox(barBox) {
  const [x0, y0, x1, y1] = barBox;
  const cx = Math.round((x0 + x1) / 2), cy = Math.round((y0 + y1) / 2);
  const halfW = Math.max(38, Math.round((x1 - x0) * 0.28));
  const halfH = Math.round((y1 - y0) / 2) + LEVEL_BOX_PAD_V;
  return [cx - halfW, cy - halfH, cx + halfW, cy + halfH];
}

/**
 * 从任意文本里抠出等级数：`"28级"` / `"28"` / `28` → `28`；抠不出 → `null`。
 *
 * 两个用途共用同一个函数（有意的）：
 *   ① 洗**识别器**的读数（图上那一行是 `28级`）；
 *   ② 洗**模型**回报的 `stats.level` —— 实测 3b 绝大多数时候回的是**字符串** `"14级"`
 *      （一份日志里 99 次字符串 / 66 次数字），而旧代码用 `typeof st.level === "number"` 卡，
 *      **字符串形态整个被静默丢掉了**。
 */
export function parseLevelText(s) {
  const m = String(s ?? "").match(/(\d{1,3})/);
  return m ? Number(m[1]) : null;
}

/**
 * 这条读数有没有**右边界证据** —— 数字串后面紧跟着一个非数字。
 * `28级` ✓ / `20$` ✓ / `203` ✗ / `2132` ✗ / `①13` ✗ / `Lv 28` ✗ / `""` ✗
 *
 * 为什么需要它（2026-09-26 逐帧像素实测；上一版没有这道判据，代价是**整轮等级记账被污染**）：
 *   等级那一行是 `NN级`，而**「级」这个像素字会被识别器当成数字吃掉** —— 实测
 *   `20级`→`203`/`204`（3 帧）、`11级`→`113`/`1135`（2 帧）、`21级`→`214`（1 帧）：
 *   误读的形状是**真值 + 一个粘连的尾数字**，而且三档倍率会犯同一个错（多倍率投票挡不住）。
 *   危险在于"真值 20 被读成 204"在数值上与真正的 204 级**无法区分**，而它比真值大一个数量级，
 *   于是旧代码的"跳级就算重新对齐"会把它当真值写进基线 → 之后所有真实读数（20…28）都变成"回退"
 *   而被拒 → **等级记账整轮卡死**（升级曲线、`lastLevelUpAt` 排期、`bestLevel` 全废）。
 *
 * 唯一能区分两者的东西：**识别器有没有看见数字的右边界**（那个「级」）。
 * 看见了（读成 `级` / `$` / `：` 都算）→ 数字到哪儿结束是确定的，位数可信；
 * 只吐出一串纯数字 → 很可能把「级」也当成了数字，位数不可信。
 *
 * ⚠️ 这是**证据强弱**，不是硬性门槛：万一界面语言被切成英文（等级行变成 `Lv 28`），
 *    所有票都不带证据 —— 那时退回"按票数排"的旧次序，由记账层的护栏（`LEVEL_RESYNC_MAX`）兜住，
 *    宁可少用一次识别器，也不能凭空拒掉全部读数。
 */
export function levelReadClosed(text) {
  // `(?=\D)` = 后面那个字符不是数字。数字串在末尾（后面没字符）、或后面还是数字 → 没有右边界证据。
  return /\d{1,3}(?=\D)/.test(String(text ?? ""));
}

/**
 * 「重新对齐」允许的最大跳幅。
 *
 * 真值跳级的成因只有一个：**中间有几步没读到**（面板挡住经验条 / 那几帧没凑够票）——
 * 那是以"级"为单位的个位数。而实测的**误读**跳幅是 +183 / +184 / +194（`20级` 被读成 `203`/`204`），
 * 两者差两个数量级，所以一个 5 级的上界就能干净切开，不必引入别的机制。
 * 超过上界的跳级 = "这条读数不可信"，**基线不动**（而不是跟着它跑到三位数去）。
 */
export const LEVEL_RESYNC_MAX = 5;

/**
 * 「基线自锁」出口的门槛：同一个"跳幅过大"的识别器读数**连续**被拒多少次之后，
 * 认定错的是基线而不是读数（判据见 `classifyLevelRead` 的函数头）。
 *
 * 为什么是 3：模型的误读是抖动的、识别器的真值是稳定的 —— 取 3 意味着"随便哪一帧的异常
 * 读数都不可能触发它"（要连中三次同一个值，且位数还要与基线相同）。实测那一轮的
 * `14→23` 连续出现了 33 次，而粘连误读 `15→233` 虽然也连续（5 次）但**位数变了**，被另一条挡住。
 */
export const LEVEL_RESYNC_REPEATS = 3;

/** 参与投票的放大倍率。原始字高只有 13~14px；6~10 倍都读得出，但**各倍率会犯不同的错**。 */
export const LEVEL_SCALES = [6, 8, 10];

/**
 * 🔴 **粘连归并**：把 `233` / `234` 这类「真值后面多粘了一位」的票，并到那个**更短的**前缀上去
 * （`23`）。这是 2026-09-26 线上**等级记账自锁**的出口 —— 判据见 `readLevel` 函数头那一整段，
 * 这里只写实现的前提（两条都省不掉）：
 *
 *  ① 前缀必须**有某一票恰好等于它**，而且那一票**带右边界证据**（认出了「级」→ 位数可信）。
 *     光看"所有读数的最长公共前缀"是不够的：`level11-glued-113` 那一帧读的是 `113` / `1135`
 *     —— 粘掉的是"11"，公共前缀就是 `113`，归并会当场把 113 当成等级写下去。
 *  ② 前缀**至少两位**。一位数前缀和"前导位被吃掉"在读数上长得一模一样
 *     （`level21-glued-214` 那帧 x6 读的就是 `2级`）：`2` 既可能是真值也可能是残值，
 *     没法分辨，所以**不下结论**（交给记账层 + 模型兜底）。
 *
 * 为什么这个方向是安全的：归并只会把**更长**的读法并给**更短**的前缀，结果必然 ≤ 任何原始读数。
 * 万一归并错了（真值是三位数、前缀只有两位），那个偏小的值会被记账层的"等级只增不减"拒掉，
 * 而不是被写进基线 —— **偏小会被拒，偏大才会污染**，而这一步只可能偏小。
 *
 * @param {Map<number, {num:number, votes:number, conf:number, closed:number}>} tally
 * @returns {Map} 归并后的表（没有任何一条前提成立时原样返回）
 */
export function mergeGluedVotes(tally) {
  const entries = [...(tally instanceof Map ? tally.values() : [])];
  if (entries.length < 2) return tally;
  // ① 所有读数的最长公共数字前缀
  let prefix = String(entries[0].num);
  for (const t of entries.slice(1)) {
    const k = String(t.num);
    let i = 0;
    while (i < prefix.length && i < k.length && prefix[i] === k[i]) i += 1;
    prefix = prefix.slice(0, i);
  }
  if (prefix.length < 2) return tally;   // ② 一位数前缀 = "前导位被吃掉"的形状，不下结论
  // 由最长公共前缀的定义，每条读数必然等于它或以它开头；为省事直接全并，不必再筛一遍。
  const attested = entries.some((t) => String(t.num) === prefix && t.closed >= 1);
  if (!attested) return tally;           // ① 前缀本身没有任何一票认出右边界
  const base = { num: Number(prefix), votes: 0, conf: 0, closed: 0, merged: 0 };
  for (const t of entries) {
    base.votes += t.votes;
    base.conf = Math.max(base.conf, t.conf);
    if (String(t.num) === prefix) base.closed += t.closed;
    else base.merged += t.votes;         // 被并进来的那些"多粘了一位"的票
  }
  return new Map([[prefix, base]]);
}

/**
 * ★ 用专用文字识别读等级数字 —— **等级的唯一可信来源**。
 *
 * 为什么必须换掉"模型回报等级"（2026-09-26 真帧实测，代价是 230 次误杀）：
 *   florr 的等级用的是**像素风字体**，那个 `8` 在 3B 眼里就是 `3` —— 真值 `28级`
 *   被稳定答成 `23级`/`23`（8 轮日志里 899 次，占全部等级回报的 43%）。
 *   而记账里有一道"等级只能 +1"的跳级护栏（本意是挡"画面跑偏到别的网页上读 HUD"），
 *   于是它拦下的其实是**正确值**：`level_up_rejected` 230 次，`from→to` 全是 `→23`。
 *   后果：`level_up` 事件、升级时刻（`lastLevelUpAt` —— 天赋点数的排期就靠它）、
 *   `gameStats.best.level`、经验曲线里的 `level` 字段**全是错的**。
 *
 * 识别器为什么可信（同一批真帧实测）：
 *   · 6/8/10 三个倍率在 **14 张真帧**上有 **13 张**凑出 ≥2 票一致，且**一致的值全部是真值 28**；
 *   · 唯一没凑够票的那张是 `[28×1, 2×1, 23×1]` —— 注意 `x10` 那一票读的正是 `23`，
 *     即**识别器在低倍率下会犯和 3B 一样的 8→3 错**。所以"多倍率投票"是必需的，不是锦上添花；
 *   · 下面那条**单调性**还能把这帧救回来（等级只增不减 → `2`/`23` 两票直接作废）；
 *   · 成本：离线、一次进程 ~100ms、**不调模型**。
 *
 * 采信门槛（两档，故意的）：
 *   · `≥2` 票一致 → 采信；
 *   · **单票**只有在"说的就是没变"（`=== prev`）时才采信 —— 单票说"没变"判错的代价是零
 *     （本来就该是 `prev`），而单票说"变了"判错会污染升级曲线，必须凑够 2 票。
 *     与 `ocr.mjs::voteSlots` 给单票开高门槛口子是同一种思路。
 *   · 单调性：`prev` 已知时，**读出来比它小的票全部作废**（同一账号等级只增不减）。
 *     这是白捡的过滤器，专门挡 `8→3`、`28→2` 这类"变小"的误读。
 *   · ★ 上面这些之前还有一道**粘连归并**（`mergeGluedVotes`）—— 见下面那段。
 *
 * 🔴 粘连归并是**线上自锁事故**逼出来的（2026-09-26 晚，7 号 daemon 日志实证）：
 *   那一轮的读数分布（26 条 `level_ocr_weak`，共 78 票）是
 *     `23级` 21 票 / `29级` 16 票 / `233` 17 票 / `2335` 9 票 / `2338` 6 票 / `234` 6 票
 *   ——**25/26 帧至少有一档认出了「级」**。真值肉眼确认就是 `23级`（`fixtures` 里那套裁剪法）。
 *   而带「级」的那一票**每次都是 `votes:1`**（三档里只有一档读得出它），于是被 `≥2 票`
 *   判成 `weak_vote` → **退回模型**；模型在 3B 上把这行读成 13/14/15/16/25/5
 *   （20 条 `level_model_mismatch` 里 `model=14` 占 14 条）。基线就这样被模型写成 14，
 *   而真值是 23 → `14→23` 的跳幅 9 > `LEVEL_RESYNC_MAX` → 永久 `reject`（115 条）
 *   → **prev 再也不可能被纠正**，整轮 `level_up` 只记到 1 次（14→15）。
 *
 *   为什么靠"归并"而不是"给带证据的单票开口子"：后者试过，当场被夹具挡下来 ——
 *   `level21-glued-214.png` 那一帧 x6 读的是 `2级`（**把前导的「1」掉了**）：它也带右边界证据，
 *   但值残缺。所以"带证据"只能证明**位数**可信，不能证明**数值**可信。
 *   真正够格当证据的是**两个读法互相解释**：`233` 是 `23` 后面多粘了一位，
 *   而 `23级` 恰好证明"这个 `23` 是真的" —— 一边给出位数、一边给出数值，缺一不可。
 *   那个残缺的 `2级` 之所以被挡住，正是因为没有任何一票能去尾位得到 `2`。
 *
 *   归并本身的门槛见 `mergeGluedVotes` 的函数头（两条：前缀要**恰好有票读过**且带证据、前缀
 *   **至少两位**），那两条不是保守，是被这两张夹具**逼出来的**：
 *   · `level11-glued-113` 那一帧读的是 `113` / `1135` —— 最长公共前缀就是 `113`
 *     （粘掉的是"11"），只看前缀会把粘连值当成等级；
 *   · `level21-glued-214` 那一帧读的是 `2级` / `214` —— 一位数前缀就是"吃掉前导位"的形状。
 *
 * @param {object} img 解码后的整帧
 * @param {object} o
 * @param {number[]} o.barBox 经验条框（`readXp().barBox`）
 * @param {number|null} o.prev 上一个已采信的等级（用于单调过滤 + 单票"没变"例外）
 * @returns {{ok:boolean, level:number|null, box:number[]|null, votes:number[][], reads:string[],
 *            agree:number, single:boolean, closed:number, unchanged:boolean, merged:number, why:string|null}}
 *   `closed` = 采信的那个值里，**带右边界证据**（见 `levelReadClosed`）的票数；
 *   `merged` = 被并进来的"多粘了一位"的票数（`mergeGluedVotes`，排障时用它确认归并有没有真的发生）。
 */
export function readLevel(img, { barBox, prev = null, scales = LEVEL_SCALES, bin } = {}) {
  const miss = (why) => ({ ok: false, level: null, box: null, votes: [], reads: [], agree: 0, single: false, closed: 0, unchanged: false, merged: 0, why });
  if (!Array.isArray(barBox) || barBox.length !== 4) return miss("no_bar_box");
  const box = levelBox(barBox);
  const raw = ocrMod.readBoxesText(img, [{ id: "lvl", box }], pixels, { scales, bin }).get("lvl") || [];
  const tally = new Map();
  for (const r of raw) {
    const n = parseLevelText(r.text);
    if (n == null) continue;
    if (!tally.has(n)) tally.set(n, { num: n, votes: 0, conf: 0, closed: 0 });
    const t = tally.get(n);
    t.votes += 1;
    t.conf = Math.max(t.conf, r.conf);
    // 这一票有没有"数字到哪儿结束"的证据（「级」被当成数字吃掉的票没有）。
    if (levelReadClosed(r.text)) t.closed += 1;
  }
  // ★ 先把"多粘了一位"的票并给它们共有的那个更短前缀（线上自锁的出口，判据见 `mergeGluedVotes`）。
  //   不做这一步，线上那一轮 `x6:233 x8:23级 x10:233` 里带「级」的那一票（votes:1）永远凑不够 2 票，
  //   真值 23 出不来 → 退回模型的 14 建立基线 → `14→23` 跳幅 9 > 5 → 永久 reject（115 条）。
  const glued = mergeGluedVotes(tally);
  // 排序：**先看证据，再看票数**。带右边界证据的票说明识别器认得那个「级」、数字位数可信；
  // 只吐纯数字的票可能多带一个粘连的尾数字（`20级`→`203`）。实测中"证据"这一档能干净分开
  // `20$`(有证据) 与 `203`/`204`(无证据)，而两者的票数往往还是后者多。
  let ranked = [...glued.values()].sort((a, b) => (b.closed - a.closed) || (b.votes - a.votes) || (b.conf - a.conf) || (a.num - b.num));
  if (prev != null) {
    // 全被滤掉时保留原样：宁可报"弱票"（上层退回模型）也不要凭空造一个值出来。
    const notLower = ranked.filter((t) => t.num >= prev);
    if (notLower.length) ranked = notLower;
  }
  const top = ranked[0] || null;
  const reads = raw.map((r) => `x${r.scale}:${r.text ?? "-"}@${r.conf.toFixed(2)}`);
  if (!top) return { ...miss("no_digit"), box, reads };
  const unchanged = prev != null && top.num === prev;
  const ok = top.votes >= 2 || unchanged;
  return {
    ok, level: ok ? top.num : null, box, reads,
    votes: ranked.map((t) => [t.num, t.votes]),
    agree: top.votes, single: top.votes === 1, closed: top.closed, unchanged,
    merged: top.merged || 0,
    why: ok ? null : "weak_vote",
  };
}

/**
 * ★ **读数的选择**（纯函数，离线可测）：两个来源该用哪一个。
 *
 * 常规是"识别器优先、模型兜底"（`ocr != null ? ocr : model`）。但有一个例外必须挡：
 *
 *   **还没有基线（`from == null`）+ 读数是三位数 + 没有右边界证据 + 模型也不认这个数**。
 *   这是"真值 20 被读成 204"的**唯一致命入口** —— 有基线时它会以"跳级"的形式被记账层拦下
 *   （见 `LEVEL_RESYNC_MAX`），可**一开始就没有基线**时没有任何东西能指出它在撒谎：
 *   它会被当成"本轮的起始等级"写进 `startLevel` / `bestLevel` / `prevLevel`，从此真实读数
 *   （20…28）全部变成"回退"被拒 → 整轮等级记账卡死。
 *   这里退回模型：模型虽然会犯 8→3 的错（43%），但它不会把「级」吃成数字，**量级**是可信的。
 *   （模型也是 `null` 时干脆不建基线 —— 宁可少记，不可记错。）
 *
 * ★ 2026-10-02 补例外②：**有没有基线都一样** —— 只要是"**三位数 + 没有右边界证据 + 与模型不一致**"，
 *   就退回模型。原来这条只管"还没有基线"的时刻，于是**有基线之后**所有粘连读数都会直接透传下去。
 *
 *   线上实证（就是"修等级 OCR"这一轮）：经验条接近满时（字压在黄色填充上而非黑底），
 *   `27级` 被三档倍率一起读成 `274`/`279` —— **没有一票认出那个「级」**。旧代码只看票数不看证据，
 *   `274` 拿到 2 票就 `ok=true` → 直接进记账 → 跳幅 246 > `LEVEL_RESYNC_MAX` → `level_up_rejected`
 *   上万次；而"基线自锁"的出口又因为**位数不同**（`274` 三位 vs 基线 `27` 两位）永远触发不了。
 *
 *   为什么只对三位数开口子：两位数的无证据读数（比如 `27`）只是**边界没被看见**，
 *   数值本身不比模型差；而三位数与"粘连误读"在数值上**无法区分**，只能靠两个来源互证。
 *   这条规则让"位数不可自证"这件事退到"换一个来源"，而不是"拿一个位数存疑的值去污染记账"。
 *
 * @returns {{level:number|null, src:"ocr"|"model"|"none", suspect:boolean, why?:string}}
 */
export function pickLevelRead({ ocr = null, model = null, closed = 0, from = null } = {}) {
  if (ocr != null) {
    // 例外①：还没有基线时的三位数 + 无证据 + 模型不认 → 退回模型（建基线这一步最危险）。
    if (from == null && ocr >= 100 && !closed && model !== ocr) {
      return { level: model, src: model == null ? "none" : "model", suspect: true, why: "no_base_glued" };
    }
    // 例外②：有基线也一样 —— 三位数 + 无证据 + 模型不认 → 位数无法自证，退回模型。
    if (ocr >= 100 && !closed && model !== ocr) {
      return { level: model, src: model == null ? "none" : "model", suspect: true, why: "glued_no_evidence" };
    }
    return { level: ocr, src: "ocr", suspect: false };
  }
  return { level: model, src: model == null ? "none" : "model", suspect: false };
}

/**
 * ★ **记账策略**（纯函数，离线可测）：一次读数该记成什么。
 *
 * florr 的等级只会一级一级涨，所以"升级"必须是 `to === from + 1`。这条护栏 2026-09-19 就加了
 * （当时挡的是"页面跑偏到别的网页上读 HUD"，出现了 `0→8`、`1→9` 这种物理上不可能的跳级），
 * 但 2026-09-26 才补上"**区分读数来自谁**"以及"**跳幅上界**"两件事 —— 因为真值改由识别器提供后：
 *   · `src="ocr"` 的跳级 = 中间有几步没读到 → 按新值**重新对齐**（`action:"resync"`）；
 *   · `src="model"` 的跳级 = 模型噪声 → 保持原判（`action:"reject"`）；
 *   · 跳幅超过 `maxJump`（实测误读是 +183~+194，真漏读是个位数）→ **即便来自识别器也是 reject**。
 *
 * 🔴 2026-09-26 晚补第二档 resync：**基线自锁**的出口（同一天的第二起实证，`repeats` 参数）。
 *
 *   上面那条"跳幅上界"有一个**没有出口的假设**：它假设 `prev` 是对的。可 `prev` 也可能被污染
 *   （那一轮就是被模型的 14 建立的，真值 23），于是 `14→23` 的跳幅 9 > 5 → 永久 reject →
 *   **真值再也进不来，基线再也出不去**（115 条 `level_up_rejected`，`level_up` 只记到 1 次）。
 *   护栏把正确值挡在门外时，它就不再是护栏，而是故障本身。
 *
 *   🔴 2026-10-02 补第二起实证：**下行方向原本是死局**。
 *   上面那条"连续出现"的出口原来只写在 `up`（读数比基线大）的分支里 —— 于是"基线被模型带高
 *   （某一帧识别器弱票 → 模型建了一个偏高的基线），而真值更低"时，`seen < from` 走的是
 *   "读数回退 → 拒收"那一条，**没有任何出口**：`repeats` 再大也不会被理睬，
 *   只能等一次死亡/重开把 run 重置（`prevLevel` 是 daemon 级变量，不随 run 清）。
 *   实测那一轮就是这么锁死的：`from=14/15/16 → to=27/28` 反复拒收上万次。
 *   现在出口对**两个方向**都成立（前提不变：识别器来源、位数不变、连续 `repeats` 次），
 *   并且用 `down` 标记方向，事后能一眼分开"基线偏低（真漏读）"和"基线偏高（模型带高）"。
 *
 *   出口为什么用"**同一个值连续出现 `repeats` 次**"当证据：模型的误读是**抖动**的
 *   （同一段日志里 model 给出 14/13/15/16/25/5 六种），而识别器的真值是**稳定**的。
 *   "反复说同一句话"本身就是最强的真值证据 —— 单帧的异常读数永远触发不了它。
 *
 *   ⚠️ 必须同时卡**位数不变**（`sameWidth`），否则会引入更糟的自锁：粘连误读 `15→233` 在那一轮
 *   里**连续出现了 5 次**（i=188~192），只按"连续"判会把基线锁到 233 上 —— 那等于用这个补丁
 *   亲手造一个一模一样的故障。位数变化 = 尾字被吃掉的形状 → 一律拒。
 *
 * @param {number} [o.repeats] 这个 `seen` 值**连续被拒**了几次（调用方跨帧维护）。
 * @returns {{action:"none"|"init"|"same"|"step"|"resync"|"reject", level:number|null,
 *            why:string|null, forced?:boolean, down?:boolean}}
 *   `init` = 还没有基线，这条读数用来建立基线（不记事件）；
 *   `same` = 与基线相同（不记事件、不诊断）；`step` = +1 升级；
 *   `resync` / `reject` = 非 +1 的两条出路；`forced:true` = 走的是"连续一致"那条自锁出口，
 *   `down:true` = 那条出口是**往下**对齐的（基线被模型带高，读数才偏低）。
 */
export function classifyLevelRead({ from = null, seen = null, src = "ocr", maxJump = LEVEL_RESYNC_MAX, repeats = 0 } = {}) {
  if (seen == null) return { action: "none", level: null, why: null };
  if (from == null) return { action: "init", level: seen, why: null };
  if (seen === from) return { action: "same", level: seen, why: null };
  if (seen === from + 1) return { action: "step", level: seen, why: null };
  const up = seen > from;
  if (src === "ocr") {
    if (up && seen - from <= maxJump) return { action: "resync", level: seen, why: null };
    // ★ 基线自锁的出口：同一个"跳幅过大"的识别器读数连续出现 → 错的是基线，不是读数。
    //   位数必须不变（`14→23` 可以，`15→233` 不行）—— 理由见函数头那段。
    const sameWidth = `${seen}`.length === `${from}`.length;
    if (sameWidth && repeats >= LEVEL_RESYNC_REPEATS) {
      return { action: "resync", level: seen, why: null, forced: true, down: !up };
    }
  }
  return {
    action: "reject", level: seen,
    why: up
      ? `跳级 ${from}→${seen}（正常只 +1${src === "ocr" && seen - from > maxJump ? `，跳幅超过 ${maxJump} —— 不是漏读，是误读` : "，说明画面里没有可信的游戏 HUD"}）`
      : `读数回退 ${from}→${seen}（等级只增不减，这个读数不可信）`,
  };
}

// ---------------------------------------------------------------- 卡组

/** 一个 RGB 的色相/饱和度。 */
function hueSat(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  if (mx <= 8) return { h: 0, s: 0 };
  const s = (mx - mn) / mx;
  if (s < 0.02) return { h: 0, s };
  const d = mx - mn;
  let h;
  if (mx === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
  else if (mx === g) h = ((b - r) / d + 2) * 60;
  else h = ((r - g) / d + 4) * 60;
  return { h, s };
}

const hueDist = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };

/**
 * 槽内**图标**的类别指纹，形如 `2w` / `3h2s1`（第 1 位是图标覆盖度 0..3）。
 *
 * ⚠️ 为什么不做"整格栅格哈希"：试过 6×6 亮度栅格、又试过 6×6 色相栅格，两者都会因为
 *   HUD 有 1px 级抖动 + 文字抗锯齿，让边界上的格子在两帧之间翻位 —— 结果是稳定向量
 *   每隔几帧就变一次，误报"卡组变了"（实测 d4/d6/d9 三帧都翻）。
 *   换成正中央一小块、只统计"和底色明显不同的像素"的**总体类别**，噪声被平均掉，
 *   而不同的花瓣本来就落在不同的（色相档, 饱和度档）格里：
 *     基本=白(无色相)  豌豆=黄绿 高饱和  玉米=黄 高饱和  玫瑰=粉/洋红 中饱和
 *
 * 🔴 2026-10-01：上面那套**不够用** —— 它只记"图标主要是什么颜色"，形状一点没记。
 *    florr 里有一批图标就是**近白色的一坨**（基本/轻/米/花粉/刺…），它们的颜色向量几乎一样，
 *    于是全挤在同一个指纹上。真机实证（ 2045 个日志、224 帧 `hud_deck`、2456 帧 `petal_names`、
 *    27984 个带名槽位）：身份键 `稀有度|指纹` 里光 **`史诗|1w` 一个键就吸了 98 个不同的名字**
 *    （米 820 / 轻 697 / 花粉 500 / 石头 459 / 玫瑰 317 …）。它压根不是"这张卡的身份证"，
 *    而是一张"这类图标都是白的"的集体照 —— 用它做投票表主键，等于把十来种花瓣塞进一个桶里
 *    抢票，赢家通吃，其余的全被静默吞掉。
 *
 * ⚠️ 所以这次**补上形状**，但必须绕开上面那段"6×6 栅格会翻位"的教训：
 *    · 格子只有 **4×4**（不是 6×6）—— 格子越大，一格里的像素越多，多数投票越稳；
 *    · 一格算"有墨"的条件是**过半像素是墨**（`ink*2 >= tot`），不是"格心/首个像素"；
 *     单像素级的边界抖动翻不掉一个过半的格，这是抗抖动的**唯一机制**；
 *    · 墨的判据沿用上面那一条（与底色明显不同），所以**冷却暗罩同样免疫**（乘性压暗不改
 *      色相/饱和度分布，墨/非墨该是还是是）。
 *
 * 最终指纹 = `覆盖度 + 主色类 + 4×4 形状掩膜（4 位十六进制）`，形如 `1w-8c3f`。
 */
const ICON_MASK_GX = 4, ICON_MASK_GY = 4;

export function iconSig(img, box, bg) {
  const [x0, y0, x1, y1] = box;
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  // 只取**图标那一条**：左右各内缩 28%，上下取 [15%, 55%]。
  // 下半部分是卡片名字（白字），它会被误当成"白色图标"，把豌豆这种图标的类别冲掉。
  //
  // ⚠️ 这组数字是**量出来的，不是拍的**（/tmp/tune-icongrid.mjs，扫 6 种栅格 × 3 档左右内缩
  //   × 2 档纵向区间 = 36 组，各自在合成的 1910×842 卡组上打分）：
  //     · 内缩 22% / 纵向 [10,62]（初版）：同一张「白圆」画在上排 68px 槽给 `2w-6ff6`、
  //       画在下排 48px 槽给 `2w-6ff7` —— 只差左上角那一格。身份键一分为二，投票被自己劈开。
  //       真机锁盒跨帧也只有 9/10。
  //     · 内缩 28% / 纵向 [15,55]：合成场景 14 格里「同一种卡 → 同一个码」零反例，
  //       同类的 8 个白圆格**全部归一**（maxBucket=8，初版是 4+4 对半劈），真机锁盒跨帧 10/10。
  //   一句话：**样本窗越小、离图标边缘越远，边界像素占一格的比例越低，过半投票就越不会在
  //   亚像素抖动 / 槽位尺寸差上翻位**。内缩更多会开始吃掉图标本身（掩膜退化成常量），
  //   28% 是实测还能保住 16 位区分度的那个点。
  const bx0 = x0 + Math.max(1, Math.round(w * 0.28)), bx1 = x1 - Math.max(1, Math.round(w * 0.28));
  const by0 = y0 + Math.max(1, Math.round(h * 0.15)), by1 = y0 + Math.round(h * 0.55);
  const bgc = hueSat(bg[0], bg[1], bg[2]);
  const votes = new Map();
  let icon = 0, tot = 0;
  // 4×4 墨迹掩膜的计数器：cellInk 是"墨"、cellAll 是"总像素"，逐格过半才判墨。
  const cellInk = new Int32Array(ICON_MASK_GX * ICON_MASK_GY);
  const cellAll = new Int32Array(ICON_MASK_GX * ICON_MASK_GY);
  const gw = Math.max(1, bx1 - bx0 + 1), gh = Math.max(1, by1 - by0 + 1);
  const cellW = gw / ICON_MASK_GX, cellH = gh / ICON_MASK_GY;
  for (let y = by0; y <= by1; y++) {
    for (let x = bx0; x <= bx1; x++) {
      const p = pixels.rgbAt(img, x, y);
      if (!p) continue;
      tot++;
      const c = hueSat(p[0], p[1], p[2]);
      let isInk = false;
      if (c.s < 0.15) {
        // 近白/近灰：花瓣图标（基本那种）或卡片名字的文字
        if (bgc.s >= 0.15) { isInk = true; votes.set("w", (votes.get("w") || 0) + 1); }
      } else if (hueDist(c.h, bgc.h) > 30 || Math.abs(c.s - bgc.s) > 0.18) {
        isInk = true;
        const k = `h${Math.min(7, Math.floor(c.h / 45))}s${c.s < 0.35 ? 1 : c.s < 0.55 ? 2 : 3}`;
        votes.set(k, (votes.get(k) || 0) + 1);
      }
      // 掩膜计数与颜色投票共用同一趟像素遍历 —— 不额外截图、不额外解码。
      const gx = Math.min(ICON_MASK_GX - 1, Math.floor((x - bx0) / cellW));
      const gy = Math.min(ICON_MASK_GY - 1, Math.floor((y - by0) / cellH));
      const gi = gy * ICON_MASK_GX + gx;
      cellAll[gi]++;
      if (isInk) { icon++; cellInk[gi]++; }
    }
  }
  if (!tot) return "0-";
  let bits = 0;
  for (let i = 0; i < ICON_MASK_GX * ICON_MASK_GY; i++) {
    if (cellAll[i] > 0 && cellInk[i] * 2 >= cellAll[i]) bits |= 1 << i;   // 过半即墨
  }
  const mask = bits.toString(16).padStart(4, "0");
  const cov = Math.min(3, Math.round((icon / tot) * 3));
  const top = [...votes.entries()].sort((a, b) => b[1] - a[1])[0];
  return `${cov}${top ? top[0] : "-"}-${mask}`;
}

/**
 * 取一个槽位的**底色**（稀有度色）。
 *
 * ⚠️ 坑一（冷却暗罩）：槽位底色**不只是稀有度**，它还叠着"这张卡正在冷却"的
 * 扇形暗罩（真机 d6 帧实测：同一格在有的帧里是 (128,208,96)，有的帧里被压成 (80,128,64)，
 * 比例≈0.63，也就是叠了一层约 37% 的黑）。直接读"出现最多的颜色"就会把**冷却**读成
 * **换了卡**，于是每隔几秒误报一次"卡组变了"。
 *   → 解法是**多帧投票**（`deckTracker` 的 need/settle 挡瞬时抖动），
 *     **不是**把暗罩判成"这一格读不到"。
 *
 * ⚠️⚠️ 坑二（**2026-09-22 挖出的真 bug，比坑一隐蔽得多**）：这里原来拿"**够亮**"当判据
 * （`lum >= 120`）。但 florr 的稀有度底色里**紫/蓝系本来就暗** —— 实测史诗紫 `#6020b0`
 * lum **68**、稀有蓝 `#4050c0` lum **88**，全在那个地板之下，于是**整类被当噪音滤掉**。
 * 后果不是"判错"而是**整套卡槽监控压根不启动**：
 *   底色读不到 → `slot.ok = false` → `deckTracker` 的 `unstable > 0`
 *   → 而 `ready` 要求 `unstable === 0`（10 格全有票）→ **`first` 永不触发**
 *   → `hud_deck` 不发、`nameDeckNow` 不调 → 面板上的卡槽卡片停在几小时前的死数据。
 *   线上实测：连续 **6 轮 0 次** `hud_deck` / `petal_names`，`readDeck` 的 `valid` 只有 **3/10**；
 *   同一批帧换成本函数下面的判据后 `valid` **10/10**、基线正常立起、连续 8 帧 **0 次假换卡**。
 *
 * 判据：底色 = 占够面积、**有颜色**、又不是近黑/近白的那一块。
 *   ① 丢掉近白（花瓣图标与卡片名字都是白的，不是底色）；
 *   ② 丢掉近黑（缝隙/暗罩极值）—— 注意这一条是"**不是黑的**"，**不是**"够亮"；
 *   ③ 要求**饱和度**够：灰、白、黑、缝隙都没有颜色，这一条把它们一起挡掉；
 *   ④ 剩下的候选里取**占比最大的**（不是"最亮"—— 玉米那种黄图标比绿底还亮，按亮度取会取到图标）；
 *   ⑤ 一个候选都没有 → 这一格本帧**读不到**，交给多帧投票。
 *
 * @returns { bg, share, dark, clean }。clean=底色占比高（≥0.5），此时图标指纹才可信。
 */
/**
 * 结构色的黑名单：这些颜色是**槽位本身的零件**，不是稀有度底色。
 * 真机实测 (96,176,80) 是槽位的外边框 —— 10 个格子都一样，所以它**不携带稀有度信息**。
 * 某些帧里（暗罩把内底色压得比框还暗）它会被"取亮色"挑中，于是稀有度被读成一个恒定色号。
 * 它虽然不会造成误报（恒定 = 不变化），但显示出来是噪音，所以直接判"本帧读不到"更诚实。
 */
const STRUCT_COLORS = [[96, 176, 80]];
const isStructural = (c) => c && STRUCT_COLORS.some((r) => Math.abs(c[0] - r[0]) <= 18 && Math.abs(c[1] - r[1]) <= 18 && Math.abs(c[2] - r[2]) <= 18);

// 底色判据的三个阈值（⚠️ 别把 LUM_FLOOR 当"够亮"用，见上面坑二）
const SAT_MIN = 30;      // 必须"有颜色"：灰/白/黑/缝隙的饱和度都远低于此，一条挡住
const LUM_FLOOR = 45;    // 只用来排除**近黑**（实测缝隙 (32,48,48) lum 43 会被挡住）
const LUM_CEIL = 245;    // 排除近白（图标、卡片名字）

function slotBg(img, box) {
  const cnt = new Map();
  let tot = 0;
  for (let y = box[1]; y <= box[3]; y++) {
    for (let x = box[0]; x <= box[2]; x++) {
      const p = pixels.rgbAt(img, x, y);
      if (!p) continue;
      const k = `${p[0] >> 4 << 4},${p[1] >> 4 << 4},${p[2] >> 4 << 4}`;
      cnt.set(k, (cnt.get(k) || 0) + 1);
      tot++;
    }
  }
  const lum = (c) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
  const sat = (c) => Math.max(c[0], c[1], c[2]) - Math.min(c[0], c[1], c[2]);
  const all = [...cnt.entries()]
    .map(([k, n]) => ({ rgb: k.split(",").map(Number), share: n / Math.max(tot, 1) }))
    .sort((a, b) => b.share - a.share);
  // `all` 已按占比降序，所以 cand[0] 就是"占比最大的候选"
  const cand = all.filter((e) =>
    e.share >= 0.12 && sat(e.rgb) >= SAT_MIN && lum(e.rgb) >= LUM_FLOOR && lum(e.rgb) < LUM_CEIL);
  const darkShare = all.filter((e) => lum(e.rgb) < LUM_FLOOR).reduce((s, e) => s + e.share, 0);
  // 🔴 **跳过杂色，取下一个**（2026-09-25）：占比最大的那个簇**不一定是底色** ——
  //    卡片图标画得大时，图标色（棕 #503020 sat=48）会压过底色占第一。
  //    老代码直接取 cand[0]，于是那一格的稀有度判成了色号、再落到被污染的 learned 表。
  //    现在往下找第一个"像稀有度底色"的簇（见 isJunkBg）：
  //      · 图标色主导 → 取到真正的底色，这一格的**名字还能认**（OCR 读字不依赖底色）；
  //      · 草地色主导（卡片没画出来）→ 确实没有别的底色，退回 null，本帧如实报"读不到"。
  //    ⚠️ 别把 cand[0] 换回来：那会让"图标大"的卡在稀有度上全军覆没。
  const pick = cand.find((e) => !isJunkBg(e.rgb)) || null;
  const use = pick && !isStructural(pick.rgb) ? pick : null;
  return {
    bg: use?.rgb || null,
    share: use ? Number(use.share.toFixed(3)) : 0,
    // 仅**信息**字段：有候选颜色，但**全被杂色过滤跳过了**（这一格看到的是背景/图标色）。
    // 与 `bg:null` 的其它成因（全黑、被裁掉）区分开 —— 排查"为什么这一格读不到"时有用。
    junk: !use && cand.length > 0,
    // 仅**信息**字段（没有任何逻辑消费它）：整格几乎全黑。
    // ⚠️ 它**不**代表"叠了冷却暗罩" —— 暗罩靠 deckTracker 的多帧投票化解，不靠这里。
    dark: darkShare >= 0.25,
    clean: !!use && use.share >= 0.5,
    structural: !!pick && !use,        // 挑中的是结构色 → 本帧判读不到
    top: all.slice(0, 3).map((e) => `${e.rgb.join(",")}@${e.share.toFixed(2)}`),
  };
}

/**
 * 读卡组两排共 10 个槽位。返回
 *   { ok, valid, slots:[{row,i,box,cx,cy,bg,share,rarity,hash,ok,dark}], signature, rarityCounts }
 *
 * 单帧的结果带噪（冷却暗罩会让个别格子读不到），所以**不要**拿单帧的 signature 去判"变没变"——
 * 用 deckTracker 的多帧投票。这一层只负责"如实报告这一帧看到了什么"。
 */
export function readDeck(img, opts = {}) {
  const W = img.width, H = img.height;
  const { rows: ROWS, probed, why: geoWhy, band: geoBand, roi: geoRoi } = deckGeometry(img, opts);
  const slots = [];
  const rows = [];
  for (let r = 0; r < ROWS.length; r++) {
    const g = ROWS[r];
    const size = Math.max(8, Math.round(g.size * W));
    const cy = Math.round(g.y * H);
    let found = 0;
    const n = rowCount(g, r, opts);
    for (let i = 0; i < n; i++) {
      const cx = Math.round(g.x0 * W + i * g.pitch * W);
      const hx = Math.floor(size / 2);
      const x0 = Math.max(0, cx - hx), x1 = Math.min(W - 1, cx + hx);
      const y0 = Math.max(0, cy - hx), y1 = Math.min(H - 1, cy + hx);
      if (x1 - x0 < 6 || y1 - y0 < 6) continue;
      // ⚠️ **出屏判定**（2026-09-24 真帧踩到）：解锁到第 7 格之后，**上排第 7 格的中心
      //   落在 x≈1273，右边界 1307 > 屏宽 1910 的可用区**，屏幕上只剩一小条被其它 HUD
      //   盖住/裁掉的边角。它的底色读数（实测 `#306040` = 草地色）是**假读数**：
      //   采样框一碰到屏幕外就有可能取到窗口外的合成色。
      //   所以"框被裁掉超过 1/4"就明说这一格**本帧读不到**（ok=false），
      //   让它走 deckTracker 的多帧投票/免比位，而不是塞一个假的底色进向量。
      const clippedX = (cx - hx < 0) || (cx + hx > W - 1);
      const clippedY = (cy - hx < 0) || (cy + hx > H - 1);
      const box = [x0, y0, x1, y1];
      const b = clippedX || clippedY ? { bg: null, share: 0, dark: false, clean: false } : slotBg(img, box);
      // 杂色过滤在 slotBg 里做（跳过杂色候选、取下一个真底色）；这里只做**兜底复核**：
      // 万一将来有人改了 slotBg 的取法，别让冒牌底色溜进稀有度判定。详见 isJunkBg 的注释。
      const junk = !!(b.bg && isJunkBg(b.bg)) || !!b.junk;
      const bg = b.bg && isJunkBg(b.bg) ? null : b.bg;
      const ok = !!bg;
      if (ok) found++;
      slots.push({
        row: r, i, box, cx, cy,
        bg, share: junk ? 0 : b.share, dark: b.dark,
        clipped: clippedX || clippedY,      // 仅信息字段：这一格被屏幕边缘裁掉了
        junk,                                // 仅信息字段：本帧挑中的是杂色（背景/图标色）
        rarity: ok ? rarityOf(bg) : "?",
        // ★ 认不出名字时也要有**身份**：同一片颜色每次得到同一个 id（`QA-12-04-16`），
        //   账本照旧能按"同一种颜色"分组 —— 这是"不再猜名字"的另一半：没名字 ≠ 没身份。
        colorId: ok ? colorIdOf(bg) : null,
        // 图标类别指纹对冷却暗罩免疫（乘性压暗不改色相/饱和度），所以只要读到就能算
        hash: ok ? iconSig(img, box, bg) : null,
        clean: b.clean,
        ok,
      });
    }
    rows.push({ row: r, expect: n, found });
  }
  const sig = slots.map((s) => `${s.rarity}:${s.hash || "-"}`).join("|");
  const rarityCounts = {};
  for (const s of slots) if (s.ok) rarityCounts[s.rarity] = (rarityCounts[s.rarity] || 0) + 1;
  // 共识判据：至少 minValid 个槽位读出底色，才算"几何对得上"。
  // 默认 7 是**绝对数**而不是"总数的 70%"：槽位数会随解锁涨，按比例算会把门槛一起抬上去
  // —— 而"读到 7 个"这件事本身的强度跟总数是 10 还是 14 无关。
  const valid = slots.filter((s) => s.ok).length;
  return { ok: valid >= (opts.minValid ?? 7), valid, slots, rows, signature: sig, rarityCounts,
           probed, geoWhy, geoBand: geoBand || null, geoRoi: !!geoRoi };
}

/** 把稳定向量序列化成一行字符串（落盘 / 事件里用的就是它）。 */
const vecOf = (stable) => stable.map((s) => `${s.rarity || "?"}:${s.hash || "-"}`).join("|");

/**
 * 基线里"当时还读不到图标"的位置 —— 这些位**不参与变化比较**。
 * 记法：`-` 是"当时不知道"，不是"当时是空的"，拿它跟后来的值比就会假报换卡。
 */
const dontCare = (stable) =>
  new Set(stable.map((s, k) => (s.hash ? -1 : k)).filter((k) => k >= 0));

/** 逐位比较：只有基线当时就知道的位置、现在对不上了，才算变化。 */
function differsFromBaseline(last, stable) {
  for (let k = 0; k < stable.length; k++) {
    if (last.dc.has(k)) continue;
    const a = last.stable[k] || {};
    const b = stable[k] || {};
    if ((a.rarity || null) !== (b.rarity || null)) return true;
    if ((a.hash || null) !== (b.hash || null)) return true;
  }
  return false;
}

/**
 * 卡组变化检测：**多帧投票 + 连续确认**。
 *
 * 为什么必须投票：冷却暗罩、技能特效、死亡结算的压暗都会让某一帧读错。
 * 单帧判"变了"会在打架时疯狂误报。这里对每个槽位、每个字段（稀有度 / 图标类别）
 * 取最近 window 帧里可读观测的众数，得到"稳定向量"。
 *
 * 为什么要"连续确认"（settle）：第一轮收敛时，槽位是逐帧补全的，向量会在
 * 还没收齐的时候先变一次（实测 d3→d4 就抖了一下）。要求同一个新向量**连续出现 settle 次**
 * 才算数，就把这个开机抖动吃掉；真的换了卡则会在接下来几帧一直保持新向量，照样能报出来。
 *
 * @returns push(deck) -> { ready, changed, first, unstable, from, to, stable }
 */
export function deckTracker({ window = 8, need = 3, settle = 2 } = {}) {
  const hist = [];
  let last = null;              // { vec, stable }
  let pending = null;           // { vec, n } 还没确认的候选新向量
  // 图标类别是**粘性**的：读不到(null)只代表"这一格这帧看不清"，不代表"变了"。
  // 不粘的话，同一格会在 `:0w` 和 `:-` 之间来回跳，白报"换了卡"（实测 #7 格就是）。
  const sticky = [];          // 每格当前认定的图标类别
  const iconPend = [];        // 每格待确认的图标类别 { v, n }
  return {
    push(deck) {
      hist.push(deck.slots.map((s) => ({ rarity: s.ok ? s.rarity : null, hash: s.hash })));
      while (hist.length > window) hist.shift();
      const n = deck.slots.length;
      const stable = [];
      let unstable = 0;
      for (let i = 0; i < n; i++) {
        // 众数还必须**占多数（≥60%）**才算数，否则记 null。
        // 原因：某个格子如果两帧之间的编码在 A/B 两个值之间来回跳（实测确实有这种格），
        // "取众数"会随窗口里哪几帧在而偏向 A 或 B —— 向量就会莫名其妙地"变"一次。
        // 判不出多数就承认判不出，两边的向量都是 null，反而稳定。
        const vote = (field) => {
          const v = {};
          let tot = 0;
          for (const o of hist) {
            const x = o[i]?.[field];
            if (x) { v[x] = (v[x] || 0) + 1; tot++; }
          }
          const top = Object.entries(v).sort((a, b) => b[1] - a[1])[0];
          if (!top || top[1] < need || top[1] < Math.ceil(tot * 0.6)) return null;
          return top;
        };
        const r = vote("rarity");
        // 图标类别用**更严的**判据：窗口内至少 75% 的帧读得到、而且读到的值完全一致。
        const vals = hist.map((o) => o[i]?.hash).filter(Boolean);
        const icon = vals.length >= Math.ceil(hist.length * 0.75) && new Set(vals).size === 1 ? vals[0] : null;
        if (icon) {
          if (icon !== sticky[i]) {
            iconPend[i] = iconPend[i]?.v === icon ? { v: icon, n: iconPend[i].n + 1 } : { v: icon, n: 1 };
            if (iconPend[i].n >= settle) { sticky[i] = icon; iconPend[i] = null; }
          } else iconPend[i] = null;
        } else iconPend[i] = null;   // 读不到 → 不改变已认定的类别

        if (!r || r[1] < need) { unstable++; stable.push({ rarity: null, hash: null }); }
        else stable.push({ rarity: r[0], hash: sticky[i] || null });
      }
      // 立基线要求**稀有度 10 格全票**（unstable === 0）。
      // 但图标位是**粘性**的、比稀有度晚一步收敛：稀有度只要 3 帧多数票就能定，
      // 图标要连续 2 帧"读得到且完全一致"。所以 ready 的这一帧，向量里仍可能挂着 `-`。
      //
      // 真机踩到的后果：基线带着 `-` 立起来，过几帧图标一补全，向量就"变了" ——
      // 白报一次换卡（第 1 轮和第 3 轮各中一次，totals.petalChanges 这 2 次全是假阳性）。
      //
      // 解法不是"死等图标收敛"（万一某格图标始终定不下来，监控就永远不启动），
      // 而是把基线里**当时还不知道的位置记成"免比位"**：之后这些位一旦读到，
      // 就悄悄补进基线、不算变化；真正换卡时，其它位照样能报出来。
      const ready = unstable === 0;
      const vec = vecOf(stable);
      let changed = false, first = false;
      if (ready) {
        if (!last) {
          first = true;
          last = { vec, stable, dc: dontCare(stable) };
        } else {
          // ① 先把基线里"当时不知道"的位置，用现在读到的值补上 —— 这不算变化
          let filled = false;
          for (const k of [...last.dc]) {
            if (stable[k]?.hash) { last.stable[k] = stable[k]; last.dc.delete(k); filled = true; }
          }
          if (filled) last.vec = vecOf(last.stable);
          // ② 再逐位比：只比基线当时就知道的位置
          if (differsFromBaseline(last, stable)) {
            if (pending && pending.vec === vec) pending.n += 1;
            else pending = { vec, n: 1 };
            if (pending.n >= settle) {
              changed = true;
              pending = null;
              const from = last.vec;
              last = { vec, stable, dc: dontCare(stable) };
              return { ready, first, changed, unstable, vector: vec, stable, from, to: vec };
            }
          } else {
            pending = null;
          }
        }
      }
      return { ready, first, changed, unstable, vector: vec, stable, from: last?.vec, to: vec };
    },
    get current() { return last; },
  };
}

/** 两排卡组的外接框（喂给模型认卡用）。 */
export function deckBox(img, opts = {}) {
  const W = img.width, H = img.height;
  // 同样跟着 readDeck 的几何走，免得"读的是 7 格、框只圈住 6 格"。
  const { rows: ROWS } = deckGeometry(img, opts);
  const r0 = ROWS[0], r1 = ROWS[1] || ROWS[0];
  const top = Math.round((r0.y * H) - (r0.size * W) / 2) - 6;
  const bot = Math.round((r1.y * H) + (r1.size * W) / 2) + 6;
  // ⚠️ 左右边界必须**两排取并集**。上排起点**比下排靠左 68.75px**（真帧实测：上排首格中心
  //    716.0、下排 784.75），只按某一排算就会把另一排的头/尾切掉 —— 真机踩到的就是：
  //    左边只按下面那排算 → 上排最左那张「石头」卡（跨 681.5~750.5）被切掉大半个；
  //    模型于是看到"半格 + N 个整格"，把上排整体读错一位（第 5 格的玫瑰被报到第 4 格、
  //    第 5 格填 null）。认卡错位先查这个框，别急着怪模型。
  const left = Math.min(r0.x0 * W - (r0.size * W) / 2, r1.x0 * W - (r1.size * W) / 2) - 8;
  // ⚠️ 用 `count-1` 而不是写死的 4：槽位数随解锁变（10→12），写死就会把最后一格切在框外，
  //    于是 nameDeck 给模型的标注图少了右边那一格 —— 模型看到"9 个框 + 1 个半格"，整排读错。
  const right = Math.max(
    r0.x0 * W + (r0.count - 1) * r0.pitch * W + (r0.size * W) / 2,
    r1.x0 * W + (r1.count - 1) * r1.pitch * W + (r1.size * W) / 2,
  ) + 8;
  return [Math.max(0, Math.round(left)), Math.max(0, top), Math.min(W, Math.round(right)), Math.min(H, bot)];
}

/**
 * 算 10 个槽位在**原图**坐标系里的方框。纯几何，跟着 readDeck 用同一套 DECK_ROWS。
 * 抽出来是为了给 nameDeck 画框标注，也方便单测直接断言坐标。
 */
export function slotBoxes(img, opts = {}) {
  const W = img.width, H = img.height;
  const out = [];
  // ⚠️ 和 readDeck 走**同一套几何**：探测成功就用探测的，失败才回落常数。
  //    两边各算各的 → nameDeck 画的框会跟 readDeck 读的格错开一格，模型就按框去数，
  //    数到的是"错的那一套"（2026-09-23：两处都写死 count=6 时就是这么对不上的）。
  const { rows: ROWS } = deckGeometry(img, opts);
  for (let r = 0; r < ROWS.length; r++) {
    const g = ROWS[r];
    const size = Math.max(8, Math.round(g.size * W));
    const hx = Math.floor(size / 2);
    const cy = Math.round(g.y * H);
    for (let i = 0; i < rowCount(g, r, opts); i++) {
      const cx = Math.round(g.x0 * W + i * g.pitch * W);
      out.push({ row: r, i, x0: cx - hx, y0: cy - hx, x1: cx + hx, y1: cy + hx });
    }
  }
  return out;
}

/** 两排用两种颜色画框，模型就能靠颜色区分上/下排，不用自己数行。 */
export const DECK_ROW_COLORS = [[255, 0, 255], [0, 255, 255]];   // 上排品红 / 下排青

// ---------------------------------------------------------------- 死亡结算页检测
//
// 真机踩过的坑（被 dsh 视觉模型独立复核确认）：
//   ① 挂机检测（AFK）的走廊/圆点判据会把**死亡结算页**误判成面板 —— 死亡页中央有白色
//      尸体+十字、四周白色花瓣光点，和"把圆球拖到终点"的浮层长得很像，于是 detectStable
//      连拍两帧都"像面板"，白拖半天还进 90s 冷却，反而挡住复活。
//   ② 决策模型偶尔把死亡结算页误判成 ingame，于是对着结算页按住左键乱打 / 空等。
//   ③ 复活点坐标漂移：模型给的 clickAt 或 correctPoint 会把绿「继续」按钮点歪（点中尸体/
//      十字），连点 4 次失败才整页刷新，丢掉这局进度。
//
// 用一个**纯像素、零额外模型调用**的检测统一兜住上面三件事：
//   死亡结算页最稳的签名 = 中下区一枚**高饱和绿**的「继续」按钮 + 紧挨着它下方的**灰色**
//   「关闭」按钮。游戏进行中即使有绿色花瓣/怪物，也不会在中下区 0.56~0.68 高度处同时配一枚
//   灰色按钮，所以这套签名精度接近 100%（已在 1156 张真机帧上验证：命中的全部落在
//   (0.499, 0.61)，没有散点误报）。
//
// @returns {found, at?, source}  at 是归一化 [x,y]（按钮中心），可直接当点击坐标用。

const isBrightGreen = (p) => p && p[1] > 180 && (p[1] - p[0]) > 50 && (p[1] - p[2]) > 50;
const lumOf = (p) => (p ? 0.299 * p[0] + 0.587 * p[1] + 0.114 * p[2] : 0);
const isNeutralGray = (p) =>
  p && Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2]) < 45 &&
  lumOf(p) > 75 && lumOf(p) < 215;

export function detectDeathRespawn(img) {
  const W = img.width, H = img.height;
  // 中下区（死亡按钮所在的纵向带）；比整屏扫描更省，也顺带排除顶部/底部 HUD 的绿。
  const box = [Math.round(0.32 * W), Math.round(0.50 * H), Math.round(0.68 * W), Math.round(0.72 * H)];
  const bw = box[2] - box[0], bh = box[3] - box[1];
  // 注意：labelComponents 返回的坐标是**相对 box** 的，下面统一换算成全图坐标再判。
  const greenBlob = (c) => {
    const x0 = c.x0 + box[0], x1 = c.x1 + box[0];
    const y0 = c.y0 + box[1], y1 = c.y1 + box[1];
    const bb = (x1 - x0 + 1) * (y1 - y0 + 1);
    const cy = c.cy + box[1];
    return c.n / bb > 0.45 && c.n >= 500 && c.n <= 40000 && cy / H >= 0.56 && cy / H <= 0.68;
  };
  const { mask: gMask } = pixels.toMask(img, isBrightGreen, box);
  const greens = pixels.labelComponents(gMask, bw, bh, { minSize: 500 }).filter(greenBlob);
  if (!greens.length) return { found: false, source: "pixel-death" };
  const g = greens.reduce((a, b) => (b.n > a.n ? b : a));   // 面积最大的实心绿块 = 「继续」
  const gx = g.cx + box[0], gy = g.cy + box[1];
  // 紧挨下方（主要在其正下方）要有灰色「关闭」按钮 —— 这是死亡页独有的配对签名。
  const { mask: mMask } = pixels.toMask(img, isNeutralGray, box);
  const grays = pixels.labelComponents(mMask, bw, bh, { minSize: 400 });
  const near = grays.find((c) => {
    const cx = c.cx + box[0], cy = c.cy + box[1];
    return Math.abs(cx - gx) < 0.09 * W && (cy - gy) > -0.03 * H && (cy - gy) < 0.14 * H && c.n > 300;
  });
  if (!near) return { found: false, source: "pixel-death" };
  return {
    found: true,
    at: [+((g.cx + box[0]) / W).toFixed(4), +((g.cy + box[1]) / H).toFixed(4)],
    source: "pixel-death",
  };
}

// ---------------------------------------------------------------- 标题页「开始」按钮检测
//
// 真机踩过的坑（2026-09-20 实测，整轮 0% 在局内、无限 menu→reload）：
//   标题页那颗绿「开始 ▶」按钮，**模型给的坐标会漂**。设计时假设它"每轮都稳定指在
//   ~[0.555,0.54]"，但那只是在某一段时间成立；实测同一模型先后给出 [0.6,0.4] 和
//   [0.8,0.2]，纵向偏 100px 以上 —— 点在按钮上方的空白草地上。
//   更糟的是 `correctPoint(..., { expectSize: 90 })` 只开 90×90 的搜索窗，
//   够不着 100px 外的真按钮，于是 `fix.ok === false`，代码按设计"保留模型原坐标"
//   （那一处是为了**不退回被污染的缓存**，本身没错），结果就是连点不中 →
//   `menu_click source="model"` → streak 涨到 4 → 整页 reload（这游戏加载极慢，
//   一次 reload 白等好几分钟）→ 回到标题页 → 再点空 …… 死循环。
//
// 为什么值得单独做一个纯像素检测（而不是把搜索窗开大）：
//   ① 「开始」按钮的颜色签名**极其干净**：真机 3 帧实测，按钮绿 ≈ (67,156,49)、
//      草地绿 ≈ (69,154,92)，两者 R/G 几乎相同、**只在蓝通道分开**（G-B：107 vs 62）。
//      用 `G-B > 70 && G > 130` 做掩膜，在 [0.35W..0.75W]×[0.40H..0.68H] 这条带里
//      **每帧都恰好只命中一个连通块**，且 bbox 稳定在 [1004,429,1126,484]（1910×842）。
//   ② 零模型调用、零额外截图（复用本步已有的 shotPix 缓存），比"问模型再校正"便宜得多。
//   ③ 和死亡页的绿「继续」按钮是同一套思路（见 detectDeathRespawn）：**像素给位置**，
//      模型只负责判"这是哪一页"。位置这种事本来就不该让模型猜。
//
// 安全边界：只在模型判出 `screen === "menu"` 的分支里调用，和 detectDeathRespawn 一样，
// 不参与"当前是什么页面"的判断，所以不会因为游戏内出现绿色花瓣而误触发主流程。
//
// @returns {found, at?, box?, source}  at 是归一化 [x,y]（按钮中心），可直接当点击坐标用。

// 标题页「开始」按钮的绿：比草地绿更"纯"（蓝通道低得多）。阈值 70 落在按钮(107)与草地(62)中间。
const isStartButtonGreen = (p) => p && p[1] > 130 && (p[1] - p[2]) > 70;

export function detectMenuStart(img) {
  const W = img.width, H = img.height;
  // 中带：logo 在 ~0.24H，按钮在 ~0.54H；上界切掉 logo 文字，下界切掉底部 HUD/版权行。
  const box = [
    Math.round(0.35 * W), Math.round(0.40 * H),
    Math.round(0.75 * W), Math.round(0.68 * H),
  ];
  const bw = box[2] - box[0], bh = box[3] - box[1];
  // 注意：labelComponents 返回的坐标是**相对 box** 的，下面统一换算成全图坐标再判。
  const { mask } = pixels.toMask(img, isStartButtonGreen, box);
  const blobs = pixels.labelComponents(mask, bw, bh, { minSize: 1200 }).filter((c) => {
    const x0 = c.x0 + box[0], x1 = c.x1 + box[0];
    const y0 = c.y0 + box[1], y1 = c.y1 + box[1];
    const w = x1 - x0 + 1, h = y1 - y0 + 1;
    const fill = c.n / (w * h);
    const cx = (c.cx + box[0]) / W, cy = (c.cy + box[1]) / H;
    // ⚠️ 下面第二条（宽度下限）是**排除死亡页绿「继续」的关键**，不能删：
    //    死亡页那颗按钮的颜色签名和「开始」几乎一样（同样满足 G-B>70），实测 60 张死亡帧里
    //    有 28 张会被"只按颜色+形状"的判据误命中。两者真正的区别是**尺寸**：
    //      标题页「开始」 bbox ≈ 122×55（w/W ≈ 0.064，1910 宽下）
    //      死亡页「继续」 bbox ≈ 79~90×46（w/W ≈ 0.041~0.047）
    //    阈值取 0.055 落在两者中间（122 > 105 > 90），两边都留了余量，且是**比例**，
    //    换视口会自动跟着缩。位置带只是再加一道保险边（死亡页按钮在 cy≈0.61，本就出界）。
    return fill > 0.6 && (w / h) > 1.6 && (w / h) < 4.5
      && w >= 0.055 * W
      && cx > 0.45 && cx < 0.70 && cy > 0.46 && cy < 0.62;
  });
  if (!blobs.length) return { found: false, source: "pixel-menu" };
  const b = blobs.reduce((a, c) => (c.n > a.n ? c : a));   // 面积最大 = 按钮本体
  const x0 = b.x0 + box[0], x1 = b.x1 + box[0], y0 = b.y0 + box[1], y1 = b.y1 + box[1];
  return {
    found: true,
    at: [+((b.cx + box[0]) / W).toFixed(4), +((b.cy + box[1]) / H).toFixed(4)],
    box: [x0, y0, x1, y1],
    source: "pixel-menu",
  };
}

/**
 * 裁出卡组区域、并在图上**把算好的 10 个格子逐个描出来**。
 *
 * 为什么要描框：实测模型会在"上排最后一格"上错位 —— 把第 5 格的玫瑰报到第 4 格、
 * 第 5 格填 null（真机截图核对确认，像素的图标指纹反而是对的）。纯靠文字叮嘱
 * "别按列对齐"治不住，把框画上去它就没得猜了。
 */
export function annotateDeck(img, box = deckBox(img), scale = 2) {
  const c = pixels.crop(img, box, scale);
  const [bx, by] = box;
  const inCrop = (b) => {
    const x0 = (b.x0 - bx) * scale, y0 = (b.y0 - by) * scale;
    const x1 = (b.x1 - bx) * scale, y1 = (b.y1 - by) * scale;
    return [[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]];
  };
  for (const b of slotBoxes(img)) {
    pixels.drawPolyline(c, inCrop(b), DECK_ROW_COLORS[b.row] || [255, 0, 255], 1);
  }
  return c;
}

/**
 * 让模型认一遍这两排卡（只在**像素发现变了**时调用，所以不需要高频）。
 * 返回 { ok, slots:[{row,i,name,rarity}], colors:[{hex,rarity}] }。
 */
// 模型"答不出来"时会塞的托词 / 会把别的东西当成名字 —— 一律丢掉，别写进卡组清单。
// 实测收集（2026-09-24，20 次成功调用里几乎每格都抖）：
//   ① **稀有度词**：告诉它"稀有度用中文：普通/罕见/…"之后，它就把这些词填进 name；
//   ② **键位角标**：下排格子下方有 [1]..[6]，它读成 "[1]"/"1"；
//   ③ 泛称："花瓣"/"卡片"；④ 空话："无"/"未知"/"null"。
const RARITY_WORDS = new Set([
  "普通", "罕见", "稀有", "史诗", "传说", "传奇", "神话", "究极", "超极", "超级",
  "common", "unusual", "rare", "epic", "legendary", "mythic", "ultra", "super",
]);
const NAME_JUNK = new Set(["花瓣", "卡片", "无", "未知", "null", "none", "?", "-"]);

/**
 * 把模型给的"名字"洗干净 —— 只留真可能是花瓣名的。
 * 为什么必须洗：这些脏名字会一路流进 `slotNames` → dashboard 的卡组清单 → 配装判断，
 *   而且**不报错**（看起来就是"这一格是『史诗』这张卡"）。
 */
export function cleanPetalName(v) {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s) return null;
  if (NAME_JUNK.has(s.toLowerCase())) return null;
  if (RARITY_WORDS.has(s) || RARITY_WORDS.has(s.toLowerCase())) return null;   // 稀有度词 ≠ 卡名
  if (/^\[?\s*\d+\s*\]?$/.test(s)) return null;                                // 键位角标 [1] / 1
  if (s.startsWith("#")) return null;                                          // 色号
  // **提示词模板残留**：为了让 JSON 示例不再给模型当"默认答案"用，示例里的 name 现在写的是
  // 占位符（`<照格子下方印的字填>`）。模型偶尔会把它原样抄回来 —— 那是模板，不是花瓣名。
  // 判据：带尖括号/中文括号、或含"填/名字/占位/示例"。真花瓣名不可能长这样。
  if (/[<>（）【】]/.test(s)) return null;
  if (/填|名字|占位|示例|略/.test(s)) return null;
  return s;
}

export async function nameDeck(vlm, provider, img, opts = {}) {
  const box = opts.box || deckBox(img);
  //
  // ⚠️ 格数必须**按实际画出来的框**算，一个字都不能写死（2026-09-24 事故）：
  //    `DECK_ROWS` 的 count 会随解锁变（10 → **12**），几何侧（slotBoxes/deckBox/readDeck）
  //    早就跟着算了，唯独这段提示词还写着"每排各 5 格 / 共 10 格 / i=0..4"。
  //    于是模型看着图上 **12 个框**，却被要求报 **10 格** —— 它只能自己瞎凑：
  //      · 35% 的调用 JSON 直接解析失败（实测 31 次里 11 次 ok:false，输出结构整个崩掉，
  //        比如返回 `[{"slots":[...]},{"slots":[...]}]` 这种"一格一个对象"的畸形数组）；
  //      · 剩下能解析的，**12 个槽位全部**名字抖动（同一格一会儿"花粉"一会儿"基本"）；
  //      · 顺带把稀有度词、键位角标读成了卡名。
  //    教训：**凡是"有几个格子/几个按钮"这类计数，一律从几何层现算，不要抄进提示词。**
  const boxes = slotBoxes(img, opts);
  const perRow = [];
  for (const b of boxes) perRow[b.row] = (perRow[b.row] || 0) + 1;
  const n0 = perRow[0] || 0;
  const n1 = perRow[1] || 0;
  const total = boxes.length;
  const idx = (n) => (n <= 1 ? "0" : `0..${n - 1}`);
  //
  // ⚠️ **候选名单（认名稳定性的第 1 层）**（2026-09-24）：
  //    之前只写"name 只填花瓣的名字（如 基本/玫瑰/叶子…）"—— 那是**举例**，不是约束。
  //    模型看到一片糊的帧时，会直接从脑子里挑一个最常见 bot 进去（真机上出现过
  //    "整块 12 格全被读成『基本』"）。真正在用的名字空间其实很小，所以改成**明确候选**：
  //    由 `petalnames.candidatesFor()` 按**这一格的像素稀有度**筛出来传进来 ——
  //    黄底不可能是「石头」，紫底不可能是「米」。
  //    ⚠️ 但候选只是**提示不是牢笼**：候选歪了的时候，硬把答案拉回候选里比抖动更糟
  //    （错误会被投票表永久固化）。所以词表里没的名字、模型确实读到的，照样收。
  const only = Array.isArray(opts.only) ? opts.only : null;
  // `candidates` 可以是「名字数组」（全帧通用）或「{稀有度:[名字]}」的映射 —— 后者更有约束力：
  //   直接告诉它"黄底只可能是 X/Y/Z"，比含糊说"常见名字有…"管用得多。
  const candArr = Array.isArray(opts.candidates) ? opts.candidates.filter(Boolean).slice(0, 8) : [];
  // ⚠️ `{}` 是 **truthy** —— 只判 `!Array.isArray` 会让"空映射"也走进候选分支，
  //    于是提示词里出现一句「你以前认过的名字：」后面**空一截**。那比不给更糟：
  //    模型看到"这里本来该有名字"会更倾向于自己编一个顶上。所以空映射按"没有"处理。
  const candMapRaw = !Array.isArray(opts.candidates) ? opts.candidates : null;
  const candMap = candMapRaw && Object.keys(candMapRaw).length ? candMapRaw : null;
  // ⚠️ **候选串的措辞在 2026-09-24 被整段改写**（原来写的是"只能从上面这串里选"）。
  //    真帧实锤：卡组 14 格上明明白白印着「叶子/玫瑰/玻璃/刺/轻/花粉/豌豆/米/石头」，
  //    模型却把 7 格填成候选第一项「基本」、7 格填成第二项「玫瑰」—— 候选串被当成了
  //    **调色板**，模型不再去读格子上的字，只在 6 个词里挑一个"最像的"。所以：
  //      · 候选只在**有证据**时下发（见 petalnames.candidatesFor），而且是"你以前认过的"，
  //        措辞必须降级成**参考**，绝不能是"从这个范围里选"；
  //      · 主指令回到"照着格子下方印的字念"—— 那是这张画面上**唯一权威**的信息。
  // ⚠️ 候选串的分隔符是 **顿号**，不是 `" / "`（2026-09-24 改）。原因：用 `" / "` 时模型
  //    会**照着这个格式**回一个"二选一"答案 —— 线上票里真出现了 `叶片/叶子` 这种组合串，
  //    它当名字就永远攒不到 2 票（每次的组合还不一样），这一格等于白扔。
  //    顿号在中文里是**列举**分隔符，不会被读成"从里面挑一个"。
  //    归一层的 `primaryAlt` 也顺手把 `/`、`、` 都切开了（双保险，不只靠提示词）。
  const candLine = candArr.length
    ? `\n你以前在这副卡组上认过这些名字，仅供参考（**不是让你从里面挑一个**）：${candArr.join("、")}。\n`
      + "⚠️ 格子上印的字和这串不一样时，**以格子上的字为准**。"
    : candMap
      ? `\n你以前认过的名字，仅供参考（**按稀有度分**，不是让你从里面挑一个）：\n`
        + Object.entries(candMap).map(([r, arr]) => `  ${r}：${(arr || []).join("、")}`).join("\n")
        + "\n⚠️ 格子上印的字和这串不一样时，**以格子上的字为准**。"
      : "";
  const onlyLine = only && only.length
    ? `\n**本次只需回答第 ${only.map((o) => `${o.row}:${o.i}`).join("、")} 这几格**，其余格子原样填 null。\n`
    : "";
  const b64 = pixels.encodePng(annotateDeck(img, box, opts.scale || 2)).toString("base64");
  const prompt = [
    `这是一款浏览器游戏底部的**花瓣卡组**区域，上下两排：上排 ${n0} 格、下排 ${n1} 格，共 ${total} 格。`,
    `**图上已经用方框把这 ${total} 个格子逐个标出来了**：`,
    `  品红色（紫红）的 ${n0} 个框 = 上面那排（row=0，格子较大）；`,
    `  青色（浅蓝）的 ${n1} 个框 = 下面那排（row=1，格子较小）。`,
    "请**一个框一个框地读**：同一排内自左至右依次编号。也就是——",
    `品红框从左到右 = row0 的 i=${idx(n0)}；青框从左到右 = row1 的 i=${idx(n1)}。`,
    "每一格读出：它是哪种花瓣、这一格的稀有度。",
    // 🔴 **每格里都印着名字**（真帧 2026-09-24 逐格确认：格子内部、图标**正下方**有一行
    //    带黑边的白色字，上下两排**都有**）。之前这条写成了"每一格的下方就印着名字"，
    //    模型读图时找不到"格子下方"（那里只有下一格或者屏幕边缘），于是大半格子返回 null。
    //    另外这里也**不能再**写"下排只有 [n] 角标" —— 下排格子外**多**一个 `[n]` 快捷键角标
    //    （在格子边框外面、名字那行旁边），名字照样印在格里；写成"只有角标"会让人以为
    //    下排没有名字可抄，直接放弃读。
    "🔴 **每一格的内部、图标正下方印着一行白底黑边的中文花瓣名**（「叶子」「玫瑰」「豌豆」这种两三个字）。"
      + "**先照着那串字念**；只有字糊得实在看不清时，才看图标形状猜一个。",
    '只输出 JSON，不要任何其它文字：{"slots":[{"row":0,"i":0,"name":"<照格子下方印的字填>","rarity":"普通"}],"note":""}',
    "⚠️ **不要按「列」把两排对齐** —— 两排的左右起点并不相同（下排更窄、整体偏右）。",
    `以上面画出来的框为准，有几个框就读几格，**这 ${total} 格每一格都要出现在结果里**（看不清的也要给这一格）。`,
    `⚠️ 下排格子**外面**多一个 [1]..[${n1}] 的**键位角标**（贴在格子边框外侧），那是快捷键编号，**不是花瓣名字**，不要读进 name；`,
    "    格子里面印的那行中文才是名字 —— 上下两排一样都有，别因为看到一个 [n] 就以为这格没名字。",
    // 这里原来举例"（如 基本/玫瑰/叶子/刺/米/豌豆/石头/玉米…）"—— 8 个真名同样是锚，
    // 一并删掉：只留"填格子下方印的字"这一条判据，不给任何词。
    "⚠️ name 填花瓣的名字（**照格子下方印的字填**）；"
      + "**稀有度词（普通/罕见/稀有/史诗/传说/神话/究极/超极）绝对不能填进 name**。",
    "稀有度用中文：普通/罕见/稀有/史诗/传说/神话/究极/超极。",
    "**实在看不清的格子 name 和 rarity 都填 null，绝对不要猜、也不要把别格的答案挪过来。**",
    candLine.trim() ? candLine.trim() : null,
    onlyLine.trim() ? onlyLine.trim() : null,
  ].filter(Boolean).join("\n");
  const raw = await vlm.call(provider, b64, prompt);
  //
  // 兜底解析：模型偶尔会把结构整个弄坏（实测返回过 `[{"slots":[…]},{"slots":[…]}]`
  // 这种"一格一个对象"的畸形数组，也有 JSON 被截断一半的）。那时候 `obj.slots` 不是数组，
  // 整次认卡直接作废 —— 代价是**这一轮卡组一个名字都没有**。
  // 所以退一步：把文本里**所有带 row/i 的对象**抠出来抢救。宁可拿到残缺但坐标明确的结果，
  // 也不要全丢（坐标明确 = 后续 `slotNames` 能正确贴回槽位，不会张冠李戴）。
  // 两条路**合起来用**，不是二选一：
  //   · 主解析：走 `extractJson` 拿到规范结构 —— 但它**只取第一个平衡块**，所以模型要是
  //     返回 `[{"slots":[…格1]},{"slots":[…格2]}]`（实测出现过），它只能拿到第一格；
  //   · 全文扫描：把原文里所有带 row/i 的对象抠出来补齐剩下的格子。
  //   ⚠️ 顺序有意义：**主解析的优先**（它是模型最先写下的、最完整的那一块），扫描只补空缺。
  const seen = new Set();
  const slotsArr = [];
  const addSlot = (s) => {
    const r = Number(s?.row), i = Number(s?.i);
    if (!Number.isInteger(r) || !Number.isInteger(i)) return;
    const k = `${r}:${i}`;
    if (seen.has(k)) return;            // 同一格出现多次 → 只认第一次
    seen.add(k);
    slotsArr.push(s);
  };
  try {
    const obj = JSON.parse(vlm.extractJson(String(raw)));
    if (Array.isArray(obj?.slots)) for (const s of obj.slots) addSlot(s);
  } catch { /* 主解析没成，全靠下面的扫描 */ }
  for (const m of String(raw).matchAll(/\{[^{}]*\}/g)) {
    try { addSlot(JSON.parse(m[0])); } catch { /* 这一段不是合法对象，跳过 */ }
  }
  const slots = slotsArr.map((s) => ({
        row: Number(s.row), i: Number(s.i),
        // ⚠️ 名字必须过一遍 cleanPetalName：模型会把稀有度词/键位角标/色号填进 name，
        //    不洗就变成"这一格装了一张叫『史诗』的卡"，而且一路静默流到配装判断里。
        name: cleanPetalName(s.name),
        rarity: typeof s.rarity === "string" && s.rarity ? s.rarity : null,
      })).filter((s) => Number.isInteger(s.row) && Number.isInteger(s.i));
  // `only` = 补扫模式：这一趟只问其中几格，别格的答案一律丢掉（模型 often 顺手把整排都答了，
  // 那些没被要求的答案谁也说不清是它真看到的还是顺手复制的，混进来会污染投票）。
  const final = only && only.length ? slots.filter((s) => only.some((o) => o.row === s.row && o.i === s.i)) : slots;
  return { ok: final.length > 0, slots: final, asked: only ? only.length : total, box, raw: String(raw).slice(0, 400) };
}

/**
 * 把模型认出的名字贴回槽位，得到一份可以直接展示/落盘的卡组清单。
 * 模型没认出的格子 name 记为 null —— **不要**用像素类别去"猜"名字。
 *
 * 稀有度反过来：**像素认得就听像素的**。
 * 理由：底色→稀有度是像素侧的**向量空间**判的（见 `colorvec`），稳定、可复现；
 * 而模型每认一次的稀有度是单帧单次判断，会飘 —— 真机上同一套全普通的卡，
 * 模型偏偏把「玫瑰」那格说成「罕见」，底色却和旁边 9 格一模一样。
 * 所以：像素认得这个底色（`rarity !== "?"`）就用像素的；底色没见过才采信模型。
 * ⚠️ 2026-09-27：原来这里还会"顺便让这次认卡把它学下来"（`colorPairs` + `mergeColors`
 *   写 hud-colors.json），那条路**已删除** —— 它没有任何反对意见的来源，
 *   形状上是"越跑越准"，实际上是"越跑越脏"。现在"认不出"靠 `mergeCardAnchors` 补。
 */
export function slotNames(deck, named) {
  return deck.slots.map((s) => {
    const hit = (named?.slots || []).find((n) => n.row === s.row && n.i === s.i);
    // ⚠️ 用 isRarityName 而不是 `!== "?"`：底色没见过的格子，rarityOf 返回的是**色号本身**
    //    （形如 #c8b0e0）而不是 "?"，直接当稀有度用会把色号写进面板。
    const fromPixels = isRarityName(s.rarity) ? s.rarity : null;
    return {
      row: s.row, i: s.i,
      name: hit?.name || null,
      rarity: fromPixels || hit?.rarity || null,
      bg: hexOf(s.bg),
      icon: s.hash,
    };
  });
}

// ---------------------------------------------------------------- CLI：bench 用

if (process.argv[1] && process.argv[1].endsWith("monitor.mjs")) {
  const fs = await import("node:fs/promises");
  const files = process.argv.slice(2);
  const trk = deckTracker();
  for (const f of files) {
    const img = pixels.decodePng(await fs.readFile(f));
    const t = Date.now();
    const xp = readXp(img);
    const t1 = Date.now();
    const deck = readDeck(img);
    const t2 = Date.now();
    const st = trk.push(deck);
    console.log(`\n${f.split("/").pop()}  (${img.width}x${img.height})`);
    console.log(`  经验条: ok=${xp.ok} ratio=${xp.ok ? xp.ratio.toFixed(3) : "-"} bar=${JSON.stringify(xp.barBox || xp.why)}  ${t1 - t}ms`);
    console.log(`  卡组  : ok=${deck.ok} valid=${deck.valid}/10 读到=${JSON.stringify(deck.rows.map((r) => r.found))} ${t2 - t1}ms`);
    console.log(`         稀有度统计 ${JSON.stringify(deck.rarityCounts)}`);
    console.log(`         稳定向量 ready=${st.ready} changed=${st.changed} unstable=${st.unstable}`);
    console.log(`         ${st.vector}`);
    if (st.changed) {
      const a = String(st.from).split("|"), b = String(st.to).split("|");
      const diff = a.map((x, i) => (x === b[i] ? null : `#${i}: ${x} -> ${b[i]}`)).filter(Boolean);
      console.log(`         变化: ${diff.join("  ")}`);
    }
    if (process.env.MON_DETAIL) {
      for (const s of deck.slots) {
        console.log(`         [r${s.row}i${s.i}] ${String(s.rarity).padEnd(8)} bg=${hexOf(s.bg)} share=${s.share} dark=${s.dark} hash=${s.hash}`);
      }
    }
  }
}
