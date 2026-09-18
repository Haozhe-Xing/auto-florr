// florr-doctor / catalog.mjs —— 医生能开的**药**，全在这张表上。
//
// 最重要的设计决定：**动作空间是封闭的**。
// 不让大模型"写出一段修复代码"，只让它从这张表里**选一个动作、填几个参数**。
// 理由很实在：让模型改代码 = 把不可回滚的写权限交给一个会幻觉的东西；
// 而让它从有限集合里选 = 每一味药的作用、副作用、验证方式都是我们自己写死并测过的。
//
// 每个动作都有 tier：
//   safe      —— 可自动执行（改的是可回滚的覆盖层/缓存）
//   guarded   —— 可自动执行，但要先过数值护栏（防止模型填出离谱参数）
//   forbidden —— **模型永远不能授权**，只能诊断，然后升级给人

export const TIERS = { SAFE: "safe", GUARDED: "guarded", FORBIDDEN: "forbidden" };

/**
 * 防火墙：这些配置键**永远不许**医生碰。
 *
 * 为什么单列一张黑名单而不是"只许改白名单"：
 *   白名单会随着功能增长越加越长，漏一个就是洞；
 *   而"哪些东西碰了会不可逆地伤害玩家"是**有限的、可枚举的**，更适合当黑名单。
 * 两道一起用：动作要过白名单（下面的 CATALOG），参数涉及的键再过这道黑名单。
 */
export const FORBIDDEN_KEYS = [
  {
    key: "loadout.allowFill",
    why: "开了它，模型就有权把「它认为是空的」槽位填上卡。而实测模型会把「基本」花瓣看成空格子 —— 一旦认错就是拿一张随便什么卡把玩家的卡顶掉，**不可回滚**。这个闸只能人来开。",
  },
  {
    key: "loadout.maxChanges",
    why: "限制单轮最多动几格，是防止一轮之内把玩家的整套卡组换掉的保险。放宽它等于放大误判的破坏面。",
  },
  {
    key: "loadout.craft",
    why: "合成要花材料、赌成功率，是**玩家的取舍**（见 florr-autoplay SKILL.md：不要替玩家做合成决策）。",
  },
  {
    key: "ui.forbiddenClicks",
    why: "这是玩家明确指定「不许碰」的按钮（比如商店）。医生无权替玩家解禁。",
  },
  {
    key: "controls.attack",
    why: "攻击/移动方式属于玩法本身，不是故障修复的范围。",
  },
];

/** 参数护栏：数值型旋钮的取值范围。模型填出界的值一律拒绝（不是截断 —— 截断会掩盖"模型在瞎猜"）。 */
export const PARAM_BOUNDS = {
  "backpack.panel.tol": { min: 2, max: 16, why: "上限 16 是硬边界：海水与面板蓝的逐通道差最大是 18，tol≥18 会把海水算进面板。宁可保守。" },
  "backpack.panel.minPx": { min: 2000, max: 120000 },
  "loadout.slots": { min: 1, max: 12 },
  "backpack.openWaitMs": { min: 200, max: 8000 },
  "backpack.loadoutOpenWaitMs": { min: 200, max: 8000 },
  "timing.settleMs": { min: 1000, max: 60000 },
};

export const CATALOG = [
  {
    id: "noop_observe",
    tier: TIERS.SAFE,
    title: "先不动，继续观察",
    when: "证据不足、症状轻微、或者这一轮样本太少不足以判断。",
    params: { rounds: { type: "number", default: 2, hint: "再观察几轮" } },
    note: "**必须存在的选项**。没有它，模型会被迫在每一轮都「做点什么」，于是疯狂试药 —— 那比不动更有害。",
  },
  {
    id: "invalidate_cache",
    tier: TIERS.SAFE,
    title: "作废缓存的 UI 坐标，让它重新量",
    when: "点了没反应 / 一直点同一个坐标 / 来源显示 cache —— 缓存的位置过期了。",
    params: {
      what: { type: "enum", values: ["all", "loadoutSlots", "menuStart", "bagSlots"], default: "all" },
    },
    note: "定位本身是模型驱动的（会重新量），作废缓存只是逼它别再吃老本。",
  },
  {
    id: "recalibrate_panel_tol",
    tier: TIERS.GUARDED,
    title: "用真实帧重新标定面板判据（tol / minPx）",
    when: "配装读数可疑（背包只认出几片、槽位识别率低），怀疑「以为开着其实没开」或颜色判据被背景色骗过。",
    params: {},
    note: "**数字由 measure.mjs 从真实帧算出来，模型只决定要不要做这件事。**这是本药典的核心：让模型做它会做的（判断该修哪），别让它做它不会做的（凭空给阈值）。",
  },
  {
    id: "set_knob",
    tier: TIERS.GUARDED,
    title: "调整一个数值旋钮",
    when: "确凿地知道某个数值不对（比如等待时间太短、槽位数写错了）。",
    params: {
      key: { type: "string", hint: "必须是 PARAM_BOUNDS 里登记过的键" },
      value: { type: "number" },
    },
    note: "只能改 PARAM_BOUNDS 白名单里的键，且必须在上下界之内。改之前先问自己：这个数你是**算出来的**还是**猜的**？猜的就用 recalibrate_*。",
  },
  {
    id: "add_inert_click",
    tier: TIERS.SAFE,
    title: "把某个坐标标记为「点了没用」，以后不再试",
    when: "反复点同一个位置、每次都无效（死按钮 / 挡住的浮层）。",
    params: { at: { type: "array", hint: "[x, y] 相对坐标，0..1" } },
    note: "和已有 mistakes.jsonl 的 inertClicks 是同一套语义，只是由医生在运行时写入。",
  },
  {
    id: "force_step",
    tier: TIERS.GUARDED,
    title: "在入口流程里强制插一步（比如先试着填昵称）",
    when: "卡在某个没写进流程的界面（起名页 / 公告 / 更新提示），点了开始却进不去。",
    params: {
      step: { type: "string", values: ["loginIfAsked", "reload", "wait"], default: "loginIfAsked" },
    },
    note: "只认 STEP_TYPES 里存在的步骤类型；模型不能凭空造一个新类型。",
  },
  {
    id: "restart_round",
    tier: TIERS.SAFE,
    title: "干脆重开这一轮",
    when: "状态已经乱了（比如卡在 loading 太久、画面完全不对），重来的成本低于继续折腾。",
    params: {},
    note: "注意和 reload_storm 症状冲突：如果已经在疯狂重开，这个药就是毒。",
  },
  {
    id: "escalate",
    tier: TIERS.SAFE,
    title: "升级给人，并写清诊断",
    when: "这是代码缺陷（步骤抛异常）、或者连续几次都修不好、或者唯一可行的动作在黑名单上。",
    params: { reason: { type: "string" } },
    note: "**医生的诚实比它的聪明更重要。**认不出就说认不出，别为了显得有用而乱动玩家的配置。",
  },
];

