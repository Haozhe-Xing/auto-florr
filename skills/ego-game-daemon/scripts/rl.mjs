// ego-game-daemon / rl.mjs —— 定量强化学习层（奖励函数 + 安全钉死 Bandit）。
//
// 定位：把"等级提升"和"卡牌效率"这两个**定量信号**变成一条奖励，再用一个多臂 Bandit
// 去学"哪种打法（farm / explore）赚的奖励最多"，把结论注入决策提示词、并安全钉死地偏置策略。
//
// 为什么叫"安全钉死"：
//   · Bandit **只控制** farm ↔ explore 两个"收益型"模式；
//   · cautious / rebuild / imminentDanger（秒级危险）由策略层按"安全 > 效率"判定，Bandit 永远碰不到；
//   · 沿用 strategy.mjs 现有不变量：保命优先于效率。本文件不引入任何会牺牲生存的学习。
//
// 两条奖励信号（用户指定）：
//   · 等级提升（level gain）—— daemon 每命都跟踪，密度高；
//   · 卡牌效率（efficiency = Σ byRarity[r]·2^rank）—— 由 scanBagInventory 算好带进 bag_inventory 事件，密度低（~10min 扫一次）。
//
// 为**避免重复计奖**，两条信号走两条不重叠的计奖流：
//   · 等级/存活流（每命）：R_life = α·Δlevel − γ·died  —— 效率不进这里（效率不是每命可观测）；
//     γ 不是常数：它由 deathGamma() 按"死亡停机时长 ÷ 升一级时长"算出来（见下），
//     因为实测**死亡不掉等级、PVE 也不掉花瓣**，代价只有时间。
//   · 效率流（每次背包扫描）：R_scan = β·Δeff           —— 等级已在上条计过，这里只算效率增量。
//   两流都 updateQ 到同一张 Q 表 → Q 同时学了"升级快"和"攒稀有卡多"。
//
// 全部纯函数、不碰浏览器/文件，可离线单测（见 test-rl.mjs）。

/** 稀有度等级（用于 2^rank 几何加权）。
 *  ⚠️ 未知稀有度退到 99 —— 这是**排序用的哨兵值**（"排在所有已知稀有度之后"），
 *  **不是权重**。谁把它当权重去算 2^99，就会把整条效率信号放大 30 个数量级（见 weightOf）。 */
export const RARITY_RANK = {
  common: 0, unusual: 1, rare: 2, epic: 3, legendary: 4, mythic: 5, ultra: 6, super: 7,
};

/** 稀有度权重 = 2^rank（越稀有越"值钱"）。与 dashboard.py / gen_bag_table.py 同源口径。 */
export const RARITY_WEIGHT = {
  common: 1, unusual: 2, rare: 4, epic: 8, legendary: 16, mythic: 32, ultra: 64, super: 128,
};

/** 认不出的稀有度按**最低已知档**（普通 = 1）计，而不是 2^99。
 *
 *  2026-09-30 实测踩到的静默故障：真包 `byRarity = {"unknown":5318,"common":6080}`，
 *  而 weightOf 原来对未知稀有度返回 `2^rankOf() = 2^99 ≈ 6.34e29` —— 注释写"权重最低"，
 *  实际是**最高**（比 super 高 22 个数量级）。于是 efficiency = 5318×2^99 + 6080 ≈ **3.37e33**，
 *  `Δeff` 被撑成天文数字、`R_scan = β·Δeff` 彻底淹没等级流，Q 表变成噪声。
 *  取"最低已知档"是安全侧：认不出的花瓣按普通算（不会凭空放大），
 *  也不像取 0 那样——分类质量一波动就把半包花瓣从指标里抹掉、让 Δeff 不可比。 */
export const UNKNOWN_RARITY_WEIGHT = 1;

/** 稀有度 → rank（纯函数，**排序哨兵**语义：未知 = 99 = 排最后）。 */
export function rankOf(r) {
  return r in RARITY_RANK ? RARITY_RANK[r] : 99;
}

/** 稀有度 → 权重（缺失/认不出则退回 UNKNOWN_RARITY_WEIGHT，绝不用 2^99）。 */
export function weightOf(r) {
  return r in RARITY_WEIGHT ? RARITY_WEIGHT[r] : UNKNOWN_RARITY_WEIGHT;
}

