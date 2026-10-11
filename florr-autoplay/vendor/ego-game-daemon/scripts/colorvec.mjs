// colorvec.mjs —— **颜色的向量空间**：不再"点名"，只做 RGB 向量上的最近邻查询。
//
// ── 为什么改（2026-09-27，用户定调）──
//   "颜色方面不再考虑具体的名字，而是通过转为 RGB 的向量在向量空间中找相似。"
//
//   旧做法是**枚举 + 盒子**：8 个稀有度名，每个名字挂一串参考色，逐通道比 ±28 的方块。
//   它有三个治不好的毛病：
//     ① **判定依赖名字**：先有"这一档叫什么"，才谈得上"这个颜色属不属于这一档"。
//        名字一旦写错/漏写（8 档里只有 4 档有实测样本），那一档的颜色就永远认不出来；
//     ② **盒子不是度量**：L∞ 方块把"色相偏一点"和"明度偏一点"同等对待，
//        而且**一个颜色可以同时落进两个盒子** —— 旧代码靠"数组里谁排在前面"来定胜负；
//     ③ **认不出就退化成猜**：不在表里 → 查模型学来的 hex→名字 字典 → 再查不到才回色号。
//        那条字典就是污染源（历史实测把黄/蓝/紫全学成了"普通"）。
//
//   新做法只有两步：**把一个颜色当成 RGB 空间里的一个点，问它离谁最近、近多少。**
//   名字不再是判定的输入，只是**赢家锚点上挂的一个标签**（用户选的"只当标签"）。
//
// ── 🔴 三条实测标定（别凭感觉改数；每条都附了量法）──
//
//   ① **用原始 RGB，不要做亮度归一化。** 直觉上"除以 max 就能免疫冷却暗罩"，实测相反：
//      取历史全部 ≥3 次观测的底色做留一最近邻，同档命中率
//        原始 RGB **85.7%**（36/42） / 除以最大值 83.3% / 除以总和 85.7%
//      更关键的是**分离度**：稀有蓝 #4050c0 与 史诗紫 #6020b0
//        原始距离 **59.9**  → 除以最大值 31.6 → 除以总和 18.3
//      而同档内部 #6020b0↔#7020c0 是 22.6 → 4.1。归一化把"异档距离"压得比"同档距离"还快，
//      净效果是**变差**。原因：档与档之间是**色相**不同，同档变体才是**明度**不同；
//      除以亮度会把色相差异一起削掉。
//
//   ② **用最近邻（锚点查询），不要做单连接聚类。** 这是本模块存在的直接理由：
//      在 RGB 上跑单连接，阈值 30 时 67 个颜色被并成 12 簇，而**稀有蓝和史诗紫被并进了同一个簇**
//      —— 因为中间有一串连续变体（#5050c0 → #4040d0 → #6030c0 …）把它们**链**起来。
//      单连接的 chaining 效应在这里是致命的：它把"两档之间的过渡带"当成"它们是一档"。
//      最近邻查询不会被 chaining 影响：每个点只跟**锚点**比，不跟相邻的点比。
//
//   ③ **判据用"边距"，不要用"绝对距离"。** 实测（锚点 = 每档样本最多的 3 个颜色）：
//        到同档最近锚点：中位 22.6、p90 73.3、**最大 113.1**
//        到异档最近锚点：中位 59.9、p10 35.8、**最小 16.0**
//      两个分布**重叠** —— 不存在一个"绝对距离"能把它们分开（真底色的暗变体 #402070
//      离史诗锚点 71.6，比某些异档距离还远）。
//      但**边距**（异档最近 − 同档最近）分得开：#402070 的边距是 +21.7。
//      → 所以判定是"离这一档比离别的档近多少"，不是"离锚点够不够近"。
//      ⚠️ 绝对距离仍然保留一道（MAX_DIST），但它的职责不是分档，而是**挡住压根不属于
//         配色体系的颜色**（草地 #409050 离最近锚点 129、图标暗色 #503020 离 146）。
//
// ── 认不出时怎么办：**给稳定 id，绝不猜名字** ──
//   旧代码在认不出时会退回 learned 字典（污染）或色号字符串。新做法是返回一个
//   **量化后的向量 id**（`QA-12-04-16` 这样），同一个"差不多"的颜色每次得到同一个 id。
//   代价是"这一格没有稀有度名"，收益是**永远不会把错的档写进账本** ——
//   这与项目一贯的方向一致：判错比读不出更坏（卡名、等级、区域名都是这么定的）。

