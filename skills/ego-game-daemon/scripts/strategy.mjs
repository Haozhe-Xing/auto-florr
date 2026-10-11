// ego-game-daemon / strategy.mjs —— 把"经验"变成"现在该换打法了"。
//
// 为什么需要这一层
// ----------------
// knowledge.mjs 只是把结论**告诉**模型（"你在死之前只能撑 3 分 6 秒"）。
// 但"知道基线"不等于"会改" —— 实测里模型会一直照着同一种打法打到底，
// 哪怕已经明显停滞。所以这里做一个显式的、可观测的**策略状态机**：
//   检测到停滞/频繁死亡 → 切到另一种打法 → 用具体到动作的指令覆盖默认行为。
//
// 四个模式，每个都必须落到**这一层能控制的动作**上（aim / hold / 撤退倾向）——
// 写"要更谨慎"这种话没用，模型不知道该往哪走；写"看到工蚁就绕开、不要贴上去"才有用。
//
// 这个文件全是纯函数，不碰浏览器、不碰文件：策略判错会让整局跑偏，
// 必须能脱离真实环境单测。

import { rlBiasMode } from "./rl.mjs";   // 强化学习偏置（安全钉死：只动 farm，不碰安全模式）

export const MODES = ["farm", "explore", "cautious", "rebuild"];

export const MODE_LABEL = {
  farm: "正常刷怪",
  explore: "换区域探索",
  cautious: "保守求生",
  rebuild: "刚复活重建",
};

/**
 * 从经验库里取"升到 level 级通常要多久"当基线。
 * 取**最接近的已知等级**而不是严格相等：经验库里可能只有"升到 3 级"和"升到 5 级"的样本，
 * 现在 4 级时严格匹配会取不到，白丢基线。
 */
export function baselineLevelMs(summary, level) {
  const speeds = summary?.levelSpeed || {};
  const keys = Object.keys(speeds).map(Number).filter((n) => Number.isFinite(n));
  if (!keys.length || !Number.isFinite(level)) return null;
  let best = null;
  let bestDist = Infinity;
  for (const k of keys) {
    const d = Math.abs(k - level);
    if (d < bestDist) { bestDist = d; best = k; }
  }
  const v = speeds[best];
  // 样本太少的基线不能拿来判断"停滞"，否则会一直误报
  return v && v.n >= 2 && Number.isFinite(v.medianMs) ? { level: best, ms: v.medianMs, n: v.n } : null;
}

/**
 * 「升一级大约要多久」的**代表值**，供 rl.deathGamma 折算死亡的时间口径。
 *
 * 为什么不直接用上面的 baselineLevelMs：那个函数是给**停滞判定**用的，要求"就近等级 +
 * 样本够（n>=2）"。折算死亡代价不需要这么精确 —— 任何等级段的一级时长都是**数量级**
 * 正确的时间基准。实测踩到过：等级 27 在经验库里只有 1 个样本（n=1），baselineLevelMs
 * 因此返回 null，γ 被兜底成 1 —— 而 γ=1 恰恰等于"死亡 ≈ 丢一级"那条被推翻的旧假设。
 * 于是这里在就近取不到时，退到**按样本量加权的所有合格等级段的中位数**。
 * 纯函数、可单测。
 */
export function representativeLevelMs(summary) {
  const speeds = summary?.levelSpeed || {};
  const rows = Object.entries(speeds)
    .map(([k, v]) => ({ level: Number(k), n: Number(v?.n) || 0, ms: Number(v?.medianMs) }))
    .filter((r) => Number.isFinite(r.level) && Number.isFinite(r.ms) && r.ms > 0 && r.n >= 2)
    .sort((a, b) => a.ms - b.ms);
  if (!rows.length) return null;
  const total = rows.reduce((s, r) => s + r.n, 0);
  let acc = 0;
  for (const r of rows) { acc += r.n; if (acc * 2 >= total) return r.ms; }
  return rows[rows.length - 1].ms;
}

/**
 * 决定当前该用哪种打法。
 *
 * @param state {
 *   now, lifeMs,            // 本条命已经活了多久
 *   level, levelStart,      // 当前等级 / 本条命起始等级
 *   sinceLevelUpMs,         // 距上次升级过了多久（null = 本条命还没升过）
 *   recentDeaths,           // 最近 windowMs 内的死亡次数
 *   activeMode, modeSince,  // 当前模式及其生效时刻（用于滞回）
 *   survivingMs             // 已连续存活时长（观察用）
 * }
 * @param summary knowledge.summarize() 的结果
 * @param opts {
 *   stallFactor,     // 超过基线的几倍算停滞（默认 1.6）
 *   stallFloorMs,    // 没有基线时的绝对停滞阈值（默认 5 分钟）
 *   deathWindowMs,   // "近期死亡"的观察窗（默认 10 分钟）
 *   deathThreshold,  // 窗口内死几次算频繁（默认 2）
 *   rebuildMs,       // 复活后多少毫秒内算"重建期"（默认 25 秒）
 *   minDwellMs,      // 最短驻留时间，防止模式来回抖（默认 90 秒）
 * }
 */