/**
 * 卡牌收集效率：数量 × 2^稀有度rank 的几何加权和。
 * 纯函数、可单测。**唯一真源**——petalstats.mjs 调它给 bag_inventory 事件算 efficiency。
 * @param {Object} byRarity 形如 { epic:45, rare:296, unusual:8896, common:12442 }
 */
export function efficiencyOf(byRarity = {}) {
  let e = 0;
  for (const r of Object.keys(byRarity)) {
    const n = Number(byRarity[r]) || 0;
    if (n > 0) e += n * weightOf(r);
  }
  return e;
}

// ---------------------------------------------------------------- 效率流的量纲对齐
//
// 问题（2026-10-01 全量事件复核，n=2043 轮）：
//   两条奖励流写在同一个 Q 表里，但**量纲不同**：
//     · life 流：R = α·Δlevel − γ·死亡，Δlevel 是"级"；实测 23 条事件 reward 中位 −0.046、p90 +4.5。
//     · scan 流：R = β·Δeff，Δeff 是"加权花瓣数"；实测 4 条事件为 +11 / +88 / +114。
//   β=1 时 scan 单次观测比 life 大 1~2 个数量级 → 少数几次扫描就能把 Q 拖走：
//   实测 rl.json 里 Q.farm=18.99 / Q.explore=17.96，而典型奖励只有 O(1) —— Q 被判成"奖励 20 分"，
//   这条数字还会被 describeReward 拼进决策提示词，等于拿被污染的读数去误导模型。
//
//   更糟的是**一次离群读数直接落进 Q 表**：3.371e33（weightOf 那个 2^99 bug 的产物）产生
//   reward = −3.371e33 → Q.cautious = −6.74e32，此后一直是 −2.76e32。
//   所以这里要解决的是两件事：**量纲对齐**（除以参考尺度）和**离群拒绝**（物理上不可能就不采信）。
//
// 参考尺度怎么来的：不用拍的常数，用实测。相邻两次背包扫描的 Δeff 实测为 11 / 88 / 114
// （中位量级 10²），取 100 作为"1 个等级当量"的换算尺度 —— 典型一次扫描 ≈ +1 级，与
// 一条命的 Δlevel（中位 0、p90 数级）同量级，两条流才可比。这是**量级对齐**，不是物理常数。

/** Δeff → 级当量的参考尺度（实测相邻扫描 |Δeff| 中位量级 10²）。 */
export const EFF_SCALE_DEFAULT = 100;

/** 单次扫描归一后的绝对值上限（级当量）。防止任何单点观测主导 Q。 */
export const EFF_LEVELS_MAX = 10;

/** 单次扫描 Δeff 的物理上限：超过就判为**读数异常**，不采信。
 *  实测最大 114；本阈值留 ~40× 余量。带上限是为了挡住 3.37e33 那类量级爆炸 ——
 *  注意**只钳制不做拒绝**是不够的：把一个 3.37e33 钳到 +10 等于凭空注入一次满分奖励。 */
export const EFF_DELTA_MAX = 5000;

/** Q 表健康量级上限：|Q| 超过它就说明被离群事件污染过（正常奖励是 O(1)）。 */
export const Q_ABS_MAX = 50;

/** Q 表口径版本。口径一变（如本次引入效率归一），旧 Q 与新 Q 不可比，必须重置。 */
export const RL_SCHEMA = 2;

/** 把 Δeff 归一成"级当量"并钳制。纯函数。 */
export function effToLevels(deltaEff, { scale = EFF_SCALE_DEFAULT, maxAbs = EFF_LEVELS_MAX } = {}) {
  const g = Number(deltaEff) || 0;
  const s = Number.isFinite(scale) && scale > 0 ? scale : EFF_SCALE_DEFAULT;
  const cap = Number.isFinite(maxAbs) && maxAbs > 0 ? maxAbs : EFF_LEVELS_MAX;
  const v = g / s;
  return Math.max(-cap, Math.min(cap, v));
}

/** Δeff 是否落在物理可能范围内（否则是读数异常，整条观测丢弃）。纯函数。 */
export function effDeltaOk(deltaEff, { max = EFF_DELTA_MAX } = {}) {
  const g = Number(deltaEff);
  if (!Number.isFinite(g)) return false;
  const cap = Number.isFinite(max) && max > 0 ? max : EFF_DELTA_MAX;
  return Math.abs(g) <= cap;
}

/**
 * 清洗被离群事件污染的 Q 表：把 |Q| > qAbsMax 的臂归零，其余保留。纯函数。
 * 用于把线上那份 `Q.cautious = −2.76e32` 的 rl.json 洗回来 —— 只丢被污染的那一臂，
 * 不牵连健康的臂；但**返回被丢弃的臂名**，便于落盘留痕、事后可复算。
 */