/**
 * 未知阈值：离最近锚点超过这个距离，就认为它压根不是配色体系里的颜色。
 *
 * 🔴 **32 是量出来的，不是调出来的**（45 个真实底色 + 3 个已知杂色逐条对比）：
 *     · 真底色到最近锚点的距离：**最大 28**（#8030b0 / #8030d0 这两个史诗暗变体）；
 *     · 已知杂色：草地 #409050 = 63、图标暗色 #503020 = 83、
 *       而**金黄图标色 #f0d040 = 35.8** —— 它就是卡在 28 和 63 之间的那个刺头。
 *   → 取 32 才能复现旧判据（±28 盒子）在这批数据上的**全部**结论：
 *     旧认得 40 个 / 旧不认得 5 个，新判据**逐条一致**，没有一条反转。
 *
 * ⚠️ 这个数贴着真底色的上界（28）只有 4 的余量，看着危险 —— 但**失败方向是安全的**：
 *    将来出现一个更偏的合法变体（距锚点 33+）→ 它会被判成"未知色"，
 *    代价是这一格没有稀有度名，**不是记错档**（这正是本项目一贯选的方向）。
 *    而且真正的解药不是放宽这个数，而是让 `anchorsFromCards` 把见过的真底色**变成锚点自己**
 *    —— 成了锚点距离就是 0，根本用不到这个阈值。
 *    🔴 反过来**放宽**这个数会立刻咬人：放宽到 48，金黄图标色 #f0d040（35.8）
 *       就会被判成"罕见"，而它是**图标色不是底色** —— 旧判据挡得住，放宽就挡不住了。
 */
export const MAX_DIST = 32;
/** 边距下限：最近锚点必须比"最近的异标签锚点"近这么多，否则算歧义。 */
export const MIN_MARGIN = 8;
/** 未知色的量化步长（同一格子内的颜色得到同一个 id）。 */
export const QUANT_STEP = 8;

/** 颜色 → RGB 向量（就是它本身；放在这里是让"这是个向量"这件事有唯一入口）。 */
export const vecOf = (c) => (c ? [+c[0] || 0, +c[1] || 0, +c[2] || 0] : null);

/** 色号 `#6020b0` → RGB 向量（事件里存的是色号，进向量空间前先转成向量）。 */
export const vecOfHex = (h) =>
  (typeof h === "string" && /^#[0-9a-f]{6}$/i.test(h))
    ? [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16))
    : null;

/** 两个向量的欧氏距离。🔴 不要换成别的度量，理由见文件头 ①。 */
export const dist = (a, b) =>
  Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** 相似度（0..1，距离 0 → 1；只用于展示/排序，判定一律用 dist 与 margin）。 */
export const sim = (a, b) => 1 / (1 + dist(a, b) / 64);

/**
 * 把颜色量化成一个**稳定的 id**（认不出名字时当身份用）。
 * 步长 8：视觉上几乎没差别的两个颜色会落进同一格，于是"同一种颜色"每次得到同一个 id。
 */
export function quantId(v, step = QUANT_STEP) {
  if (!v) return null;
  const q = v.map((x) => Math.round(x / step));
  return `QA-${q.map((n) => String(n).padStart(2, "0")).join("-")}`;
}

/**
 * ★ 这个颜色是什么 —— **最近邻查询**（不是聚类，理由见文件头 ②）。
 *
 * @param {number[]} v RGB 向量
 * @param {{vec:number[], label:string, rank?:number, src?:string}[]} anchors 锚点
 * @returns {{label:string|null, id:string, dist:number, margin:number, anchor?:object, why:string|null}}
 *   `label === null` 时看 `why`：`far`（离所有锚点都太远）/ `ambiguous`（两个档一样近）/
 *   `no_anchor`（还没锚点）。**无论哪种，`id` 都是一个可用的稳定身份。**
 */
