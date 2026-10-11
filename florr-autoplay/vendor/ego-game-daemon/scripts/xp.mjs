// ego-game-daemon / xp.mjs —— 经验曲线（等级 ↔ 经验值 换算）。
//
// 为什么要有这个文件：
//   HUD 上那条经验条读出来的 `pct` 是**本级内的进度**（0..1），而**不同等级升一级要的经验
//   差得远** —— 28 级只要 2600，60 级要 26675，100 级要 313075。于是"经验条涨了 1%"
//   在 100 级值 3130 点经验、在 28 级只值 26 点，**差 120 倍**。
//   不换算就说不清 RSI 到底干得怎么样：只看 Δpct 会把"高等级慢"误读成"打法变差了"，
//   只看 Δlevel 又等于没有信号（高级别上一条命连 1% 都涨不到，整数级恒为 0）。
//
// 数据源：florr.io 中文维基《经验值》页的"累计经验"列，**用相邻累计差分**得到每一级的
//   需求（`need[L] = A[L+1] − A[L]`）。用差分而不是直接抄"升级所需"那一列，是因为差分
//   能自校验：抄错一个数会在相邻比值上显出毛刺（校验脚本跑过：13 级以上全部落在
//   1.02~1.15 的平滑区间；1~12 级本来就是陡的台阶，属正常）。
//   表只到 191 级，再往上按末段几何比值外推（游戏等级上限 311）。
//
// 全部纯函数、不碰浏览器/文件，可离线单测（见 test-xp.mjs）。

/** 表覆盖到的最高等级（need 数组的下标上限）。 */
export const XP_TABLE_MAX_LEVEL = 191;

/**
 * `need[L]` = 从 **L 级**升到 L+1 级所需经验。下标就是"当前等级"：`need[28] = 2600`。
 * `need[0]` 是占位 0（没有 0 级），这样下标不用偏移，读起来不犯错。
 */
export const XP_TO_NEXT = [
  0, 25, 50, 75, 100, 150, 175, 225, 275, 325, 375, 425,
  500, 575, 650, 725, 825, 925, 1025, 1125, 1250, 1375, 1525, 1675,
  1825, 2000, 2200, 2400, 2600, 2825, 3075, 3325, 3625, 3925, 4250, 4575,
  4950, 5350, 5775, 6225, 6700, 7200, 7750, 8325, 8950, 9625, 10325, 11075,
  11875, 12725, 13650, 14600, 15650, 16750, 17900, 19150, 20475, 21875, 23375, 24975,
  26675, 28475, 30400, 32425, 34575, 36875, 39325, 41925, 44675, 47600, 50700, 54000,
  57500, 61200, 65150, 69325, 73775, 78475, 83475, 88775, 94400, 100350, 106675, 113375,
  120475, 128000, 135975, 144450, 153400, 162925, 172975, 183650, 194950, 206925, 219600, 233050,
  247275, 262350, 278300, 295200, 313075, 332025, 352075, 373300, 395775, 419575, 444750, 471375,
  499575, 529425, 561000, 594400, 629750, 667125, 706700, 748525, 792800, 839600, 889125, 941500,
  996875, 1055450, 1117375, 1182875, 1252100, 1325325, 1402725, 1484550, 1571050, 1662475, 1759150, 1861300,
  1969300, 2083425, 2204050, 2331500, 2466225, 2608575, 2759000, 2917950, 3085875, 3263325, 3450775, 3648850,
  3858075, 4079125, 4312600, 4559250, 4819775, 5094975, 5385625, 5692600, 6016825, 6359225, 6720825, 7102700,
  7505950, 7931750, 8381400, 8856175, 9357450, 9886750, 10445550, 11035550, 11658400, 12315975, 13010150, 13742950,
  14516500, 15333050, 16194975, 17104750, 18065025, 19078550, 20148275, 21277275, 22468800, 23726275, 25053350, 26453800,
  27931675, 29491175, 31136825, 32873300, 34705600, 36638925, 38678825, 40831100, 43101925, 45497750, 48025400, 50692075,
];

/**
 * 表外外推用的末段几何比值（need[190]/need[189]）。
 * 实测末段每级约 +5.6%，高等级段非常稳定（185~191 级逐段比值都在 1.055 附近）。
 */
export const XP_TAIL_RATIO = 1.0556;

/** 游戏等级上限（维基：level cap = 311）。外推别越过它。 */
export const XP_LEVEL_CAP = 311;

const clamp01 = (v) => {
  const x = Number(v);
  if (!Number.isFinite(x)) return 0;
  return Math.max(0, Math.min(1, x));
};

/**
 * 从 L 级升到 L+1 级需要多少经验。纯函数。
 * 表内查表；表外按 `XP_TAIL_RATIO` 几何外推，且不会超过等级上限太多（再往上没真值，
 * 宁可给一个"量级对"的数，也不要返回 Infinity / NaN 把奖励函数打穿）。
 */
