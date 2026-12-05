// zone.mjs —— **区域地图**：认出游戏右上角小地图上的"区域名"，按区域累计停留/升级/死亡。
//
// 为什么只能做"区域"而不是"坐标热力图"（2026-09-22 调研结论，别再走回头路）：
//   **日志里根本没有世界坐标** —— 角色恒在屏幕正中，`mistakes.jsonl` 的 inert 只有 2 条来自
//   模型 clickAt 的垃圾值，`experience.jsonl` 只有 level/livedMs/deathCause；`knowledge.mjs`
//   里的 `deadSpots` 名字像"死亡地点"，其实是**无效 UI 点击位置**的聚类，跟地图无关。
//   唯一带空间信息的 UI 是右上角那块小地图（黄玩家点 + **区域名文字**）。
//   ⚠️ 黄色玩家点跨 20 分钟固定在 (1840,69)，疑似静态标记 —— **玩家位置热力图已否决**。
//
// ── 分工：**像素判"变没变"，模型判"叫什么"**（2026-09-22 定稿）──
//
//   像素只回答一个**粗问题**："这帧和上次问模型时比，变没变" —— 阈值取很高（0.92），
//   只有"几乎一模一样"才复用旧名字，拿不准就问模型。判错的最坏后果是**多问一次模型**，
//   不会记错账；区域名本身由 VLM 直接读文字 → 拿到的是真名字（"训练场"/"花园"）；
//   再加一道**周期复核**（默认 10 分钟强制重问）：即使像素去重偶尔误判成"没变"，
//   最多 10 分钟就会被模型的真读数纠正回来。
//   模型读不出（null）时的兜底：按签名簇 id 记 `区域#N`，账照样分得开，只是没名字。
//   ⚠️ 绝不让模型的抽风影响主流程：整段调用在 try/catch 里，失败只是"这帧没名字"。
//
// ── 🔴 2026-09-25 修正：**这套几何有两套布局，旧常数只对了一半** ──
//
//   这是"区域名从来没读出来"的真根因。**别再信本文件里原来那段"Otsu / p05 分位阈值"的推理** ——
//   它是在一个**错误的框**（整个落在小地图迷宫线里）上做的实验，结论全是关于迷宫的，不是关于文字的。
//
//   实测（@1910×842，两套布局都是"面板贴屏幕右上角、正方形"）：
//     · **局内**：面板 [1592,20,1889,317] 297×297，区域名"花园"  在 [1728,321,1753,334]
//     · **标题页**：面板 [1791,20,1889,118]  99× 99，区域名"训练场"在 [1820,123,1859,135]
//   面板边长差 3 倍（同一个组件在菜单里是缩小的预览）。旧的 MINIMAP_BOX `[1791,20,1889,134]`
//   与 NAME_BOX `[1814,120,1868,142]` 量的正是**标题页**那一套，于是：
//     · **离线测试全绿** —— `fixtures/zone/` 三张夹具恰好**全是标题页帧**（其中一张还压了灰遮罩）；
//     · **线上常年 `zone_named {name:null, ok:false}`** —— 局内那个框整个落在迷宫线里，
//       模型每次都诚实地回 null（实测 i=0/54/108/153 四连）。
//   ⚠️ 教训记牢：**夹具与线上不是同一种画面时，绿测试什么也证明不了**。测试必须同时钉住两套布局。
//
//   所以几何改成**两个候选框**（局内大面板 / 标题页小面板），用"名字行的墨迹占比"挑其中一个：
//     · 名字行 = 面板**正下方**、以面板中轴居中、**绝对**半宽 34px 的一条。
//       字体是**绝对**大小，不随面板缩放：实测两套布局字高都是 13~14px、2 字 26px、3 字 40px，
//       所以名字条相对面板底的偏移也是绝对量（底+4 .. 底+17）。
//     · 墨迹 = 低饱和度 **且** 够亮（`sat<60 && lum>170`）—— 取的是**白色字身**。
//       判据是**绝对**的，不看框内背景的亮度分布：名字是画在世界上的，底可能是草地/泥地/灰遮罩/雪地。
//     · 实测占比：局内大候选 0.171~0.180、标题页小候选 0.218~0.263；
//       而**选错的那个候选**分别落到 0.625（大候选范围落在小地图里 = 迷宫的黑白块）
//       和 0.000（小候选落在菜单/世界底色上）—— 分离度远比阈值宽，取 [0.04, 0.35] 即可。
//
//   🔴 判据**不要**写回"白字 + 深描边"（`lum<70 || lum>180`）。看着更"完整"，实测是坑：
//      描边那一路会随**背景**深浅漂 —— 背景是泥地（深棕）时，字形边缘的抗锯齿像素整片掉到 70 以下、
//      被算成描边，掩码整圈变胖。同一个"花园"跨背景的 IoU 从 0.95 掉到 **0.58**（实测四帧两两比），
//      于是像素会不停地喊"变区域了"，模型被反复叫醒。只取白色字身则跨背景 IoU = 0.946~1.000，
//      而"花园 vs 训练场"只有 0.234~0.277 —— 判据 C 两边都留足了余量（阈值 0.92）。