export function sanitizeQ(state, { qAbsMax = Q_ABS_MAX } = {}) {
  const Q = { ...(state?.Q || {}) };
  const n = { ...(state?.n || {}) };
  const cap = Number.isFinite(qAbsMax) && qAbsMax > 0 ? qAbsMax : Q_ABS_MAX;
  const dropped = [];
  for (const m of Object.keys(Q)) {
    const v = Number(Q[m]);
    if (!Number.isFinite(v) || Math.abs(v) > cap) { dropped.push(m); Q[m] = 0; }
  }
  return { Q, n, dropped };
}

// ---------------------------------------------------------------- 死亡代价（时间口径）
//
// 背景（2026-09-30 实测，推翻了一条写死在提示词里的错误前提）：
//   提示词 policy 里原来写着"死亡会把等级和花瓣清零"，据此把 γ 定成 4（死一次 ≈ −4 级）。
//   实测两条都不成立：
//     · 等级：2000 条命里 99 次"死亡 → 下一条命首次读到的等级"，比值中位数 = 1.000，
//             48/99 完全相同；连续死 4 次的那几局等级一直是 26/26/26/26。等级**不掉**。
//     · 花瓣：官方 Wiki（Flower 页）"dropping no petals upon death in PVE" —— PVE **不掉**花瓣。
//   死亡的真实代价只有**时间**：结算页检测 + 点「继续」+ 载回对局 + 走回刷怪区。
//   实测 death → 下一条 life_start 的间隔：n=15，min 43s / 中位 46s / p90 84s / max 131s。
//
// 所以 γ 不应该是常数，而要**按失去的时间折算**（这也是 docs/florr-rl-self-improvement.md §3.2
// 早就写下的要求："死亡惩罚要按失去的经验/时间折算，而不是一个固定常数 —— 否则高级别时会过度保守"）。

/** 死亡停机时长默认值（毫秒）。取 60s = 实测中位 46s + 一段归位走位成本。 */
export const DEATH_DOWNTIME_MS_DEFAULT = 60000;

/** γ 上限：死一次最多折算成"少刷一级"，防止极端参数把死亡项放大回主导地位。 */
export const DEATH_GAMMA_MAX = 1;

/** 拿不到"升一级要多久"时的兜底 γ。宁可用一个温和常数，也不要用 4 那种量级。 */
export const DEATH_GAMMA_FALLBACK = 1;

/** 旧默认值（γ=4）。保留成常量只为让回归测试能显式引用它、说明"这是被推翻的那个值"。 */
export const DEATH_GAMMA_LEGACY = 4;

/**
 * 把死亡惩罚折算成**与 Δlevel 同单位**的系数：
 *
 *     γ = 死亡停机时长 / 该等级升一级的中位时长
 *
 * 于是 `γ·deaths` 与 `α·Δlevel` 单位一致（都是"级"）：死一次 ≈ 少刷 γ 级的进度。
 * 等级越高、升一级越慢 → γ 越小 —— 这正是"高级别不该过度保守"的数学表达。
 * 纯函数、可单测。
 *
 * @param {{downtimeMs?:number, levelMs?:?number, max?:number}} o
 */
export function deathGamma({ downtimeMs = DEATH_DOWNTIME_MS_DEFAULT, levelMs = null, max = DEATH_GAMMA_MAX } = {}) {
  const d = Number(downtimeMs);
  const l = Number(levelMs);
  if (!Number.isFinite(d) || d < 0) return DEATH_GAMMA_FALLBACK;
  if (!Number.isFinite(l) || l <= 0) return DEATH_GAMMA_FALLBACK;   // 没有基线时不敢折算
  const g = d / l;
  const cap = Number.isFinite(max) && max >= 0 ? max : DEATH_GAMMA_MAX;
  return Math.min(g, cap);
}

/**
 * 单窗口/单命奖励。纯函数、可单测。
 *
 * γ 默认取 DEATH_GAMMA_FALLBACK(=1)，**不再是旧的 4**：
 * 旧值假设"死亡清零等级+花瓣"，实测不成立（见上面 deathGamma 的注释）。
 * 真正该用的是 `deathGamma({ levelMs })` 算出来的时间口径 γ，由 daemon 按当局等级速度传入。
 *
 * effGain 在这里**先归一成级当量再乘 β**（见 effToLevels 的注释）：β=1 的语义是
 * "一次典型扫描攒的卡 ≈ 1 级"，与 α·Δlevel 同量纲。传 `effScale` 可覆盖换算尺度。
 *
 * @param {{levelGain?:number, effGain?:number, deaths?:number}} d
 * @param {{alpha?:number, beta?:number, gamma?:number, effScale?:number, effMaxAbs?:number}} w
 */
