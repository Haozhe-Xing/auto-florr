// layout.mjs —— 「区域分类」：**模型先把画面切成几个大块，后续识别只在块内做**。
//
// 为什么要这一层（2026-09-26 用户点题）：
//   现在的像素识别几乎都带一段**写死的搜索带** —— 探卡组是 `y 0.76~0.995, x 0.30~0.78W`，
//   读经验条是左上那块 `0~0.26W × 0.09~0.26H`。这些数字是在某一天的某一版 UI 上量出来的，
//   **UI 一挪就全部失手**，而且是**静默**失手：`probeDeck` 探不到就回落兜底常数、
//   `readXp` 探不到就报 `no_bar` —— 两边都不会崩，只会一直读错位置。
//   所以让模型先把"哪一大块是什么"认出来，像素识别的搜索范围从**常量**换成**模型给的块**。
//
// 与 ego-ui-locate 的分工（**这张表是这一层的设计约束，别搞混**）：
//   · locate.mjs 找的是**元素**（一个按钮、一格槽位），框要精确到像素；
//     它实测的结论是「模型报的绝对框可以偏 500px」，所以用二分把范围压小再交给像素。
//   · 这一层找的是**区域**（一整条卡组栏、一整块 HUD），框**本来就该是粗的** ——
//     它只是"搜索范围"，精确边界由像素在范围内自己找。所以这里**不需要二分**：
//     模型报的粗框直接可用，前提是框**包住了**真区域（宁大勿小，见 DEFAULT_PAD）。
//
// 三道闸（少一道就会引入"看起来在工作、其实读错位置"的新坑）：
//   ① **几何**：框必须在画面内、面积/长宽比合理、外扩后仍不越界（越界要平移回来，不许裁 ——
//      裁会把区域压成一条缝，而"缝里找到了东西"几乎总是假成功，见 locate.mjs 第 6 条）；
//   ② **多帧投票**：同一个区域要连续 `need` 帧报出"同一个块"的框才算稳。判"同一个块"是
//      `boxAgree`：**IoU 够近，或一个基本盖住另一个**（`boxContain`）—— 只卡 IoU 会把
//      "只框了一排 / 框了两排"这种**都对**的答案判成不一致，票永远攒不够（线上实测踩过，
//      见 boxContain 的注释）。合并用**外接框**，不用均值（均值会切掉区域，见 mergeBoxes）；
//   ③ **闭环**：真正说了算的是**消费者在框里到底识别出东西没有** —— 探卡组探到几排、
//      读经验条读没读到。连续失败 `maxFails` 次就把这一块判 `stale`，重新走一轮投票。
//
// 采信顺序（这一条决定了"模型挂了会不会把线上搞坏"）：
//   `boxOf(name)` = 投票通过的模型框 → 注册表里的 fallback → null（= 调用方保持旧默认）
//   注册表 fallback 填的就是**今天那段写死的搜索带**，所以**模型一次都没答对时，
//   行为与今天完全相同** —— 这是这一层能安全上线的关键性质，test-layout 里钉死了它。
//
// 用法（消费方只有三步）：
//   const t = new LayoutTracker({ path, fs, viewport: [W, H] });
//   await t.load();  t.register(specs);                 // specs 来自 games.json::ui.regions
//   const roi = t.boxOf("deck");                        // → readDeck(img, { roi })
//   t.reportOutcome("deck", deck.rows.some(r => r.found > 0));   // 闭环
//   t.needsRefresh() && (await proposeLayout(...) → t.observe(name, box))

/** 默认外扩比例：模型给的框**宁大勿小**（它只是搜索范围，大一点只是慢一点）。 */
export const DEFAULT_PAD = 0.015;
/** 区域框的最小 / 最大面积（占画面比例）：挡住"整屏一个框"和"一个小点"。 */
export const MIN_AREA = 0.004;
export const MAX_AREA = 0.75;
/** 判"两帧报的是同一块区域"时，"小的那个被大的那个盖住多少"的阈值。见 boxContain。 */
export const DEFAULT_CONTAIN = 0.8;

/** 把 0..1 之外的值当像素坐标换回比例。模型偶尔会混着报。 */
function toNorm(v, span) {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  if (n > 1.5) return n / span;          // 明显是像素
  return n;
}