const SELF = decodeURIComponent(import.meta.url.replace(/^file:\/\//, ""));
const SCRIPTS_DIR = SELF.slice(0, SELF.lastIndexOf("/"));
const SKILL_DIR = SCRIPTS_DIR.slice(0, SCRIPTS_DIR.lastIndexOf("/"));
const SKILLS_ROOT = SKILL_DIR.slice(0, SKILL_DIR.lastIndexOf("/"));
const pixels = await import(`${SKILLS_ROOT}/ego-browser-core/scripts/pixels.mjs`);

/**
 * 小地图 / 区域名的几何（**归一化**，真帧实测见文件头）。
 *
 * ⚠️ 面板是**正方形**且贴屏幕右上角，两套布局只有边长不同 —— 所以这里只需要一组锚点 + 两个边长。
 *   面板的右边距/上边距实测都是 20px（@1910×842），其余量按归一化比例缩放（换成别的视口尺寸时
 *   整套 UI 是等比缩放的，这是本文件一直沿用的约定）。
 */
export const ZONE_GEOM = {
  /** 面板右上角：实测 [1889,20] @1910×842（右边距 20、上边距 20）。 */
  panelRight: 1889 / 1910,
  panelTop: 20 / 842,
  /** 面板边长候选（正方形）：局内大面板 297~298px / 标题页小面板 99px。 */
  panelSides: [298 / 842, 99 / 842],
  /** 区域名相对面板**底边**的上下偏移（绝对值：字体不随面板缩放）。 */
  nameDy: [3 / 842, 18 / 842],
  /** 区域名相对面板中轴的半宽（绝对值：够放 5 个汉字）。 */
  nameHalfW: 34 / 1910,
};

/** 名字行墨迹占比的有效区间。实测选对的候选 0.17~0.26、选错的 0.00 / 0.62，分离度很宽。 */
export const INK_RATIO_MIN = 0.04;
export const INK_RATIO_MAX = 0.35;

/** 墨迹判据：低饱和 **且** 够亮 —— 取白色字身。阈值来历见文件头（别改回"白+深描边"）。 */
export const INK_SAT_MAX = 60;
export const INK_LUM_MIN = 170;

/**
 * 两个候选框（大面板优先）。
 * @returns {{side:number, panel:number[], name:number[]}[]} 像素框 [x0,y0,x1,y1]，已夹在画面内
 */
export function zoneBoxes(img) {
  const W = img.width, H = img.height;
  const x1 = Math.round(ZONE_GEOM.panelRight * W);
  const y0 = Math.round(ZONE_GEOM.panelTop * H);
  const hw = Math.round(ZONE_GEOM.nameHalfW * W);
  const dy0 = Math.round(ZONE_GEOM.nameDy[0] * H);
  const dy1 = Math.round(ZONE_GEOM.nameDy[1] * H);
  const clamp = ([a, b, c, d]) => [
    Math.max(0, a), Math.max(0, b), Math.min(W, c), Math.min(H, d),
  ];
  return ZONE_GEOM.panelSides.map((s) => {
    const side = Math.round(s * H);
    const cx = x1 - side / 2;
    const pb = y0 + side - 1;                      // 面板底边
    return {
      side,
      panel: clamp([x1 - side, y0, x1, pb]),
      name: clamp([Math.round(cx - hw), pb + dy0, Math.round(cx + hw), pb + dy1]),
    };
  });
}

/**
 * 一个矩形里的"文字墨迹"掩码（1 = 笔画）。
 *
 * 判据 = **低饱和度 且 够亮**（取白色字身）。为什么不是"白字 + 深描边"见文件头：
 * 描边那一路会随框内背景深浅漂，同一个名字跨背景的 IoU 会从 0.95 掉到 0.58。
 * 白色字身是世界上的**绝对**色，与底无关 —— 这一点是相对于旧做法
 * （框内 p05/p50 分位取中点）的关键改进。
 *
 * @returns {{sig:Uint8Array, ratio:number}|null} ratio 不合格（字太少/太多）时 null
 */
export function inkMask(img, box) {
  const [x0, y0, x1, y1] = box;
  const w = x1 - x0, h = y1 - y0;
  if (w <= 4 || h <= 2) return null;
  const n = w * h;
  const sig = new Uint8Array(n);
  let ink = 0, k = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const c = pixels.rgbAt(img, x, y);
      if (!c) { k++; continue; }
      const mx = Math.max(c[0], c[1], c[2]), mn = Math.min(c[0], c[1], c[2]);
      const lum = 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
      if (mx - mn < INK_SAT_MAX && lum > INK_LUM_MIN) { sig[k] = 1; ink++; }
      k++;
    }
  }
  const ratio = ink / n;
  // 墨太少 = 这一帧没有区域名（不在局内 / 整个候选框压在纯色底上）；
  // 墨太多 = 候选框选错了（落进小地图迷宫，那里整片是黑白）。
  if (ratio < INK_RATIO_MIN || ratio > INK_RATIO_MAX) return null;
  return { sig, ratio };
}

