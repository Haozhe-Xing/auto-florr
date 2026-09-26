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
//   ② **多帧投票**：同一个区域要连续 `need` 帧报出互相 IoU ≥ `iou` 的框才算稳
//      （单帧模型抽风就会给出一个偏移的框，投票是唯一便宜的纠偏手段）；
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
    "· 这是**搜索范围**，不是元素本身 —— **宁可画大一点**，但别大到把整个屏幕都框进去。",
    "· 框要**包住整个区域**（比如一排槽位要把一整排都框进去，不是框其中一格）。",
    "· 画面里**没有**这个区域（例如面板没打开、不在对局中）就填 null。",
    "· 拿不准也填 null —— 填错比留空代价大得多。",
    context ? "\n补充：" + context : "",
    "",
    '只输出 JSON，不要解释：{"regions":[{"name":"<区域名>","box":[x0,y0,x1,y1]}, …]}',
  ].filter(Boolean).join("\n");
}

/**
 * 解析模型的区域表。
 * @returns { regions:{name:box}, rejected:[{name,why}], unknown:[name], ok:boolean }
 */
export function parseLayout(text, specs, img, opts = {}) {
  let obj = null;
  if (text && typeof text === "object") obj = text;
  else {
    const m = String(text || "").match(/\{[\s\S]*\}/);
    if (m) { try { obj = JSON.parse(m[0]); } catch { obj = null; } }
  }
  const out = { regions: {}, rejected: [], unknown: [], ok: false };
  if (!obj) {
    // ⚠️ 整段没解析出 JSON 也要**如实把每个区域列进 rejected**：否则日志里 `rejected: []`
    //    与"模型答了但全被拒"长得一模一样，而这两件事的处置完全不同（前面那种要查提示词/
    //    模型，后面那种要查几何判据）。不变式：**每个区域要么在 regions 里，要么在 rejected 里**。
    out.rejected = specs.map((s) => ({ name: s.name, why: "unparsable" }));
    return out;
  }

  const list = Array.isArray(obj.regions) ? obj.regions
    : (obj.regions && typeof obj.regions === "object"
      ? Object.entries(obj.regions).map(([name, box]) => ({ name, box }))
      : []);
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
  const parsed = parseLayout(json, specs, img, opts);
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
                maxFails = 6, ttlMs = 6 * 3600 * 1000 } = {}) {
    this.path = path; this.fs = fs;
    this.viewport = viewport;
    this.need = need; this.iou = iou; this.maxFails = maxFails; this.ttlMs = ttlMs;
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

  /** 投一帧的票。返回 { promoted, votes }。 */
  observe(name, box) {
    if (!box || !this.specs.has(name)) return { promoted: false, votes: 0 };
    const arr = this.pending.get(name) || [];
    arr.push(box);
    const agree = arr.filter((b) => boxIoU(b, box) >= this.iou);
    const keep = agree.length >= Math.max(2, Math.ceil(this.need / 2)) ? agree : arr.slice(-this.need * 2);
    this.pending.set(name, keep);
    const votes = agree.length;
    if (votes >= this.need) {
      const cur = this.state.regions[name];
      const box2 = meanBox(agree);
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

  /** 现在该不该重新问模型。 */
  needsRefresh() {
    if (!this.specs.size) return false;
    const now = Date.now();
    if (!this.state.lastAt || now - this.state.lastAt > this.ttlMs) return true;
    for (const name of this.specs.keys()) {
      const r = this.state.regions[name];
      // 从没稳稳认出来过 → 需要；认出来过但现在票不足（被判 stale）→ 需要
      if (!r || (r.votes || 0) < this.need) return true;
    }
    return false;
  }

  noteAttempt() { this.state.attempts = (this.state.attempts || 0) + 1; this.state.lastAt = Date.now(); this.dirty = true; }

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
        this.state = { v: 1, viewport: raw.viewport || null, regions: raw.regions || {},
                       attempts: raw.attempts || 0, lastAt: raw.lastAt || 0 };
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