export function identify(v, anchors, { maxDist = MAX_DIST, minMargin = MIN_MARGIN } = {}) {
  const id = quantId(v);
  if (!v) return { label: null, id: null, dist: Infinity, margin: 0, why: "no_color" };
  if (!anchors || !anchors.length) return { label: null, id, dist: Infinity, margin: 0, why: "no_anchor" };

  let best = null, bd = Infinity;
  for (const a of anchors) {
    const d = dist(v, a.vec);
    if (d < bd) { bd = d; best = a; }
  }
  // 最近的**异标签**锚点有多远 —— 边距的那一半
  let dOther = Infinity;
  for (const a of anchors) {
    if (a.label === best.label) continue;
    const d = dist(v, a.vec);
    if (d < dOther) dOther = d;
  }
  // 只有一个标签的锚点集：没有"异标签"可比 → 边距视为无穷（不可能有歧义）
  const margin = dOther === Infinity ? Infinity : dOther - bd;

  if (bd > maxDist) return { label: null, id, dist: bd, margin, anchor: best, why: "far" };
  if (margin < minMargin) return { label: null, id, dist: bd, margin, anchor: best, why: "ambiguous" };
  return { label: best.label, id, dist: bd, margin, anchor: best, why: null };
}

/** `identify` 认不认得（用于杂色过滤：认不出 = 不是稀有度底色）。 */
export function isKnownColor(v, anchors, opts) {
  return identify(v, anchors, opts).label !== null;
}

/**
 * ★ 一条**候选锚点**能不能进锚点集（准入闸）。
 *
 * 这条闸是"模型通过看具体卡牌来构建颜色↔稀有度关系"那条路的守门员：
 * 模型（或任何来源）说"这个颜色是 X 档"，不能照单全收 —— 必须先问向量空间同不同意。
 *
 * 规则（只有一条，但方向很关键）：
 *   · 用**当前锚点集**给这个颜色定一次身份；
 *   · 定出来的标签与它声称的标签**一致** → 收（它只是给已有的族又添了一个变体）；
 *   · 定不出来（far / ambiguous）→ **也收**，但标成"新锚点"：这是我们第一次见到这个颜色，
 *     向量空间没有反对它的理由（这正是"越跑越全"的入口）；
 *   · 定出来的是**别的**标签且边距够大 → **拒**（这就是污染的形状：旧 learned 表把
 *     #6020b0 说成"普通"，而它离史诗锚点 0、离普通锚点 91.9 —— 边距 −91.9，一票否决）。
 *
 * ⚠️ 为什么"定不出来也收"：否则锚点集永远只能容纳第一批种子，遇到新 UI 的新配色就瞎了。
 *    而"定出来是别的标签就拒"把住了唯一要紧的那条：**不许把同一片颜色空间标成两档**。
 */
export function admitAnchor(anchors, cand, { minMargin = MIN_MARGIN } = {}) {
  if (!cand || !cand.vec || !cand.label) return { ok: false, why: "bad_candidate" };
  const v = vecOf(cand.vec);
  const got = identify(v, anchors, { minMargin });
  if (got.label === null) {
    // far = 一片全新的颜色；ambiguous = 正好卡在两个族中间（这种**不收**，收了就会把两族焊死）
    return got.why === "far"
      ? { ok: true, why: "new_color", dist: got.dist }
      : { ok: false, why: "ambiguous", dist: got.dist, margin: got.margin };
  }
  if (got.label !== cand.label) {
    return { ok: false, why: "conflicts", got: got.label, want: cand.label, margin: got.margin, dist: got.dist };
  }
  return { ok: true, why: "consistent", dist: got.dist, margin: got.margin };
}

/**
 * 把候选锚点并进锚点集（内部先过 `admitAnchor`）。
 * @returns {{anchors:object[], added:boolean, why:string, n:number}}
 */
export function mergeAnchor(anchors, cand, opts) {
  const a = admitAnchor(anchors, cand, opts);
  if (!a.ok) return { anchors, added: false, why: a.why, n: anchors.length, detail: a };
  return { anchors: [...anchors, { ...cand, vec: vecOf(cand.vec) }], added: true, why: a.why, n: anchors.length + 1, detail: a };
}