/**
 * 把模型给的一个框**归一化并纠正**，不判合法（合法性在 sanitizeBox 里）。
 * 接受 `[x0,y0,x1,y1]` / `[x,y,w,h]`（宽高为负/顺序颠倒都会纠正）/ `{x0,y0,x1,y1}` /
 * `{left,top,right,bottom}`。
 * @returns [x0,y0,x1,y1] | null
 */
export function toNormBox(raw, img) {
  const W = img?.width || 1, H = img?.height || 1;
  let a = null;
  if (Array.isArray(raw) && raw.length >= 4) a = [raw[0], raw[1], raw[2], raw[3]];
  else if (raw && typeof raw === "object") {
    if (raw.x0 != null) a = [raw.x0, raw.y0, raw.x1, raw.y1];
    else if (raw.left != null) a = [raw.left, raw.top, raw.right, raw.bottom];
    else if (raw.x != null && raw.w != null) a = [raw.x, raw.y, raw.x + raw.w, raw.y + raw.h];
    else if (raw.box) return toNormBox(raw.box, img);
  }
  if (!a) return null;
  let [x0, y0, x1, y1] = a.map((v, k) => toNorm(v, k % 2 === 0 ? W : H));
  if ([x0, y0, x1, y1].some((v) => v == null)) return null;
  if (x1 < x0) [x0, x1] = [x1, x0];
  if (y1 < y0) [y0, y1] = [y1, y0];
  return [x0, y0, x1, y1];
}

/** 两个框的交并比。 */
export function boxIoU(a, b) {
  if (!a || !b) return 0;
  const ix = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const iy = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const inter = ix * iy;
  const ua = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter;
  return ua > 0 ? inter / ua : 0;
}

/** 面积（比例²）。 */
export const boxArea = (b) => (b ? Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]) : 0);

/**
 * 一个框盖住另一个框的比例（交 / 小者面积）。1 = 小的完全落在大的里。
 *
 * 🔴 **判"同一块区域"不能只看 IoU**（2026-09-26 线上实测逼出来的）：
 *   这一层的框是**搜索范围**，本来就粗（见文件头）。卡组栏有上下两排，模型这次只框住下面那排、
 *   下次框住两排 —— 这两个答案**都是对的**，但 IoU 只有 0.37，于是**永远攒不够票**。
 *   线上原样：`deck` 连着答对两次仍 `votes:0` → `ui-layout.json` 里 `regions:{}`、`attempts:4`
 *   → 整层一直走注册表兜底，**等于没生效**（而日志上看只是"模型不太行"，非常容易误判）。
 *   所以判据改成"**谁盖住谁**"：小框基本上落在大框里，就算同一个区域。
 */
export function boxContain(a, b) {
  if (!a || !b) return 0;
  const ix = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const iy = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const m = Math.min(boxArea(a), boxArea(b));
  return m > 0 ? (ix * iy) / m : 0;
}

/** 两个框算不算同一块区域：IoU 够近，或者一个基本盖住另一个。 */
export function boxAgree(a, b, { iou = 0.75, contain = DEFAULT_CONTAIN } = {}) {
  // ⚠️ 这两个阈值传 0 是**关掉**那条判据（不是"门槛 0"）：门槛 0 对任意两个框都成立
  //    （IoU 和 contain 都恒 ≥ 0），那等于把投票闸整个拆掉 —— 而且是静默拆掉。
  if (iou > 0 && boxIoU(a, b) >= iou) return true;
  if (contain > 0 && boxContain(a, b) >= contain) return true;
  return false;
}

/** 若干框的最小外接框（区域投票的合并方式）。空表 → null。 */
export const unionBox = (bs) =>
  (bs && bs.length)
    ? [
        Math.min(...bs.map((b) => b[0])), Math.min(...bs.map((b) => b[1])),
        Math.max(...bs.map((b) => b[2])), Math.max(...bs.map((b) => b[3])),
      ]
    : null;

/** 平均若干框（用于把投票通过的几个框合成一个）。 */
export const meanBox = (bs) =>
  bs.length ? [0, 1, 2, 3].map((k) => bs.reduce((s, b) => s + b[k], 0) / bs.length) : null;

/**
 * 越界时**整体平移**回画面内（保它给的大小），不裁。
 * 参考 locate.mjs 第 6 条的实测事故：裁会把区域压成一条缝，"缝里找到东西"= 假成功。
 */