export function xpToNext(level) {
  const L = Math.floor(Number(level));
  if (!Number.isFinite(L) || L < 1) return 0;
  if (L < XP_TO_NEXT.length) return XP_TO_NEXT[L];
  const over = L - (XP_TO_NEXT.length - 1);
  const base = XP_TO_NEXT[XP_TO_NEXT.length - 1];
  return Math.round(base * Math.pow(XP_TAIL_RATIO, over));
}

/**
 * 升到 level 级时的**累计**经验（level 级起点）。纯函数。
 * 表内直接累加（表很短，192 项，每次重算也不到微秒，不值得做前缀和缓存——
 * 缓存反而会引入"改了表忘了清缓存"这类静默不一致）。
 */
export function xpAt(level) {
  const L = Math.floor(Number(level));
  if (!Number.isFinite(L) || L < 1) return 0;
  let s = 0;
  for (let i = 1; i < L; i++) s += xpToNext(i);
  return s;
}

/**
 * **级坐标**：把"等级 + 本级进度"压成一个连续实数。
 * 跨级自动衔接（28.9 → 29.1 只差 0.2 级），拿它做差就是"总共涨了几级"。纯函数。
 */
export function levelCoord({ level, pct } = {}) {
  const L = Number(level);
  if (!Number.isFinite(L)) return null;
  return L + clamp01(pct);
}

/** 绝对经验：本级起点 + pct × 本级需求。纯函数。 */
export function xpAbs({ level, pct } = {}) {
  const L = Math.floor(Number(level));
  if (!Number.isFinite(L) || L < 1) return null;
  return xpAt(L) + clamp01(pct) * xpToNext(L);
}

/**
 * 两次读数之间涨了多少。纯函数。
 *
 * @returns {{ok:boolean, levels:number, xp:number, levelGain:number, pctGain:number, why:?string}}
 *   · `levels` —— 级当量（连续，含跨级）；**奖励函数吃这个的小数部分**
 *   · `xp`     —— 绝对经验点数（用曲线换算，跨级也准）
 *   · `levelGain` —— 整数级跳跃（= to.level − from.level）
 *   · `pctGain`   —— 级内进度增量（= to.pct − from.pct，跨级时为负，正常）
 *
 * ⚠️ 两个数**加起来才是完整级当量**：`levels === levelGain + pctGain`。
 *    RL 里 `levelGain` 和 `xpGain` 分别计权是为了让"整数级"和"级内进度"
 *    两条可信度不同的信号能分开调权重，不是重复计奖。
 */
export function xpDelta(from = {}, to = {}) {
  const a = levelCoord(from), b = levelCoord(to);
  if (a == null || b == null) return { ok: false, levels: 0, xp: 0, levelGain: 0, pctGain: 0, why: "no_reading" };
  const fa = xpAbs(from), fb = xpAbs(to);
  if (fa == null || fb == null) return { ok: false, levels: 0, xp: 0, levelGain: 0, pctGain: 0, why: "no_reading" };
  const fl = Math.floor(Number(from.level)), tl = Math.floor(Number(to.level));
  if (!Number.isFinite(fl) || !Number.isFinite(tl)) {
    return { ok: false, levels: 0, xp: 0, levelGain: 0, pctGain: 0, why: "no_reading" };
  }
  return {
    ok: true,
    levels: b - a,
    xp: fb - fa,
    levelGain: tl - fl,
    pctGain: clamp01(to.pct) - clamp01(from.pct),
    why: null,
  };
}

/**
 * 速率：把一次增量折算成"每小时"。纯函数。
 * ms ≤ 0（同一帧的两次读数）不给速率，而不是返回 Infinity —— Infinity 进 Q 表
 * 会把整条臂洗成垃圾（rl.mjs 的 sanitizeQ 只能事后救，不如这里就不产）。
 *
 * @returns {{levelsPerHour:?number, xpPerHour:?number}}
 */
export function xpRate(delta, ms) {
  const t = Number(ms);
  const d = delta && delta.ok ? delta : null;
  if (!d || !Number.isFinite(t) || t <= 0) return { levelsPerHour: null, xpPerHour: null };
  const h = t / 3600000;
  return { levelsPerHour: d.levels / h, xpPerHour: d.xp / h };
}

/**
 * 按当前速率估算"还要多久升下一级"。纯函数。
 * 速率为 0 或负（在倒退/没读数）→ 返回 null，而不是 0 或 Infinity，
 * 免得面板上打出"还有 0 秒升级"这种假信号。
 */
export function xpEtaMs({ level, pct, levelsPerHour } = {}) {
  const L = Math.floor(Number(level));
  const r = Number(levelsPerHour);
  if (!Number.isFinite(L) || L < 1 || !Number.isFinite(r) || r <= 0) return null;
  const left = 1 - clamp01(pct);
  return (left / r) * 3600000;
}