/**
 * ★ 探一次区域名：按"局内大面板 → 标题页小面板"的顺序试两个候选框，取第一个墨迹占比合理的。
 *
 * 为什么敢用"两个候选 + 占比判据"而不是"先把小地图面板找出来再推导":
 *   实测这两个候选的占比分布**完全不重叠**（0.18~0.30 vs 0.00 / 0.97），比任何面板探测都稳；
 *   而面板探测（低饱和连通域）在**死亡页**会整块失效 —— 那一页整个世界被压成中灰，
 *   面板的迷宫线和灰色世界连成一片，分不出来。两个候选框根本不需要"看出面板在哪"。
 *
 * @returns {{sig:Uint8Array, box:number[], panel:number[], side:number, ratio:number}|null}
 */
export function zoneProbe(img) {
  const [big, small] = zoneBoxes(img);
  for (const b of [big, small]) {
    const r = inkMask(img, b.name);
    if (r) return { sig: r.sig, ratio: r.ratio, box: b.name, panel: b.panel, side: b.side };
  }
  return null;
}

/**
 * 区域指纹（保持旧签名：`Uint8Array|null`）。需要框的时候用 `zoneProbe`。
 * @returns {Uint8Array|null} null = 这一帧没有可用的区域名
 */
export function zoneSignature(img) {
  const p = zoneProbe(img);
  return p ? p.sig : null;
}

/**
 * 两份指纹的相似度 = **墨迹集合的 IoU**（交集/并集）。
 *
 * 不用"逐格相等"的原因：掩码里绝大多数格是底（0），逐格相等天然虚高。IoU 只数笔画。
 * ⚠️ 两个候选框的**位置不同**（局内 y≈320 / 标题页 y≈122），但掩码都从各自框的原点算起、
 *   尺寸也相同（都是 68×15 @1910×842）—— 于是"标题页的训练场"和"局内的花园"照样能比，
 *   比出来就是"变了"，正是我们要的。
 */
export function sigSim(a, b) {
  const n = Math.min(a.length, b.length);
  if (!n) return 0;
  let inter = 0, uni = 0;
  for (let i = 0; i < n; i++) {
    if (a[i] | b[i]) uni++;
    if (a[i] & b[i]) inter++;
  }
  return uni ? inter / uni : 0;
}