export function shiftInside(b, img) {
  const W = img?.width, H = img?.height;
  if (!W || !H) return b;
  let [x0, y0, x1, y1] = b;
  const w = Math.min(x1 - x0, 1), h = Math.min(y1 - y0, 1);
  x0 = Math.min(Math.max(0, x0), Math.max(0, 1 - w)); x1 = x0 + w;
  y0 = Math.min(Math.max(0, y0), Math.max(0, 1 - h)); y1 = y0 + h;
  return [x0, y0, x1, y1];
}

/**
 * 校验并整理一个区域框。失败**必须给得出原因**（`why`），因为"这个框被拒了"和
 * "模型压根没答"是两种完全不同的故障，日志里分不开就没法排查。
 *
 * @param raw 模型原始输出里这个区域的值
 * @param spec { fallback?, pad?, clamp?, minArea?, maxArea?, minAspect?, maxAspect? }
 * @returns { box, why, rejected }
 */
export function sanitizeBox(raw, spec = {}, img) {
  const pad = spec.pad ?? DEFAULT_PAD;
  const minArea = spec.minArea ?? MIN_AREA;
  const maxArea = spec.maxArea ?? MAX_AREA;
  if (raw == null) return { box: null, why: "missing", rejected: true };
  let b = toNormBox(raw, img);
  if (!b) return { box: null, why: "unparsable", rejected: true };

  // 面积按**外扩前**判：外扩是我们自己加的余量，不该把一个小得离谱的框救活
  const area = boxArea(b);
  if (area < minArea) return { box: null, why: `too_small(${area.toFixed(4)})`, rejected: true };
  if (area > maxArea) return { box: null, why: `too_big(${area.toFixed(3)})`, rejected: true };

  const w = b[2] - b[0], h = b[3] - b[1];
  const aspect = h > 0 ? w / h : Infinity;
  if (spec.minAspect != null && aspect < spec.minAspect)
    return { box: null, why: `aspect_lo(${aspect.toFixed(2)})`, rejected: true };
  if (spec.maxAspect != null && aspect > spec.maxAspect)
    return { box: null, why: `aspect_hi(${aspect.toFixed(2)})`, rejected: true };

  b = [b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad];
  b = shiftInside(b, img);

  // 物理范围：给"这一块只可能出现在画面的哪一带"兜底。交完只剩一小片就直接拒 ——
  // 交出来的碎片等于把一个偏得离谱的框伪装成合法框，比拒绝更坏。
  if (spec.clamp) {
    const c = spec.clamp;
    const ib = [Math.max(b[0], c[0]), Math.max(b[1], c[1]), Math.min(b[2], c[2]), Math.min(b[3], c[3])];
    if (boxArea(ib) < 0.25 * boxArea(b)) return { box: null, why: "outside_clamp", rejected: true };
    b = ib;
  }
  return { box: b, why: "ok", rejected: false };
}

/** 从注册表定义里取区域规格。没有 `ui.regions` 的老游戏 → 空表（= 行为与今天一致）。 */
export function regionSpecsFromDef(def) {
  const r = def?.ui?.regions;
  if (!r || typeof r !== "object") return [];
  return Object.entries(r)
    .filter(([, v]) => v && typeof v === "object")
    .map(([name, v]) => ({ name, ...v }));
}

/**
 * 把某个区域的框**写进 def 的副本**，交给"把 def 当唯一数据源"的子系统
 * （`def.talents.node.box` / `def.loadout.petalStatsBox` 都是这么读的）。
 *
 * 为什么做成"改副本"而不是给每个子系统加参数：退化等价由**构造**保证 ——
 * 没有模型票时传进来的 `box` 就是注册表里那条 fallback，也就是调用方今天在用的那串常量，
 * 写回去等于什么都没写；而一旦有票，写进去的就是模型那一块。
 *
 * ⚠️ 返回新对象，**绝不就地改 def**：def 还要给同一帧里的其它步骤用，
 *    就地改会让"这一帧用的是模型框还是兜底框"变成跨调用的隐藏状态。
 *
 * @param pick (normalizedBox) → 要合并进 def 的一层补丁；返回 null = 这次不改（原样返回 def）
 */
