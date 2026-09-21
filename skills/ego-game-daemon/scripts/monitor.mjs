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
//   卡组上排: 5 槽，内底 59×59，中心 y=723.5，x=795.5 起，间距 79.55
//   卡组下排: 5 槽（带 [1]..[5] 快捷键），内底 42×42，中心 y=795.5，x=841 起，间距 56.75
// 所有几何都用**比例**存（除以基准宽高），换视口尺寸自动跟着缩。

const SELF = decodeURIComponent(import.meta.url.replace(/^file:\/\//, ""));
const SCRIPTS_DIR = SELF.slice(0, SELF.lastIndexOf("/"));
const SKILL_DIR = SCRIPTS_DIR.slice(0, SCRIPTS_DIR.lastIndexOf("/"));
const SKILLS_ROOT = SKILL_DIR.slice(0, SKILL_DIR.lastIndexOf("/"));
const pixels = await import(`${SKILLS_ROOT}/ego-browser-core/scripts/pixels.mjs`);

const BASE_W = 1910, BASE_H = 842;

/** 视野里唯一能确定是"经验条填充"的颜色（真机实测）。 */
const isFill = (p) => p && p[0] > 195 && p[1] > 185 && p[2] < 150 && Math.abs(p[0] - p[1]) < 70;
const isDark = (p) => p && p[0] < 45 && p[1] < 45 && p[2] < 45;

/** 名字条亮绿（只用来在找不到经验条时做兜底定位）。 */
const NAME_GREEN = [128, 192, 64];

// ---------------------------------------------------------------- 卡组几何（比例）

const DECK_ROWS = [
  // 上排：大槽（实测内底 59×59）
  { y: 723.5 / BASE_H, x0: 795.5 / BASE_W, pitch: 79.55 / BASE_W, size: 59 / BASE_W },
  // 下排：小槽，带 [1]..[5] 键位
  { y: 795.5 / BASE_H, x0: 841 / BASE_W, pitch: 56.75 / BASE_W, size: 42 / BASE_W },
];

/**
 * 稀有度底色参考表。**只把真机实测见过的颜色写进来**（普通=绿是实测的），
 * 其余留空由"模型认卡时顺便学到"（见 learnColors）。猜错颜色比读不到更糟。
 */
const RARITY_TABLE = {
  普通: [128, 208, 96],
};

/** 模型回传的「底色 → 稀有度」映射落盘后接着用，越跑越准。 */
export async function loadColors(path, fs) {
  try { return JSON.parse(await fs.readFile(path, "utf8")) || {}; } catch { return {}; }
}

export function mergeColors(learned, pairs) {
  let n = 0;
  for (const { hex, rarity } of pairs || []) {
    // 模型没认出来（null/"?"）或者只回了个色号的，都不要往学习表里塞
    if (!hex || !isRarityName(rarity)) continue;
    if (learned[hex] !== rarity) { learned[hex] = rarity; n++; }
  }
  return n;
}

export const hexOf = (c) => (c ? `#${c.map((v) => v.toString(16).padStart(2, "0")).join("")}` : null);

/**
 * 这个值是不是一个**稀有度名**（而不是色号 / "?"）。
 * rarityOf 在"底色没见过"时返回的是色号本身（#xxxxxx），别把它当稀有度用。
 */
export const isRarityName = (v) =>
  typeof v === "string" && v.length > 0 && v !== "?" && v !== "null" && !v.startsWith("#");

function rarityOf(bg, learned = {}) {
  const hex = hexOf(bg);
  if (hex && learned[hex]) return learned[hex];
  for (const [name, ref] of Object.entries(RARITY_TABLE)) {
    if (bg && Math.abs(bg[0] - ref[0]) <= 24 && Math.abs(bg[1] - ref[1]) <= 24 && Math.abs(bg[2] - ref[2]) <= 24) return name;
  }
  return hex || "?";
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
export function readXp(img) {
  const W = img.width, H = img.height;
  const box = [0, Math.round(0.09 * H), Math.round(0.26 * W), Math.round(0.26 * H)];
  const m = pixels.toMask(img, isDark, box);
  const comps = pixels.labelComponents(m.mask, m.w, m.h, { minSize: 80 })
    .map((c) => ({ ...c, x0: c.x0 + m.x0, y0: c.y0 + m.y0, x1: c.x1 + m.x0, y1: c.y1 + m.y0 }))
    .map((c) => ({ ...c, w: c.x1 - c.x0 + 1, h: c.y1 - c.y0 + 1 }));

  const cand = comps.filter((c) =>
    c.w / W >= 0.055 && c.w / W <= 0.14 &&
    c.h / H >= 0.010 && c.h / H <= 0.034 &&
    c.w / c.h >= 6.5 &&
    (c.x0 + c.x1) / 2 < 0.25 * W);
  if (!cand.length) return { ok: false, why: "no_bar", comps: comps.map((c) => [c.w, c.h]) };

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
  if (!scored.length) return { ok: false, why: "no_bar_inner", comps: cand.map((c) => [c.w, c.h]) };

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
  return { ok: true, ratio, barBox: [bar.x0, bar.y0, bar.x1, bar.y1], fillX, barW: bar.w };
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
 */
function iconSig(img, box, bg) {
  const [x0, y0, x1, y1] = box;
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  // 只取**图标那一条**：左右各内缩 22%，上下取 [10%, 62%]。
  // 下半部分是卡片名字（白字），它会被误当成"白色图标"，把豌豆这种图标的类别冲掉。
  const bx0 = x0 + Math.max(1, Math.round(w * 0.22)), bx1 = x1 - Math.max(1, Math.round(w * 0.22));
  const by0 = y0 + Math.round(h * 0.1), by1 = y0 + Math.round(h * 0.62);
  const bgc = hueSat(bg[0], bg[1], bg[2]);
  const votes = new Map();
  let icon = 0, tot = 0;
  for (let y = by0; y <= by1; y++) {
    for (let x = bx0; x <= bx1; x++) {
      const p = pixels.rgbAt(img, x, y);
      if (!p) continue;
      tot++;
      const c = hueSat(p[0], p[1], p[2]);
      if (c.s < 0.15) {
        // 近白/近灰：花瓣图标（基本那种）或卡片名字的文字
        if (bgc.s >= 0.15) { icon++; votes.set("w", (votes.get("w") || 0) + 1); }
        continue;
      }
      if (hueDist(c.h, bgc.h) > 30 || Math.abs(c.s - bgc.s) > 0.18) {
        icon++;
        const k = `h${Math.min(7, Math.floor(c.h / 45))}s${c.s < 0.35 ? 1 : c.s < 0.55 ? 2 : 3}`;
        votes.set(k, (votes.get(k) || 0) + 1);
      }
    }
  }
  if (!tot) return "0-";
  const cov = Math.min(3, Math.round((icon / tot) * 3));
  const top = [...votes.entries()].sort((a, b) => b[1] - a[1])[0];
  return `${cov}${top ? top[0] : "-"}`;
}

/**
 * 取一个槽位的**底色**（稀有度色）。
 *
 * ⚠️ 这是这一层最容易踩的坑：槽位底色**不只是稀有度**，它还叠着"这张卡正在冷却"的
 * 扇形暗罩（真机 d6 帧实测：同一格在有的帧里是 (128,208,96)，有的帧里被压成 (80,128,64)，
 * 比例≈0.63，也就是叠了一层约 37% 的黑）。直接读"出现最多的颜色"就会把**冷却**读成
 * **换了卡**，于是每隔几秒误报一次"卡组变了"。
 *
 * 判据：亮罩下的底色永远比暗罩亮，所以
 *   ① 先丢掉"近白"的（花瓣图标和卡片名字都是白的，不是底色）；
 *   ② 在剩下的候选里取**占比最大的亮色**（不是"最亮"—— 玉米那种黄图标比绿底还亮）；
 *   ③ 一个亮色候选都没有 → 这一格本轮**读不到**（整格被暗罩盖住了），交给多帧投票。
 *
 * @returns { bg, share, wiped, clean }。clean=底色占比高（≥0.5），此时图标指纹才可信。
 */
/**
 * 结构色的黑名单：这些颜色是**槽位本身的零件**，不是稀有度底色。
 * 真机实测 (96,176,80) 是槽位的外边框 —— 10 个格子都一样，所以它**不携带稀有度信息**。
 * 某些帧里（暗罩把内底色压得比框还暗）它会被"取亮色"挑中，于是稀有度被读成一个恒定色号。
 * 它虽然不会造成误报（恒定 = 不变化），但显示出来是噪音，所以直接判"本帧读不到"更诚实。
 */
const STRUCT_COLORS = [[96, 176, 80]];
const isStructural = (c) => c && STRUCT_COLORS.some((r) => Math.abs(c[0] - r[0]) <= 18 && Math.abs(c[1] - r[1]) <= 18 && Math.abs(c[2] - r[2]) <= 18);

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
  const all = [...cnt.entries()]
    .map(([k, n]) => ({ rgb: k.split(",").map(Number), share: n / Math.max(tot, 1) }))
    .sort((a, b) => b.share - a.share);
  const bright = all.filter((e) => e.share >= 0.12 && lum(e.rgb) >= 120 && lum(e.rgb) < 235);
  const darkShare = all.filter((e) => lum(e.rgb) < 120).reduce((s, e) => s + e.share, 0);
  const pick = bright.sort((a, b) => b.share - a.share)[0] || null;
  const use = pick && !isStructural(pick.rgb) ? pick : null;
  return {
    bg: use?.rgb || null,
    share: use ? Number(use.share.toFixed(3)) : 0,
    wiped: darkShare >= 0.25,          // 叠了冷却暗罩
    clean: !!use && use.share >= 0.5,
    structural: !!pick && !use,        // 挑中的是结构色 → 本帧判读不到
    top: all.slice(0, 3).map((e) => `${e.rgb.join(",")}@${e.share.toFixed(2)}`),
  };
}

/**
 * 读卡组两排共 10 个槽位。返回
 *   { ok, valid, slots:[{row,i,box,cx,cy,bg,share,rarity,hash,ok,wiped}], signature, rarityCounts }
 *
 * 单帧的结果带噪（冷却暗罩会让个别格子读不到），所以**不要**拿单帧的 signature 去判"变没变"——
 * 用 deckTracker 的多帧投票。这一层只负责"如实报告这一帧看到了什么"。
 */
export function readDeck(img, opts = {}) {
  const W = img.width, H = img.height;
  const learned = opts.learned || {};
  const slots = [];
  const rows = [];
  for (let r = 0; r < DECK_ROWS.length; r++) {
    const g = DECK_ROWS[r];
    const size = Math.max(8, Math.round(g.size * W));
    const cy = Math.round(g.y * H);
    let found = 0;
    for (let i = 0; i < 5; i++) {
      const cx = Math.round(g.x0 * W + i * g.pitch * W);
      const hx = Math.floor(size / 2);
      const x0 = Math.max(0, cx - hx), x1 = Math.min(W - 1, cx + hx);
      const y0 = Math.max(0, cy - hx), y1 = Math.min(H - 1, cy + hx);
      if (x1 - x0 < 6 || y1 - y0 < 6) continue;
      const box = [x0, y0, x1, y1];
      const b = slotBg(img, box);
      const ok = !!b.bg;
      if (ok) found++;
      slots.push({
        row: r, i, box, cx, cy,
        bg: b.bg, share: b.share, wiped: b.wiped,
        rarity: ok ? rarityOf(b.bg, learned) : "?",
        // 图标类别指纹对冷却暗罩免疫（乘性压暗不改色相/饱和度），所以只要读到就能算
        hash: ok ? iconSig(img, box, b.bg) : null,
        clean: b.clean,
        ok,
      });
    }
    rows.push({ row: r, expect: 5, found });
  }
  const sig = slots.map((s) => `${s.rarity}:${s.hash || "-"}`).join("|");
  const rarityCounts = {};
  for (const s of slots) if (s.ok) rarityCounts[s.rarity] = (rarityCounts[s.rarity] || 0) + 1;
  // 共识判据：10 个槽位里至少 7 个读出底色，才算"几何对得上"。
  const valid = slots.filter((s) => s.ok).length;
  return { ok: valid >= 7, valid, slots, rows, signature: sig, rarityCounts };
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
export function deckBox(img) {
  const W = img.width, H = img.height;
  const r0 = DECK_ROWS[0], r1 = DECK_ROWS[1];
  const top = Math.round((r0.y * H) - (r0.size * W) / 2) - 6;
  const bot = Math.round((r1.y * H) + (r1.size * W) / 2) + 6;
  // ⚠️ 左右边界必须**两排取并集**。上排起点更靠左（795.5 vs 841），只按某一排算就会把
  //    另一排的头/尾切掉 —— 真机踩到的就是：左边按上排的兄弟行 r1 算成 817，而上排第 1 格
  //    跨 766..825，被切掉大半个；模型于是看到"半格 + 4 个整格"，把上排整体读错一位
  //    （第 5 格的玫瑰被报到第 4 格、第 5 格填 null）。认卡错位先查这个框，别急着怪模型。
  const left = Math.min(r0.x0 * W - (r0.size * W) / 2, r1.x0 * W - (r1.size * W) / 2) - 8;
  const right = Math.max(
    r0.x0 * W + 4 * r0.pitch * W + (r0.size * W) / 2,
    r1.x0 * W + 4 * r1.pitch * W + (r1.size * W) / 2,
  ) + 8;
  return [Math.max(0, Math.round(left)), Math.max(0, top), Math.min(W, Math.round(right)), Math.min(H, bot)];
}

/**
 * 算 10 个槽位在**原图**坐标系里的方框。纯几何，跟着 readDeck 用同一套 DECK_ROWS。
 * 抽出来是为了给 nameDeck 画框标注，也方便单测直接断言坐标。
 */
export function slotBoxes(img) {
  const W = img.width, H = img.height;
  const out = [];
  for (let r = 0; r < DECK_ROWS.length; r++) {
    const g = DECK_ROWS[r];
    const size = Math.max(8, Math.round(g.size * W));
    const hx = Math.floor(size / 2);
    const cy = Math.round(g.y * H);
    for (let i = 0; i < 5; i++) {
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
export async function nameDeck(vlm, provider, img, opts = {}) {
  const box = opts.box || deckBox(img);
  const b64 = pixels.encodePng(annotateDeck(img, box, opts.scale || 2)).toString("base64");
  const prompt = [
    "这是一款浏览器游戏底部的**花瓣卡组**区域，上下两排、每排各 5 格。",
    "**图上已经用方框把 10 个格子逐个标出来了**：",
    "  品红色（紫红）的 5 个框 = 上面那排（row=0，格子较大）；",
    "  青色（浅蓝）的 5 个框 = 下面那排（row=1，格子较小、格子下方带 [1]~[5] 键位）。",
    "请**一个框一个框地读**：同一排内自左至右依次是 i=0,1,2,3,4。也就是——",
    "品红框从左到右 = row0 的 i=0..4；青框从左到右 = row1 的 i=0..4。",
    "每一格读出：它是哪种花瓣（看格子里的图标样子、以及格子下方的名字文字）、这一格的稀有度。",
    '只输出 JSON，不要任何其它文字：{"slots":[{"row":0,"i":0,"name":"基本","rarity":"普通"}],"note":""}',
    "⚠️ **不要按「列」把两排对齐** —— 两排的左右起点并不相同（下排更窄、整体偏右）。",
    "以上面画出来的框为准，有几个框就读几格，**10 格都要出现在结果里**（看不清的也要给这一格）。",
    "稀有度用中文：普通/罕见/稀有/史诗/传奇/神话/究极/超级。",
    "**实在看不清的格子 name 和 rarity 都填 null，绝对不要猜、也不要把别格的答案挪过来。**",
  ].join("\n");
  const raw = await vlm.call(provider, b64, prompt);
  const obj = JSON.parse(vlm.extractJson(String(raw)));
  const slots = Array.isArray(obj.slots)
    ? obj.slots.map((s) => ({
        row: Number(s.row), i: Number(s.i),
        name: typeof s.name === "string" ? s.name : null,
        rarity: typeof s.rarity === "string" ? s.rarity : null,
      })).filter((s) => Number.isInteger(s.row) && Number.isInteger(s.i))
    : [];
  return { ok: slots.length > 0, slots, box, raw: String(raw).slice(0, 400) };
}

/** 把模型认出的"槽位底色 → 稀有度"配成学习对（供 mergeColors 落盘）。 */
export function colorPairs(deck, named) {
  const out = [];
  for (const s of named?.slots || []) {
    if (!s.rarity) continue;
    const slot = deck.slots.find((d) => d.row === s.row && d.i === s.i);
    if (slot?.bg) out.push({ hex: hexOf(slot.bg), rarity: s.rarity });
  }
  return out;
}

/**
 * 把模型认出的名字贴回槽位，得到一份可以直接展示/落盘的卡组清单。
 * 模型没认出的格子 name 记为 null —— **不要**用像素类别去"猜"名字。
 *
 * 稀有度反过来：**像素学到过就听像素的**。
 * 理由：底色→稀有度这条映射是像素侧、多帧、多数票攒出来的（hud-colors.json），
 * 它稳定、可复现；而模型每认一次的稀有度是单帧单次判断，会飘 —— 真机上同一套
 * 全普通的卡，模型偏偏把「玫瑰」那格说成「罕见」，底色却和旁边 9 格一模一样。
 * 所以：像素认得这个底色（rarity != "?"）就用像素的；底色没见过（新色号）才采信模型，
 * 顺便让这次认卡把它学下来 —— 下一帧起就归像素管了。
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
        console.log(`         [r${s.row}i${s.i}] ${String(s.rarity).padEnd(8)} bg=${hexOf(s.bg)} share=${s.share} wiped=${s.wiped} hash=${s.hash}`);
      }
    }
  }
}