export function decideStrategy(state, summary, opts = {}, rl = null) {
  const {
    stallFactor = 1.6,
    stallFloorMs = 300000,
    deathWindowMs = 600000,
    deathThreshold = 2,
    rebuildMs = 25000,
    minDwellMs = 90000,
  } = opts;

  const now = Number(state?.now) || 0;
  const lifeMs = Number(state?.lifeMs) || 0;
  const recentDeaths = Number(state?.recentDeaths) || 0;
  const activeMode = MODES.includes(state?.activeMode) ? state.activeMode : null;
  const modeSince = Number(state?.modeSince) || 0;

  const base = baselineLevelMs(summary, state?.level);
  const stallLimit = base ? Math.round(base.ms * stallFactor) : stallFloorMs;
  const stalled = Number.isFinite(state?.sinceLevelUpMs) && state.sinceLevelUpMs > stallLimit;

  // 判定优先级：**安全 > 效率**。刚复活还硬冲只会连死，所以 rebuild/cautious 压过 explore。
  let mode = "farm";
  let reason = "正常刷怪，保持主动出击";

  if (state?.imminentDanger) {
    // 秒级危险：模型刚报"接下来几秒内很可能死" —— 比"刚复活"还急，直接压到最高优先级。
    // 选 cautious 而不是新增模式：cautious 已在下面的 urgent 里，能自动绕过滞回。
    mode = "cautious";
    reason = "模型报告即将死亡（危险度超阈值），立即转保守求生";
  } else if (lifeMs > 0 && lifeMs < rebuildMs) {
    mode = "rebuild";
    reason = `刚复活 ${Math.round(lifeMs / 1000)} 秒，还在往刷怪区归位`
      + `（复活的代价是归位时间、不是等级：实测死亡不掉等级、PVE 也不掉花瓣）`;
  } else if (recentDeaths >= deathThreshold) {
    mode = "cautious";
    reason = `最近 ${Math.round(deathWindowMs / 60000)} 分钟内死了 ${recentDeaths} 次`
      + `（死本身不掉等级，但每次要白停约 46 秒：结算+复活+走回刷怪区）`;
  } else if (stalled) {
    mode = "explore";
    reason = base
      ? `已经 ${Math.round(state.sinceLevelUpMs / 1000)} 秒没升级，超过"升到 ${base.level} 级通常 ${Math.round(base.ms / 1000)} 秒"的 ${stallFactor} 倍`
      : `已经 ${Math.round(state.sinceLevelUpMs / 1000)} 秒没升级，明显停滞`;
  }

  // 滞回：除非新判定是"更紧急"的（rebuild/cautious），否则不打断刚生效的模式。
  // 不加这个会出现"explore→farm→explore"每一步都在抖，指令互相打架。

  // —— 强化学习偏置（安全钉死）——
  // 仅当策略层没触发任何安全/停滞条件（mode 仍是 farm 默认）时，才用 Bandit 的 chooseMode
  // 结果在 farm↔explore 间择优覆盖；cautious/rebuild/imminentDanger/stall 一律不动（保命优先）。
  // rl 为 null / 样本不足（enough=false）/ 非 explore 建议 → 保持原启发式。
  const biased = rlBiasMode(mode, rl);
  if (biased !== mode) {
    mode = biased;
    reason = `强化学习（Bandit）：「${MODE_LABEL[mode]}」累计奖励更高，提前切换打法`;
  }

  const urgent = mode === "rebuild" || mode === "cautious";
  const tooSoon = activeMode && now - modeSince < minDwellMs;
  let switched = false;
  if (activeMode && mode !== activeMode) {
    if (tooSoon && !urgent) {
      mode = activeMode;                       // 保持
      reason = `保持「${MODE_LABEL[activeMode]}」（切换太频繁，等满 ${Math.round(minDwellMs / 1000)} 秒再评估）`;
    } else {
      switched = true;
    }
  } else if (activeMode === mode) {
    reason = `继续「${MODE_LABEL[mode]}」`;
  } else {
    switched = true;   // 首次进入
  }

  // directivesFor 每次返回新数组，unshift 不会污染共享状态
  const directives = directivesFor(mode, summary);
  if (state?.imminentDanger) {
    directives.unshift(
      "**紧急：模型判断你接下来几秒内很可能死亡 —— 立刻朝远离威胁的方向撤离、停止攻击（hold=0），先活下来再说。**"
    );
  }

  return {
    mode,
    label: MODE_LABEL[mode],
    reason,
    switched,
    stalled,
    stallLimitMs: stallLimit,
    baseline: base,
    directives,
  };
}