export function defWithRegionBox(def, pick, box) {
  if (!def || !pick || !box) return def;
  const patch = pick([...box]);
  return patch ? { ...def, ...patch } : def;
}

/** 不写 `group` 的区域默认属于这一组（= 老行为：所有区域一起问）。 */
export const DEFAULT_GROUP = "ingame";

/**
 * 区域属于哪一组。**分组不是为了省 token，是为了分开"什么时候可能答对"**。
 *
 * 背景（2026-09-26，为"把写死的面板搜索框纳入区域层"做准备时读代码发现的坑）：
 *   `ensureUiLayout` 的闸门是 `needsRefresh()` + `state.attempts < regionMaxAttempts`（默认 **2**），
 *   两个都是**全局量**。而面板类区域（天赋节点 / 背包面板 / 花瓣详情）**只在面板开着的那一帧
 *   才可能被模型答对** —— 游戏里绝大部分时间它们不在屏幕上。于是：
 *     · `needsRefresh()` 永远为真（那个区域永远没有票）→ 每 `regionRetryMs` 就问一次；
 *     · 两次之后 `attempts` 撞到上限 → **从此再也不问**，连局内那两组也跟着停。
 *   表现正是这一层最怕的那种："看着接上了、实际从没生效过"，而且日志里只有 `attempts: 2`。
 *   所以面板区域必须**有自己的组、自己的闸门、在被打开的时机问**（见 daemon 的
 *   `ensurePanelRegion`），不能混进局内那一次提问里。
 *
 * 分组对**既有调用方零影响**：`needsRefresh()` 不传组时仍然遍历全部区域（逐字等于旧实现），
 * 而现在注册的区域全都不带 `group`，也就是全在 `ingame` 这一组里。
 */
export const groupOf = (spec) => spec?.group || DEFAULT_GROUP;

// ---------------------------------------------------------------- 提示词

/**
 * 一次问出全部区域。
 *
 * ⚠️ 写法上刻意不做的三件事（都是 locate.mjs 实测踩过的）：
 *   · **不许它报精确坐标** —— 明说"这是搜索范围，宁大勿小"。模型一旦以为要精确，就会
 *     为了"看起来准"把框缩到某个它以为的中心，反而漏掉半个区域。
 *   · **不用编号问法**（"第几个"）—— 编号映射连错 3 次。
 *   · **不解释为什么**：让它只回 JSON。
 */
export function buildLayoutPrompt(specs, { context = "" } = {}) {
  const lines = specs.map((s, i) =>
    `${i + 1}. ${s.name} —— ${s.desc || "（无描述）"}`).join("\n");
  return [
    "这是一张游戏截图。请把画面里**固定不动的 UI 区域**分块，每块给一个**粗框**。",
    "",
    "要找的区域：",
    lines,
    "",
    "规则：",
    "· 坐标一律 0..1 的相对值，[左, 上, 右, 下]，左上角是 [0,0,0,0]、右下角是 [1,1,1,1]。",
    // 🔴 实测模型会混着报像素（真帧探针里答过 `[669,709,1147,806]`）。代码虽然能按 >1.5 猜回来，
    //    但"猜"总有不中的时候，不如在提示词里说死。
    "· 数字写 **0~1 的小数**（像 0.35），**不要报像素**（像 670）。",
    "· 这是**搜索范围**，不是元素本身 —— **宁可画大一点**，但别大到把整个屏幕都框进去。",
    "· 框要**包住整个区域**（比如一排槽位要把一整排都框进去，不是框其中一格）。",
    "· 画面里**没有**这个区域（例如面板没打开、不在对局中）就填 null。",
    "· 拿不准也填 null —— 填错比留空代价大得多。",
    // 🔴 name 必须**逐字**照抄（2026-09-26 线上实测）：3b 小模型会把上面那句话本身当成区域名
    //    回回来（`unknown: ["固定不动的 UI 区域"]`），也会只答其中一个区域。名字一旦对不上，
    //    答案就只能整条丢掉 —— 所以宁可把话说死。
    '· "name" 必须**逐字照抄**上面列出的名字（区分大小写），不要改写、不要翻译、不要自己编，'
      + "也不要把本说明里的任何文字当成区域名。",
    "· 每个区域都要出现在 JSON 里：认得出就给框，认不出就把它的 box 填 null（别省略这一项）。",
    // 🔴 紧凑输出（真帧探针实测）：3b 会带 ```json 围栏 + 缩进，写满 512 token 被**截断**，
    //    整份 JSON 就废了（原话停在 `{...,"box":[0,415,1043,535]}`）。一行紧凑 JSON 能省掉
    //    大半 token，是"别被截断"最便宜的解法。
    "· **紧凑输出**：整个回复就是**一行** JSON —— 不要换行、不要缩进、不要 ``` 围栏、不要任何解释。",
    context ? "\n补充：" + context : "",
    "",
    '只输出 JSON：{"regions":[{"name":"<区域名>","box":[x0,y0,x1,y1]}, …]}',
  ].filter(Boolean).join("\n");
}