/** 指纹序列化（落盘/跨轮用）：Uint8Array → base64。 */
export const sigToB64 = (sig) => Buffer.from(sig).toString("base64");
export const b64ToSig = (s) => new Uint8Array(Buffer.from(String(s), "base64"));

/**
 * 区域追踪器。
 *
 * 它只做两件像素擅长的事：
 *   ① 这帧有没有区域名（没有就 null，主流程跳过）；
 *   ② 和"上次问模型时"比，是不是几乎没变（是 → 复用旧名字，省一次模型调用）。
 * "这到底是什么区域"一律交给 `nameZone()` 的模型读数，按**名字字符串**聚合。
 *
 * @param {object} o
 * @param {number} o.sameMin     认为"还是同一个区域"的 IoU 下限（默认 0.92，故意取很高：
 *                               判错只是多问一次模型，不会记错账；宁可多问也别认错）
 * @param {number} o.maxUnknown  模型读不出时，最多留几个匿名簇（默认 24）
 */
export function zoneTracker({ sameMin = 0.92, maxUnknown = 24 } = {}) {
  /** 匿名兜底簇（只在模型读不出名字时使用）：{id, sig} */
  const unknown = [];
  let nextId = 1;

  // 上一次**问过模型**的状态 —— 像素比对永远跟它比，不跟上一帧比
  // （跟上一帧比会在区域内部抖动时反复触发提问）。
  let lastSig = null;
  let lastName = null;      // 上次模型给的名字（null 表示模型当时没读出来）
  let lastAnon = null;      // 上次模型没读出来时的匿名 id

  const anonFor = (sig) => {
    let best = null, bs = 0;
    for (const u of unknown) { const v = sigSim(u.sig, sig); if (v > bs) { bs = v; best = u; } }
    if (best && bs >= 0.75) return best.id;
    const u = { id: nextId++, sig };
    unknown.push(u);
    if (unknown.length > maxUnknown) unknown.shift();
    return u.id;
  };

  /**
   * 喂一帧。
   * @returns {{sig:Uint8Array|null, same:boolean, id:string|null, isNew:boolean, why?:string}}
   *   `same=false` 就是"该去问模型了"；`id` 是仅在复用旧读数时给出的现成区域标识。
   */
  const push = (img) => {
    const sig = zoneSignature(img);
    if (!sig) return { sig: null, same: false, id: null, isNew: false, why: "no_name_row" };
    if (lastSig && sigSim(lastSig, sig) >= sameMin) {
      const id = lastName || (lastAnon != null ? `区域#${lastAnon}` : null);
      return { sig, same: true, id, isNew: false };
    }
    return { sig, same: false, id: null, isNew: true };
  };

  /** 把模型的读数记下来（之后同区域就复用，不再问）。 */
  const settle = (sig, name) => {
    lastSig = sig;
    if (name) { lastName = name; lastAnon = null; }
    else { lastName = null; lastAnon = anonFor(sig); }
    return lastName || `区域#${lastAnon}`;
  };

  return {
    push,
    settle,
    get current() { return lastName || (lastAnon != null ? `区域#${lastAnon}` : null); },
    /** 周期复核用：强制让下一次 push 认为"变了"（去重新问模型）。 */
    invalidate() { lastSig = null; },
    reset() { lastSig = null; lastName = null; lastAnon = null; },
  };
}

/**
 * ★ 让模型读一眼区域名 —— **命名的唯一来源**。
 *
 * 只在"像素说这帧变了"或"周期复核到期"时调，低频。失败/读不出只是这帧没名字，
 * 绝不影响主流程（调用方拿 null 走匿名兜底）。
 *
 * ⚠️ 裁给模型的不是"名字行本身"那么窄的一条：左右各放宽 35%、上方多带 12px，
 *   让模型能看见"这一条紧贴在小地图底边下面"这个上下文（提示词就是这么说的）。
 *
 * @param {object} vlm      `ego-vlm-decide/scripts/decide.mjs` 的模块
 * @param {any}    provider 路由出来的 provider
 * @param {object} img      解码后的整帧
 * @param {object} o
 * @param {number} o.scale  放大倍数（原始字高只有 13~14px，放大到 6 倍才好认中文）
 */