/**
 * 从**卡牌观测**里长出一堆锚点。
 *
 * 这是"让模型通过查看具体的卡牌细节，构建卡牌数据于颜色的向量空间相似性"的落点：
 * 一条观测 =（这一格的底色向量 + 图标指纹 + 卡名 + 稀有度）。卡名/稀有度由**看那张卡**
 * 得来（识别器读字 / 模型看卡图），颜色由**像素**量出来 —— 两边在同一格里对齐，
 * 于是"什么颜色对应什么稀有度"是**从卡牌数据里长出来的**，不是人写的枚举。
 *
 * 同一条（颜色, 标签）只留一条锚点（计数累加），所以锚点集随观测自然变全。
 */
export function anchorsFromCards(cards, {
  anchors = [], minMargin = MIN_MARGIN, requireCard = true, minSeen = 2, onReject = null,
} = {}) {
  let out = anchors.slice();
  let added = 0;
  const rejected = [];
  // 🔴 **先数票，再见锚点**（`minSeen`，默认 2）：一条"颜色+卡名+稀有度"只在这一帧出现过
  //    就建锚点，等于把**一次误读**固化成永久锚点 —— 这正是旧 learned 表塌掉的形状
  //    （同一个 #409050 被学成三档，每一档当时都只"见过一次"）。
  //    跟项目里其它两条判据是同一个道理：区域名要 2 票、等级要 3 档里 ≥2 票。
  const seen = new Map();
  for (const c of cards || []) {
    if (!c || !c.bg || !c.rarity) continue;
    if (typeof c.rarity !== "string" || !c.rarity || c.rarity === "?" || c.rarity.startsWith("#")) continue;
    const k = `${quantId(c.bg)}|${c.rarity}|${c.name || ""}`;
    seen.set(k, (seen.get(k) || 0) + 1);
  }
  for (const c of cards || []) {
    if (!c || !c.bg || !c.rarity) continue;
    // 稀有度必须是个"名字"：色号 / "?" / 空 都不是标签，别拿它们建锚点
    if (typeof c.rarity !== "string" || !c.rarity || c.rarity === "?" || c.rarity.startsWith("#")) continue;
    // 🔴 **必须认出是哪张卡**才能拿它建锚点（`requireCard`，默认开）。
    //    这就是"让模型通过查看**具体的卡牌细节**来构建"的那一半：只有当这一格的卡
    //    **身份**已经确立（卡名稳定、攒够票），它的颜色才配当锚点。
    //    不放这道闸的后果很具体：`slotBg` 偶尔会把**图标色**当成底色（金黄 #f0d040 就是），
    //    而它离"罕见"只有 35.8 —— 一旦拿它建出锚点，杂色过滤就**永久**被自己凿穿。
    //    卡名是"这一格真的是一张卡"的证据，颜色只是它的属性。
    if (requireCard && !(c.name && c.stable !== false)) { rejected.push({ bg: c.bg, why: "no_card_identity" }); continue; }
    const k = `${quantId(c.bg)}|${c.rarity}|${c.name || ""}`;
    if ((seen.get(k) || 0) < minSeen) { rejected.push({ bg: c.bg, why: "seen_once", seen: seen.get(k) || 0 }); continue; }
    const key = `${quantId(c.bg)}|${c.rarity}`;
    if (out.some((a) => a.key === key)) continue;
    // 序数（换装排序用）：自己没带就从**同标签的已有锚点**继承。
    //   一个新标签（从没见过的第 9 档）没有序数 → `rankOf` 给 -1 → **不参与"换更高的"决策**。
    //   这是故意的：颜色认出来了可以用，但**不知道它比谁高**时就别拿它做升级判断。
    const inherited = c.rank ?? out.find((a) => a.label === c.rarity)?.rank;
    const cand = {
      key, vec: vecOf(c.bg), label: c.rarity,
      rank: inherited, src: c.src || "card", seen: Number(c.count) || 1,
      icon: c.icon || null, name: c.name || null,
    };
    const r = mergeAnchor(out, cand, { minMargin });
    out = r.anchors;
    if (r.added) added++;
    else { rejected.push({ ...cand, why: r.why, detail: r.detail }); if (onReject) onReject(cand, r); }
  }
  return { anchors: out, added, rejected };
}

/** 这个标签在锚点集里的**序数**（换装要"更高稀有度"，排序用；认不出返回 -1）。 */
export function rankOf(label, anchors) {
  if (!label) return -1;
  let best = -1;
  for (const a of anchors) if (a.label === label && typeof a.rank === "number") best = Math.max(best, a.rank);
  return best;
}