/**
 * 抢救式解析：从**被截断**的回复里把"已经写完整的那几项"抠出来。
 *
 * 实测原话（真帧探针 2026-09-26）：`{"regions":[{"name":"deck","box":[0,415,1043,535]}`
 * —— 整份 JSON 是坏的，但 deck 那一项**已经完整写出来了**。3b 习惯带 ```json 围栏 + 缩进，
 * 512 token 很容易写满；整个丢掉等于白问一轮。
 */
export function salvagePairs(text) {
  const out = [];
  const re = /"name"\s*:\s*"([^"]*)"\s*,\s*"box"\s*:\s*(\[[^\]]*\])/g;
  let m;
  while ((m = re.exec(String(text || "")))) {
    try { out.push({ name: m[1], box: JSON.parse(m[2]) }); } catch { /* 数组本身也残缺 → 跳过 */ }
  }
  return out;
}

/**
 * 把模型的回复整理成 `[{name, box}]`。**要容忍四种形状**（都是真帧探针实测见过的）：
 *   ① `{"regions":[{"name":…,"box":[…]}]}` ← 提示词要求的那种
 *   ② `{"regions":{"deck":[…]}}`           ← 按名字给框
 *   ③ 裸数组 `[{"name":"deck","box":[…"]}]` ← 最常见的跑偏
 *   ④ 只答一个区域时直接给 `{"name":"deck","box":[…]}`
 * ③④ 曾经被整条丢掉：实测有一次模型**答对了**（像素坐标 `[669,709,1147,806]` → 归一后
 * `[0.350,0.842,0.600,0.957]`，正落在卡组栏上），却因为外面套的是 `[]` 而不是 `{"regions":[]}`
 * 被记成 `missing`。**形状不对 ≠ 答案不对**，能救就救。
 * 全都不成立时才走 `salvagePairs`（截断的回复）。
 */
export function layoutItems(text) {
  const s = typeof text === "string" ? text : "";
  let obj = null;
  if (text && typeof text === "object") obj = text;
  else if (s) {
    const m = s.match(/\{[\s\S]*\}/) || s.match(/\[[\s\S]*\]/);
    if (m) { try { obj = JSON.parse(m[0]); } catch { obj = null; } }
  }
  const clean = (a) => (Array.isArray(a) ? a : []).filter((x) => x && typeof x === "object");
  let list = clean(Array.isArray(obj) ? obj : null);
  if (!list.length && obj && (obj.name || obj.box)) list = [obj];
  if (!list.length && obj?.regions) {
    list = clean(Array.isArray(obj.regions) ? obj.regions
      : Object.entries(obj.regions).map(([name, box]) => ({ name, box })));
  }
  if (!list.length) list = salvagePairs(s);
  return list;
}

/**
 * 解析模型的区域表。
 * @returns { regions:{name:box}, rejected:[{name,why}], unknown:[name], ok:boolean }
 */