/**
 * 把模式翻译成**能直接照做的动作指令**。
 *
 * 两条硬要求：
 *  ① 每条都得落到 aim/hold 这类本层真的能执行的动作上，不能只写情绪（"谨慎一点"）；
 *  ② 要带上**这个玩家自己的头号威胁**，否则跟通用攻略没区别 —— 那正是本层存在的意义。
 */
export function directivesFor(mode, summary) {
  const top = summary?.topCause;
  // 只放"敌人名 + 为什么"，不要自带连接词 —— 各条模板的句式不同，
  // 在模板里硬拼"尤其是..."会拼出"如果前方是尤其是「工蚁」"这种病句。
  const topPhrase = top ? `「${top}」（你的头号死因）` : "";

  switch (mode) {
    case "rebuild":
      return [
        "刚复活在出生点：**等级和花瓣都没有损失**（实测死亡不掉等级、PVE 也不掉花瓣），"
          + "丢掉的是位置 —— 出生点通常离刷怪区很远。",
        "这一阶段的目标只有一个：**把位置补回来**。朝上一条命在打的方向持续移动，尽快回到怪群里。",
        `路上遇到${topPhrase || "任何敌人"}照样按住左键打，不要为了\"稳妥\"空跑到目的地 —— 空跑就是白停。`,
      ];
    case "cautious":
      return [
        `最近死得太频繁了。死本身不掉等级，但每次死亡要白停约 46 秒（结算+点继续+载回对局+走回刷怪区），`
          + "这么死下去等于一直在原地踏步。",
        "所以问题不是\"等级会归零\"，而是**当前的打法跟这片区域不匹配**："
          + "只打落单、且等级不高于自己的敌人，把死亡频率压下来。",
        `看到${topPhrase || "强敌"}直接绕开，不要试探、不要"打一下看看"。`,
        "血条降到一半以下就边退边打；但退到怪少的地方要**继续打**，不要一路退出这片区域"
          + "（退出去重找怪，又是一次 46 秒量级的浪费）。",
      ];
    case "explore":
      return [
        "当前这片区域的收益已经停滞了（很久没升级）—— **继续待在这里只会浪费时间**。",
        "选一个方向**持续长距离移动**（aim 一直指向同一个方向，不要每步改来改去）去找新区域。",
        "路上遇到能打的怪照样按住左键打，但**不要停下来磨同一片区域**。",
        topPhrase
          ? `前方如果是${topPhrase}的地盘，换一个方向绕过去。`
          : "前方如果敌人明显太强，换一个方向绕过去。",
      ];
    default:
      return [
        "保持主动出击：看到能打的敌人就按住左键，不要原地待机。",
        "没有近处敌人时，朝敌人密集或未探索的区域移动去找。",
      ];
  }
}

/**
 * 把策略结果拼成注入提示词的文本块。
 * 必须写明"冲突时听这个" —— 否则策略指令会和上面一大段通用策略并列，
 * 模型很可能按通用策略走，状态机就白切了。
 */
export function buildStrategyBlock(result) {
  if (!result?.mode) return "";
  const L = [];
  L.push(`【当前打法：${result.label}】`);
  L.push(`（这样定的原因：${result.reason}）`);
  L.push("这一阶段请按下面这几条来做：");
  for (const d of result.directives) L.push(`- ${d}`);
  L.push("**这几条优先于上面的通用策略**；两者冲突时按这里的来。");
  return L.join("\n");
}

// ---------------------------------------------------------------- 卡组提醒

/**
 * 提醒 RSI 主动审视并调整卡组（装备）。
 *
 * ⚠️ **只是一条提示词里的提醒，永远不改变模式、不碰任何安全语义**：
 * 真正换卡组的动作仍由 daemon 的 autoEquip（cfg.loadout）按 loadoutEveryMs 周期性执行。
 * 这里负责在「模型最容易忽略」的时机点一句，让决策模型把「背包里有没有更好的卡」纳入考量。
 *
 * 触发条件（任一即提醒，避免每步刷屏）：
 *   · 刚进入新区域（mode==="explore"）→ 新区的威胁谱可能不同，卡组该跟着换；
 *   · 距上次自动换装已接近一个周期（now − lastLoadoutAt ≥ deckReviewRemindMs）
 *     → 提醒「这段时间捡到的更强花瓣该换上了」。
 * 其余时候不提醒（保持提示词精简）。
 *
 * @returns {string|null} 提醒文案；不触发时返回 null（调用方据此决定是否拼进提示词）。
 */