export const ACTION_IDS = CATALOG.map((a) => a.id);

export function action(id) {
  return CATALOG.find((a) => a.id === id) || null;
}

/** 把药典渲染成给模型看的提示词片段（模型只能照着这个菜单点菜）。 */
export function renderCatalog() {
  return CATALOG.map((a) => {
    const p = Object.entries(a.params || {})
      .map(([k, v]) => `${k}(${v.type}${v.values ? ":" + v.values.join("|") : ""}${v.default !== undefined ? " 默认" + JSON.stringify(v.default) : ""})`)
      .join(", ");
    return `- ${a.id} [${a.tier}] ${a.title}\n    何时用：${a.when}\n    参数：${p || "无"}`;
  }).join("\n");
}

export function renderForbidden() {
  return FORBIDDEN_KEYS.map((f) => `- ${f.key}：${f.why}`).join("\n");
}

/**
 * 审一张"药方"：能不能下、参数合不合法。
 * 这是**执行前的最后一道关**，无论模型说什么都要过这里。
 * @returns { ok, why, tier, action }
 */
export function review(prescription) {
  const p = prescription || {};
  const a = action(p.action);
  if (!a) return { ok: false, why: `未知动作 "${p.action}"。只能从药典里选：${ACTION_IDS.join(", ")}` };
  if (a.tier === TIERS.FORBIDDEN) {
    return { ok: false, why: `动作 ${p.action} 属于禁止类，模型无权授权。` };
  }

  const params = p.params || {};

  // 黑名单：参数里不许出现禁止改的键
  if (a.id === "set_knob") {
    const key = String(params.key || "");
    const hit = FORBIDDEN_KEYS.find((f) => f.key === key || key.startsWith(f.key + "."));
    if (hit) return { ok: false, why: `禁止修改 ${hit.key}：${hit.why}` };
    const b = PARAM_BOUNDS[key];
    if (!b) return { ok: false, why: `${key} 不在可调白名单里（只有 ${Object.keys(PARAM_BOUNDS).join(", ")}）` };
    const v = Number(params.value);
    if (!Number.isFinite(v)) return { ok: false, why: `${key} 的值必须是数字，收到 ${JSON.stringify(params.value)}` };
    if (v < b.min || v > b.max) {
      return { ok: false, why: `${key}=${v} 超出范围 [${b.min}, ${b.max}]${b.why ? "。" + b.why : ""}。不截断 —— 出界说明这个值是猜的，该让人看。` };
    }
  }

  if (a.id === "add_inert_click") {
    const at = params.at;
    if (!Array.isArray(at) || at.length !== 2 || !at.every((n) => typeof n === "number" && n >= 0 && n <= 1)) {
      return { ok: false, why: `at 必须是 [x, y] 两个 0..1 的数，收到 ${JSON.stringify(at)}` };
    }
  }

  if (a.id === "force_step") {
    const ok = ["loginIfAsked", "reload", "wait"];
    if (!ok.includes(params.step)) return { ok: false, why: `step 只能是 ${ok.join("/")}，收到 ${params.step}` };
  }

  if (a.id === "noop_observe") {
    const n = Number(params.rounds ?? 2);
    if (!Number.isFinite(n) || n < 1 || n > 10) return { ok: false, why: `rounds 要在 1..10，收到 ${params.rounds}` };
  }

  return { ok: true, tier: a.tier, action: a };
}