export function parseLayout(text, specs, img, opts = {}) {
  const out = { regions: {}, rejected: [], unknown: [], ok: false };
  const list = layoutItems(text);

  if (!list.length) {
    // ⚠️ 整段没解析出 JSON 也要**如实把每个区域列进 rejected**：否则日志里 `rejected: []`
    //    与"模型答了但全被拒"长得一模一样，而这两件事的处置完全不同（前面那种要查提示词/
    //    模型，后面那种要查几何判据）。不变式：**每个区域要么在 regions 里，要么在 rejected 里**。
    out.rejected = specs.map((s) => ({ name: s.name, why: "unparsable" }));
    return out;
  }

  const byName = new Map(specs.map((s) => [s.name, s]));
  // 名字大小写/空格抖动容忍：模型经常把 "hudXp" 写成 "hud_xp" / "HUD XP"
  const canon = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

  for (const item of list) {
    const name = item?.name;
    const spec = byName.get(name) || byName.get(specs.find((s) => canon(s.name) === canon(name))?.name);
    if (!spec) { out.unknown.push(String(name)); continue; }
    const r = sanitizeBox(item.box ?? item.region ?? item.roi, spec, img);
    if (r.box) out.regions[spec.name] = r.box;
    else out.rejected.push({ name: spec.name, why: r.why });
  }
  for (const s of specs) {
    if (!out.regions[s.name] && !out.rejected.some((x) => x.name === s.name))
      out.rejected.push({ name: s.name, why: "missing" });
  }
  out.ok = Object.keys(out.regions).length > 0;
  if (opts.minAccepted && Object.keys(out.regions).length < opts.minAccepted) out.ok = false;
  return out;
}

/** 一次模型调用做完区域分类。`vlm` = ego-vlm-decide 的模块（需要 call + extractJson）。 */
export async function proposeLayout(vlm, provider, b64, specs, img, opts = {}) {
  const prompt = buildLayoutPrompt(specs, opts);
  const text = await vlm.call(provider, b64, prompt, opts.callOpts || {});
  let json = text;
  if (typeof text === "string") {
    try { json = vlm.extractJson ? vlm.extractJson(text) : JSON.parse(text); } catch { json = null; }
  }
  // ⚠️ `json ?? text`：extractJson 抛错时（回复被 max_tokens 截断，括号不闭合）json 是 null，
  //    这时把**原话**交给 parseLayout —— 它能从残缺文本里抢救出已经写完整的那几项（见 salvagePairs）。
  const parsed = parseLayout(json ?? text, specs, img, opts);
  return { ...parsed, prompt, text };
}

// ---------------------------------------------------------------- 投票与缓存

/**
 * 区域布局的记忆体。落盘在 `ui-layout.json`。
 *
 * 状态机（每个区域各自独立）：
 *   pending（攒票）──need 次一致──▶ stable（采信，`source:"model"`）
 *        ▲                                  │ 消费者连续失败 maxFails 次
 *        └──────────── stale（重新攒票）◀────┘
 * 视口变化 → 整份作废（像素坐标系变了，旧框没意义）。
 */
export class LayoutTracker {
  constructor({ path = null, fs = null, viewport = null, need = 2, iou = 0.75,
                contain = DEFAULT_CONTAIN, maxFails = 6, ttlMs = 6 * 3600 * 1000 } = {}) {
    this.path = path; this.fs = fs;
    this.viewport = viewport;
    this.need = need; this.iou = iou; this.contain = contain;
    this.maxFails = maxFails; this.ttlMs = ttlMs;
    this.specs = new Map();     // name → spec（含 fallback）
    this.state = { v: 1, viewport, regions: {}, attempts: 0, lastAt: 0 };
    this.pending = new Map();   // name → [box…]
    this.dirty = false;
  }

  /** 登记区域规格（含注册表兜底框）。可重复调用。 */
  register(specs = []) {
    for (const s of specs) if (s?.name) this.specs.set(s.name, s);
    return this;
  }

  get names() { return [...this.specs.keys()]; }

  /** 规格表（按登记顺序），给 proposeLayout 用。 */
  get specList() { return [...this.specs.values()]; }

  /** 某个组里的区域名（按登记顺序）。`group` 省略 = 全部（= 旧行为）。 */
  namesIn(group = null) {
    if (group == null) return this.names;
    return this.specList.filter((s) => groupOf(s) === group).map((s) => s.name);
  }

  /** 某个组的规格表（直接当 `proposeLayout` 的 `specs` 用 —— **一次只问一组**）。 */
  specsIn(group = null) {
    if (group == null) return this.specList;
    return this.specList.filter((s) => groupOf(s) === group);
  }

  /** 有哪些组（按登记顺序去重）。调用方拿它遍历。 */
  groups() {
    const out = [];
    for (const s of this.specList) { const g = groupOf(s); if (!out.includes(g)) out.push(g); }
    return out;
  }