export function lifeReward({ levelGain = 0, effGain = 0, deaths = 0 } = {}, w = {}) {
  const alpha = Number.isFinite(w.alpha) ? w.alpha : 1;
  const beta = Number.isFinite(w.beta) ? w.beta : 1;
  const gamma = Number.isFinite(w.gamma) ? w.gamma : DEATH_GAMMA_FALLBACK;
  const lg = Number(levelGain) || 0;
  const eg = effToLevels(effGain, { scale: w.effScale, maxAbs: w.effMaxAbs });
  const d = Number(deaths) || 0;
  return alpha * lg + beta * eg - gamma * d;
}

// ---------------------------------------------------------------- Bandit

/** Bandit 只控制这两个"收益型"模式；安全模式由策略层独占。 */
export const RL_MODES = ["farm", "explore"];

/** 中文标签（注入提示词用）。 */
export const RL_MODE_LABEL = { farm: "正常刷怪", explore: "换区域探索" };

/** 初始化 Q 表与样本计数。 */
export function initQ(modes = RL_MODES) {
  const Q = {}, n = {};
  for (const m of modes) { Q[m] = 0; n[m] = 0; }
  return { Q, n, schema: RL_SCHEMA };
}

/**
 * 载入持久化 Q 表时的口径迁移/清洗。纯函数。
 *
 * 两种情况必须重置而不是"接着学"：
 *   · 口径变更（schema 不同）—— 旧 Q 与新 Q 不可比。本次引入效率归一就是这种情况：
 *     旧 Q 里 farm=18.99 / explore=17.96 是**未归一化**的 Δeff 撑出来的，继续 TD 更新会把这个
 *     错误量级当成"正常奖励水平"，而且它还会被拼进提示词去误导决策模型。
 *   · 空/损坏文件。
 * 其余情况只做离群清洗（丢被污染的单臂）。
 *
 * @returns {{state:Object, reset:boolean, reason:?string, dropped:string[]}}
 */
export function migrateQ(raw, { schema = RL_SCHEMA } = {}) {
  if (!raw || typeof raw !== "object" || !raw.Q || typeof raw.Q !== "object") {
    return { state: initQ(), reset: true, reason: "empty", dropped: [] };
  }
  if (raw.schema !== schema) {
    return { state: initQ(), reset: true, reason: "schema", dropped: Object.keys(raw.Q) };
  }
  const s = sanitizeQ(raw);
  const n = {};
  for (const m of Object.keys(s.Q)) n[m] = Number.isFinite(Number(s.n[m])) ? Number(s.n[m]) : 0;
  // ⚠️ 必须把 schema 写回：否则新文件里没有 schema 字段 → 下一轮载入又判成"口径不同" → 每轮重置，
  //    学习成果被反复清零（这正是 test-rl 里那条断言抓到的 bug）。
  return { state: { Q: s.Q, n, schema }, reset: false, reason: s.dropped.length ? "sanitize" : null, dropped: s.dropped };
}

/** 判断一条奖励是否处在可信量级（用于拦住"拿污染读数去误导模型"）。纯函数。 */
export function rewardTrustworthy(v, { qAbsMax = Q_ABS_MAX } = {}) {
  const x = Number(v);
  return Number.isFinite(x) && Math.abs(x) <= qAbsMax;
}

/**
 * TD(0) 更新：Q[m] += lr·(R − Q[m])。纯函数：返回**新**状态，不修改入参。
 * @returns {{Q:Object, n:Object, schema:number}}
 */
export function updateQ(state, mode, reward, lr = 0.2) {
  const Q = { ...(state?.Q || {}) };
  const n = { ...(state?.n || {}) };
  if (!(mode in Q)) Q[mode] = 0;
  n[mode] = (n[mode] || 0) + 1;
  Q[mode] = (Q[mode] ?? 0) + lr * (reward - (Q[mode] ?? 0));
  return { Q, n, schema: Number.isFinite(state?.schema) ? state.schema : RL_SCHEMA };
}

