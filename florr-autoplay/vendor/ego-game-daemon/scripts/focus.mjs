// ego-game-daemon / focus.mjs —— 「本阶段优先升级，还是优先攒卡」的定量建议 + 提示词块
//
// 为什么需要（2026-09-30 玩家要求「让决策模型考虑优先提升等级还是收集卡牌」）：
//   在此之前，这个取舍**完全隐式**地落在 RL 奖励函数里（α·等级增量 + β·效率增量 − γ·死亡，α=β=1），
//   决策模型（planner，122B）在提示词里**从未被明确要求**表态"这一步到底该冲级还是该攒卡"。
//   结果是它倾向于就近乱逛、计划里没有贯穿本阶段的取舍目标。
//   本模块把"升级 vs 攒卡"做成一个**显式的、有数据支撑的**建议 + 提示词块，并要求模型在
//   plan.focus 字段里**表态**（level / cards / balanced）—— 表态之后 target（去哪）与
//   collect（优先捡什么）就有了取舍依据。
//
// 设计原则：
//   · 纯函数、无副作用 —— 判错会把整局带偏，必须能脱离真实环境单测。
//   · **只给建议、不夺方向盘**：安全（RL 的安全钉死 / strategy 的 cautious·rebuild）永远优先；
//     这里输出的是给模型看的"倾向性理由"，最终仍由模型定夺（它看到的数据比本函数更多）。
//   · 证据优先于拍脑袋：停滞时长 / 距下一片地图的级差 / 卡牌效率是否还在增长 / RL 的 Q 表。

export const FOCUS_VALUES = ["level", "cards", "balanced"];
export const FOCUS_LABEL = { level: "优先升级", cards: "优先攒卡", balanced: "均衡" };

/** 把模型给的任意写法收敛成规范值；认不出来 → null（不猜）。 */
export function normalizeFocus(v) {
  const s = String(v ?? "").trim().toLowerCase();
  if (!s || s === "null" || s === "none") return null;
  const map = {
    level: "level", xp: "level", upgrade: "level", lv: "level",
    升级: "level", 冲级: "level", 优先升级: "level", 提等级: "level",
    cards: "cards", card: "cards", collect: "cards", petals: "cards",
    攒卡: "cards", 收集: "cards", 卡牌: "cards", 优先攒卡: "cards", 优先收集: "cards",
    balanced: "balanced", balance: "balanced", both: "balanced", 均衡: "balanced", 兼顾: "balanced",
  };
  return map[s] || (FOCUS_VALUES.includes(s) ? s : null);
}

/**
 * 定量建议本阶段该偏"升级"还是"攒卡"。
 *
 * @param input { level, nextUnlock:{name,recMin,gap}|null, stalled, sinceLevelUpMs,
 *                effGain (最近一次背包扫描的效率增量，null=未知),
 *                bagMsSince (距上次看背包的毫秒，null=未知), rl ({Q,n}) }
 * @returns { focus, label, reason, levelScore, cardScore, gap, rlHint }
 *
 * 判据（都是可解释的）：
 *   + 升级侧：停滞（久未升级，说明当前区域的经验已经喂不动）＋ 距下一片地图解锁很近（冲一下就能开新图）
 *   + 攒卡侧：卡牌效率最近没有增长（打不到新卡）＋ 很久没查看背包（无从知道还缺哪张）
 *   + RL 的 Q 表只作**并列佐证**（n 足够大时才引用），不单独决定 —— 避免与 rlBiasMode 双重计票。
 */