  /** 注册表兜底框（= 调用方原来写死的那段常量）。 */
  fallbackOf(name) {
    const f = this.specs.get(name)?.fallback;
    return f ? [...f] : null;
  }

  /** 这一帧到底用上模型框没有（`boxOf` 采信的就是它）。 */
  usedModel(name) { return this.sourceOf(name) === "model"; }

  setViewport(vp) {
    const a = this.state.viewport, b = vp;
    if (a && b && (a[0] !== b[0] || a[1] !== b[1])) {
      // 视口变了：模型框整份作废，退回注册表兜底。**别试图按比例缩放** ——
      // 布局不一定等比（有的 UI 固定像素宽），缩放出来的是"看起来对"的错框。
      this.state.regions = {};
      this.pending.clear();
      this.dirty = true;
    }
    this.state.viewport = vp;
    return this;
  }

  /** 该采信的框：模型稳票 → 注册表兜底 → null。 */
  boxOf(name) {
    const r = this.state.regions[name];
    if (r && r.source === "model" && (r.votes || 0) >= this.need && r.box) return r.box;
    const spec = this.specs.get(name);
    return spec?.fallback ? [...spec.fallback] : null;
  }

  sourceOf(name) {
    const r = this.state.regions[name];
    if (r && r.source === "model" && (r.votes || 0) >= this.need) return "model";
    return this.specs.get(name)?.fallback ? "registry" : "none";
  }

  /** 两帧报的框算不算"同一块区域"（IoU 够近，或一个基本盖住另一个）。 */
  sameRegion(a, b) { return boxAgree(a, b, { iou: this.iou, contain: this.contain }); }

  /**
   * 把投票通过的几个框合成一个。
   *
   * ⚠️ 用**外接框**，不用均值：均值会把"只框下面一排 vs 框住两排"这种答案平均掉 → 正好**切掉
   *    真区域的一半**，而"裁"是这一层明令禁止的（文件头第 ① 条，代价是"缝里找到东西"的假成功）。
   *    宁可大一点：大只是扫慢几十毫秒，切了就是**静默读错位置**。
   * 兜底：外接框大过头（超过该区域自己的 maxArea）就退回**面积居中**的那一个真实答案 ——
   *    挡住"一串缓慢变形的答案被外接成一个大饼"。
   */
  mergeBoxes(agree, name) {
    const u = unionBox(agree);
    if (!u) return null;
    const maxArea = this.specs.get(name)?.maxArea ?? MAX_AREA;
    if (boxArea(u) <= maxArea) return u;
    const sorted = [...agree].sort((x, y) => boxArea(x) - boxArea(y));
    return sorted[Math.floor(sorted.length / 2)];
  }

  /** 投一帧的票。返回 { promoted, votes }。 */
  observe(name, box) {
    if (!box || !this.specs.has(name)) return { promoted: false, votes: 0 };
    const arr = this.pending.get(name) || [];
    arr.push(box);
    const agree = arr.filter((b) => this.sameRegion(b, box));
    const keep = agree.length >= Math.max(2, Math.ceil(this.need / 2)) ? agree : arr.slice(-this.need * 2);
    this.pending.set(name, keep);
    const votes = agree.length;
    if (votes >= this.need) {
      const cur = this.state.regions[name];
      const box2 = this.mergeBoxes(agree, name);
      // 已经稳了就只是"再确认一次"，不要每帧都改框（改框会让下游的 ROI 抖动）
      this.state.regions[name] = {
        box: cur && (cur.votes || 0) >= this.need ? cur.box : box2,
        source: "model", votes,
        fails: 0, at: Date.now(),
      };
      this.pending.set(name, []);
      // 框变了才标 dirty（避免每帧写盘）
      if (!cur || boxIoU(cur.box, this.state.regions[name].box) < 0.98) this.dirty = true;
      return { promoted: true, votes };
    }
    return { promoted: false, votes };
  }