/**
 * ε-greedy 选模式。纯函数（rng 可注入以便单测）。
 * @returns {{mode:?string, enough:boolean, best:?string, margin:number, explored:boolean}}
 *   enough=false（样本不足）→ mode=null，调用方退化为原启发式。
 */
export function chooseMode(state, opts = {}) {
  const Q = state?.Q || {};
  const n = state?.n || {};
  const modes = opts.modes || RL_MODES;
  const minN = opts.minN ?? 5;
  const eps = opts.eps ?? 0.15;
  const rng = opts.rng || Math.random;

  const enough = modes.every((m) => (n[m] || 0) >= minN);
  if (!enough) return { mode: null, enough: false, best: null, margin: 0, explored: false };

  let best = modes[0], bestV = -Infinity;
  for (const m of modes) {
    const v = Q[m] ?? 0;
    if (v > bestV) { bestV = v; best = m; }
  }
  const others = modes.filter((m) => m !== best);
  const explored = others.length > 0 && rng() < eps;
  const mode = explored ? others[Math.floor(rng() * others.length) % others.length] : best;

  const vals = modes.map((m) => Q[m] ?? 0).sort((a, b) => b - a);
  const margin = vals.length >= 2 ? vals[0] - vals[1] : 0;
  return { mode, enough: true, best, margin, explored };
}

/**
 * 把 Bandit 状态变成可注入提示词的一句话（仅在样本够 + 差距显著时说）。纯函数。
 * 明确写"仍以保命为第一优先"，避免模型把"奖励高"理解成"可以冒险"。
 */
export function describeReward(state, opts = {}) {
  const Q = state?.Q || {};
  const n = state?.n || {};
  const minN = opts.minN ?? 5;
  const modes = opts.modes || RL_MODES;
  const usable = modes.filter((m) => (n[m] || 0) >= minN);
  if (usable.length < 2) return null;
  const ranked = [...usable].sort((a, b) => (Q[b] ?? 0) - (Q[a] ?? 0));
  const [best, worst] = [ranked[0], ranked[ranked.length - 1]];
  const bv = Q[best] ?? 0, wv = Q[worst] ?? 0;
  // 量级不可信就闭嘴：Q 被离群事件污染时（|Q| 远超正常奖励量级），宁可不说，
  // 也不能把"平均奖励 22.2"这种被异常读数抬起来的数字拼进提示词去误导决策模型。
  if (!rewardTrustworthy(bv) || !rewardTrustworthy(wv)) return null;
  if (bv <= wv * 1.1) return null;  // 差距不显著就不误导
  return `强化学习实测：「${RL_MODE_LABEL[best] || best}」模式平均奖励 ${bv.toFixed(1)}，`
    + `明显高于「${RL_MODE_LABEL[worst] || worst}」的 ${wv.toFixed(1)}，倾向多用前者`
    + `（但保命仍是第一优先，危险时照常转保守）。`;
}

/**
 * 安全钉死地偏置策略模式：**只在策略层判定为 farm（默认、无安全/停滞触发）时**，
 * 才用 Bandit 的 chooseMode 结果在 farm↔explore 间覆盖。其它模式（explore/cautious/rebuild）
 * 一律保持策略层判定 —— Bandit 不碰安全。纯函数。
 * @param {string} strategyMode decideStrategy 算出的模式
 * @param {?{mode:?string, enough:boolean}} rlChoice chooseMode 的结果
 */
export function rlBiasMode(strategyMode, rlChoice) {
  if (!rlChoice || !rlChoice.enough || !rlChoice.mode) return strategyMode;
  if (strategyMode !== "farm") return strategyMode;   // 安全/停滞已触发 → 不动
  return rlChoice.mode;                               // "explore" 或 "farm"
}

/** 把一次奖励的各分量打包成事件载荷（observability，便于面板/回归断言）。 */
export function rewardEvent(kind, mode, reward, parts, qState, extra = {}) {
  return {
    event: "rl_reward",
    kind,                 // "life" | "scan"
    mode,
    reward: Number(reward.toFixed(3)),
    parts: {
      levelGain: parts.levelGain ?? 0,
      effGain: parts.effGain ?? 0,                                          // 原始 Δeff（可复算）
      effGainNorm: Number(effToLevels(parts.effGain ?? 0).toFixed(3)),      // 归一后的级当量
      deaths: parts.deaths ?? 0,
    },
    q: qState ? { ...qState.Q } : undefined,
    n: qState ? { ...qState.n } : undefined,
    ...extra,
  };
}