export function recommendFocus(input = {}) {
  const {
    level, nextUnlock: nu = null, stalled = false, sinceLevelUpMs = 0,
    effGain = null, bagMsSince = null, rl = null,
    // ★ 2026-10-04：当前所在区域对 bot 而言**已等级过高**（在花园/沙漠蹲着却升不动的根因）。
    //   此时"经验几乎喂不动"是结构性事实，不必等 stalled 才推 level——直接强推升级、逼它搬家。
    currentOverleveled = false,
  } = input;

  let levelScore = 0;
  let cardScore = 0;
  const why = [];

  // ---- 升级侧 ----
  if (stalled) {
    levelScore += 3;
    why.push(`已经 ${Math.round((Number(sinceLevelUpMs) || 0) / 1000)} 秒没升级（停滞后当前区域的经验已经喂不动了）`);
  }
  // ★ 2026-10-04：当前区域等级过高 → 这里刷不到经验是确定的，强推"优先升级 + 搬家"。
  //   权重 4 高于 stalled 的 3：哪怕刚升过级、没到 stalled 阈值，也要让它离开平凡怪区去吃经验。
  if (currentOverleveled) {
    levelScore += 4;
    why.push("当前区域已等级过高、经验几乎喂不动，本阶段必须优先升级、搬到适配区刷级");
  }
  // ⚠️ `Number(null) === 0` —— 等级未知时必须当 null，不能当成 0 级去算"还差几级解锁"。
  const lv = (level == null || level === "" || typeof level === "boolean") ? null : Number(level);
  const gap = nu && Number.isFinite(nu.gap)
    ? nu.gap
    : (nu && Number.isFinite(nu.recMin) && Number.isFinite(lv) ? nu.recMin - lv : null);
  if (gap != null && gap > 0 && gap <= 3) {
    levelScore += 3;
    why.push(`再升 ${gap} 级就解锁新地图「${nu.name}」`);
  } else if (gap != null && gap > 0 && gap <= 6) {
    levelScore += 1;
    why.push(`距解锁「${nu.name}」还差 ${gap} 级`);
  }

  // ---- 攒卡侧 ----
  if (effGain != null && Number.isFinite(effGain) && effGain <= 0) {
    cardScore += 2;
    why.push("卡牌效率最近没有增长（该去能掉新卡的区域攒一攒了）");
  }
  if (Number.isFinite(bagMsSince) && bagMsSince > 15 * 60000) {
    cardScore += 1;
    why.push(`已经 ${Math.round(bagMsSince / 60000)} 分钟没查看背包`);
  }

  // ---- RL 佐证（并列参考，不单独决定）----
  let rlHint = null;
  const q = rl && rl.Q ? rl.Q : null;
  const n = rl && rl.n ? rl.n : null;
  if (q && n) {
    const nf = Number(n.farm) || 0;
    const ne = Number(n.explore) || 0;
    const qf = Number(q.farm) || 0;
    const qe = Number(q.explore) || 0;
    if (nf + ne >= 2) {
      if (qe - qf > 0.5) rlHint = "强化学习实测：换区域探索攒卡的奖励更高";
      else if (qf - qe > 0.5) rlHint = "强化学习实测：原地刷级的奖励更高";
    }
  }

  let focus = "balanced";
  if (levelScore > cardScore) focus = "level";
  else if (cardScore > levelScore) focus = "cards";

  return {
    focus,
    label: FOCUS_LABEL[focus],
    reason: why.length ? why.join("；") : "没有明显偏向（升级与攒卡都还顺畅）",
    levelScore,
    cardScore,
    gap,
    rlHint,
  };
}

/**
 * 生成注入**决策模型**（planner）的「阶段目标」块，要求它在 plan.focus 里表态。
 * 等级缺失 → 仍给出块（focus 可基于停滞/效率判断），但不会编造等级相关数字。
 */
export function buildFocusBlock(input = {}) {
  const rec = recommendFocus(input);
  const bits = [];
  const lvKnown = input.level != null && input.level !== "" && Number.isFinite(Number(input.level));
  if (lvKnown) bits.push(`等级 ${input.level}`);
  if (input.stalled) bits.push(`已 ${Math.round((Number(input.sinceLevelUpMs) || 0) / 1000)} 秒未升级`);
  if (rec.gap != null && rec.gap > 0 && input.nextUnlock) bits.push(`距解锁「${input.nextUnlock.name}」还差 ${rec.gap} 级`);

  const L = [];
  L.push("【阶段目标：优先升级 还是 优先攒卡】—— 本计划**必须**在 focus 字段里表态：");
  L.push(`- 现状：${bits.length ? bits.join("；") : "（数据不足，按画面自行判断）"}。`);
  // ★ 2026-10-04：等级过高时**明确下令搬家**，与 zones.buildZoneBlock 的"立刻离开去经验最多的区"呼应。
  if (input.currentOverleveled) {
    L.push("- ⚠️ 你当前**等级过高、在这片几乎刷不到经验**：本阶段 focus 必须选 \"level\"，"
      + "且 target 必须指向适配区（见【地图/区域】块里加粗的「首选冲级区」），别在平凡怪区磨蹭。");
  }
  L.push(`- 建议倾向：**${rec.label}** —— ${rec.reason}${rec.rlHint ? `；${rec.rlHint}` : ""}。`);
  L.push('- focus 填 "level"（优先升级：去经验多、等级适配的区域，尽快升级早点解锁新地图）/'
    + ' "cards"（优先攒卡：去能掉你想要的那张卡的区域，哪怕升级慢一点）/ "balanced"（两者兼顾）。');
  L.push("- 这个选择决定 target（去哪）与 collect（优先捡什么）的取舍 —— 把理由写进 target.desc。");
  return L.join("\n");
}