  /** 闭环回报：消费者在这个框里到底识别出东西没有。 */
  reportOutcome(name, ok) {
    const r = this.state.regions[name];
    if (!r || r.source !== "model") return { stale: false, fails: 0 };
    if (ok) {
      if (r.fails) { r.fails = 0; this.dirty = true; }
      return { stale: false, fails: 0 };
    }
    r.fails = (r.fails || 0) + 1;
    if (r.fails >= this.maxFails) {
      // 模型框自己在框里都认不出东西 → 撤掉它，退回兜底，重新攒票
      this.state.regions[name] = { box: null, source: "model", votes: 0, fails: 0, at: Date.now() };
      this.pending.delete(name);
      this.dirty = true;
      return { stale: true, fails: r.fails };
    }
    this.dirty = true;
    return { stale: false, fails: r.fails };
  }

  /**
   * 现在该不该重新问模型。`group` 省略 = 看**全部**区域（逐字等于旧实现，别改这段语义）。
   *
   * ⚠️ 传了 `group` 时只按**那一组**的区域判 —— 这是让"只在面板开着时才能答对的区域"
   *    不把局内那两组拖死的关键（理由见 `groupOf` 的注释）。注意 TTL 那一条仍是**全局**的
   *    （`state.lastAt` 每次提问都刷新）：同一次提两组时会互相压住对方的 TTL 分支。
   *    这是有意的 —— 那个分支的语义是"太久没问过了就去问一次"，而刚问过就是"不欠这一次"。
   */
  needsRefresh(group = null) {
    const names = this.namesIn(group);
    if (!names.length) return false;
    const now = Date.now();
    if (!this.state.lastAt || now - this.state.lastAt > this.ttlMs) return true;
    for (const name of names) {
      const r = this.state.regions[name];
      // 从没稳稳认出来过 → 需要；认出来过但现在票不足（被判 stale）→ 需要
      if (!r || (r.votes || 0) < this.need) return true;
    }
    return false;
  }

  /**
   * 记一次提问。`group` 传了就同时记**这一组自己的**配额（`attemptsIn(group)`）。
   *
   * 为什么必须分开记：配额是"最多问几次"的成本闸，而面板类区域几乎永远问不出票 ——
   * 混成一个计数器的话，它会把配额耗光，局内那两组再也拿不到机会（详见 `groupOf`）。
   */
  noteAttempt(group = null) {
    this.state.attempts = (this.state.attempts || 0) + 1;
    if (group != null) {
      if (!this.state.groupAttempts) this.state.groupAttempts = {};
      this.state.groupAttempts[group] = (this.state.groupAttempts[group] || 0) + 1;
    }
    this.state.lastAt = Date.now();
    this.dirty = true;
  }

  /** 某一组已经问了几次（没记过 → 0）。 */
  attemptsIn(group) { return (this.state.groupAttempts || {})[group] || 0; }

  snapshot() {
    const regions = {};
    for (const name of this.specs.keys()) {
      regions[name] = {
        box: this.boxOf(name), source: this.sourceOf(name),
        votes: this.state.regions[name]?.votes || 0,
        fails: this.state.regions[name]?.fails || 0,
      };
    }
    return { viewport: this.state.viewport, attempts: this.state.attempts, regions };
  }

  toJSON() { return { ...this.state, v: 1 }; }

  async load() {
    if (!this.path || !this.fs) return this;
    try {
      const raw = JSON.parse(await this.fs.readFile(this.path, "utf8"));
      if (raw && raw.v === 1 && raw.regions) {
        // ⚠️ `groupAttempts` 必须一起读回来（2026-09-26 加）：配额是"最多问几次"的成本闸，
        //    丢一次就等于重启后配额复活 —— 而面板类区域恰恰是"重启后还想再试一次"的那种，
        //    丢了它就会变成"每次重启都白问两轮"。
        this.state = { v: 1, viewport: raw.viewport || null, regions: raw.regions || {},
                       attempts: raw.attempts || 0, lastAt: raw.lastAt || 0,
                       groupAttempts: raw.groupAttempts || {} };
        // 落盘的视口与本次不同 → 作废（不要信任跨分辨率的框）
        if (this.viewport && raw.viewport && (raw.viewport[0] !== this.viewport[0] || raw.viewport[1] !== this.viewport[1])) {
          this.state.regions = {};
        }
      }
    } catch { /* 首次运行没有这个文件，正常 */ }
    return this;
  }

  async save() {
    if (!this.path || !this.fs || !this.dirty) return false;
    try {
      await this.fs.writeFile(this.path, JSON.stringify(this.toJSON(), null, 1));
      this.dirty = false;
      return true;
    } catch { return false; }
  }
}