export function deckReviewReminder({
  mode, now, lastLoadoutAt,
  loadoutEveryMs = 240000, deckReviewRemindMs = null,
} = {}) {
  // 进入新区域：威胁谱可能变了，卡组该适配新区（如高爆发区优先保命卡）
  if (mode === "explore") {
    return "**卡组提醒**：你刚进入新区域，威胁谱可能和之前不同 —— 主动审视卡组是否适配本区"
      + "（高爆发怪/玩家多的区，优先保证 1~2 张保命/治疗卡），别一直用同一副配置。";
  }
  // 距上次自动换装已接近一个周期：提醒把这段时间捡到的更强花瓣换上
  const remindMs = Number.isFinite(deckReviewRemindMs) && deckReviewRemindMs > 0
    ? deckReviewRemindMs
    : Math.round((Number.isFinite(loadoutEveryMs) && loadoutEveryMs > 0 ? loadoutEveryMs : 240000) * 0.75);
  const since = Number.isFinite(lastLoadoutAt) && lastLoadoutAt > 0 && Number.isFinite(now)
    ? now - lastLoadoutAt : Infinity;
  if (since >= remindMs) {
    return "**卡组提醒**：距上次自动换装已接近一个周期，如果这段时间捡到了明显更强的花瓣"
      + "（更高稀有度、或更克当前威胁），主动换上，别一直用旧卡组。";
  }
  return null;
}

// ---------------------------------------------------------------- 策略成效评估

/**
 * 统计"每种打法各自的效果如何"——这让策略本身也能从经验里学，而不只是我拍脑袋定的。
 * 样本不足的策略不给结论（同 deriveLessons 的原则）。
 */
export function strategyEffectiveness(records = [], opts = {}) {
  const minSamples = opts.minSamples ?? 3;
  const byMode = {};
  for (const r of records) {
    if (r?.kind !== "life" || !r.strategy) continue;
    const m = r.strategy;
    byMode[m] = byMode[m] || { n: 0, lived: [], gains: [], deaths: 0 };
    byMode[m].n += 1;
    if (Number.isFinite(r.livedMs)) byMode[m].lived.push(r.livedMs);
    if (Number.isFinite(r.level) && Number.isFinite(r.levelStart)) byMode[m].gains.push(r.level - r.levelStart);
    if (!r.survived) byMode[m].deaths += 1;
  }
  const med = (xs) => {
    if (!xs.length) return null;
    const a = [...xs].sort((x, y) => x - y);
    const h = Math.floor(a.length / 2);
    return a.length % 2 ? a[h] : Math.round((a[h - 1] + a[h]) / 2);
  };
  const out = {};
  for (const [m, v] of Object.entries(byMode)) {
    out[m] = {
      n: v.n,
      deaths: v.deaths,
      medianLivedMs: med(v.lived),
      avgLevelGain: v.gains.length ? Number((v.gains.reduce((s, x) => s + x, 0) / v.gains.length).toFixed(2)) : null,
      enough: v.n >= minSamples,
    };
  }
  return out;
}

/** 把策略成效变成一句可注入的话。只有样本够的才说。 */
export function describeEffectiveness(eff) {
  const usable = Object.entries(eff || {}).filter(([, v]) => v.enough);
  if (usable.length < 2) return null;   // 只有一种打法有数据时，比较没有意义
  const ranked = usable
    .filter(([, v]) => Number.isFinite(v.medianLivedMs))
    .sort((a, b) => b[1].medianLivedMs - a[1].medianLivedMs);
  if (ranked.length < 2) return null;
  const [bestMode, best] = ranked[0];
  const [worstMode, worst] = ranked[ranked.length - 1];
  if (best.medianLivedMs <= worst.medianLivedMs * 1.15) return null;  // 差距不显著就别误导
  return `实测：「${MODE_LABEL[bestMode] || bestMode}」平均能撑 ${Math.round(best.medianLivedMs / 1000)} 秒，`
    + `比「${MODE_LABEL[worstMode] || worstMode}」的 ${Math.round(worst.medianLivedMs / 1000)} 秒明显更好，`
    + `倾向多用前者。`;
}