export async function nameZone(vlm, provider, img, { scale = 6, hint = "" } = {}) {
  const p = zoneProbe(img);
  if (!p) return { ok: false, name: null, error: "no_name_row" };
  const [nx0, ny0, nx1, ny1] = p.box;
  const pad = Math.round((nx1 - nx0) * 0.35);
  const crop = [Math.max(0, nx0 - pad), Math.max(0, ny0 - 12), Math.min(img.width, nx1 + pad), Math.min(img.height, ny1 + 4)];
  const b64 = pixels.cropToBase64(img, crop, scale);
  const prompt = [
    "这是游戏**右上角小地图的正下方**裁下来的一条：上面那条黑/白的就是小地图的底边，",
    "底边下面那一行中文（白字带深描边）是当前所在的**区域名**。",
    "请只把那一行文字原样读出来，不要读小地图里的东西、不要读黄色圆点、不要读花瓣、不要描述地图、不要翻译。",
    hint ? `参考：最近出现过这些区域名 —— ${hint}。` : "",
    '只输出 JSON，不要任何其它文字：{"name":"训练场"}',
    "⚠️ 看不清、被遮挡、或图上根本没有文字时，**必须**填 null。宁可填 null 也绝对不要猜：{\"name\":null}",
  ].filter(Boolean).join("\n");
  try {
    const raw = await vlm.call(provider, b64, prompt);
    const obj = JSON.parse(vlm.extractJson(String(raw)));
    const n = typeof obj.name === "string" ? obj.name.trim() : null;
    // 太长的多半是把整句话抄下来了，当没读到
    return { ok: !!n, name: n && n.length > 0 && n.length <= 12 ? n : null, raw: String(raw).slice(0, 200) };
  } catch (e) {
    return { ok: false, name: null, error: String(e.message || e) };
  }
}

/**
 * 区域账本：按**区域名**累计去过几趟、待了多久、升了几级、死了几次。
 * 模型读不出名字时按匿名 id（`区域#N`）记账，账照样分得开。
 */
export function zoneLedger() {
  /** @type {Map<string,{visits:number,ms:number,levelUps:number,deaths:number,first:number,last:number,enter:number|null}>} */
  const m = new Map();
  let cur = null;
  let curSince = null;

  const slot = (k) => {
    let s = m.get(k);
    if (!s) { s = { visits: 0, ms: 0, levelUps: 0, deaths: 0, first: Date.now(), last: Date.now(), enter: null }; m.set(k, s); }
    return s;
  };

  /** 每帧告诉账本"现在在哪个区域"；换了区域就切账（返回 {from,to} 供发事件）。 */
  const tick = (key, now = Date.now()) => {
    if (!key) { if (cur) { const s = slot(cur); s.ms += now - (curSince || now); s.last = now; cur = null; curSince = null; } return null; }
    if (cur === key) { slot(key).last = now; return null; }
    const from = cur;
    if (from) { const s = slot(from); s.ms += now - (curSince || now); s.last = now; }
    cur = key; curSince = now;
    const s = slot(key);
    s.visits += 1; s.last = now; s.enter = now;
    return from === key ? null : { from, to: key };
  };

  const bump = (what, key = cur) => { if (!key) return; const s = slot(key); s[what] = (s[what] || 0) + 1; };

  return {
    tick, bump,
    get current() { return cur; },
    get currentMs() { return cur ? Date.now() - (curSince || Date.now()) : 0; },
    /** 导出（轮末写事件 / 跨轮落盘）。按停留时长降序。 */
    export(now = Date.now()) {
      if (cur) { const s = slot(cur); s.ms += now - (curSince || now); s.last = now; }
      return [...m.entries()]
        .map(([name, s]) => ({ name, ...s, ms: Math.round(s.ms) }))
        .sort((a, b) => b.ms - a.ms);
    },
    /** 从上一轮的记录恢复（跨轮累计）。 */
    load(rows = []) {
      for (const r of rows || []) {
        if (!r || !r.name) continue;
        const s = slot(r.name);
        s.visits += Number(r.visits) || 0;
        s.ms += Number(r.ms) || 0;
        s.levelUps += Number(r.levelUps) || 0;
        s.deaths += Number(r.deaths) || 0;
        if (r.first) s.first = Math.min(s.first, Number(r.first));
      }
    },
  };
}
