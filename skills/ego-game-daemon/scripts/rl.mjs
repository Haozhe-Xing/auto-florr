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

/** 单次扫描 Δeff 的**绝对**下限（基线为 0 / 还没有上一包可参照时用这个）。
 *  2026-10-01 定在 5000（实测最大 114，留 ~40× 余量），挡的是 3.37e33 那类量级爆炸。
 *  🔴🔴 2026-10-04 修：这个数**不能单独用**。它是拿"只翻 3 屏的部分扫描"标定的
 *    （那时 `complete:false`，整包没读完，Δeff 只有 11/88/114）。后来扫描改成整包读
 *    （`complete:true`），数字一包一包地往上长：实测 12368 → 42672（Δeff=+30304）、
 *    再 12380 → 35064（+22684）。这些**全是正当增量**，却一律撞死在 5000 这条线上 ⇒
 *    现场日志里 3 次 scan 观测 **100% 被拒**（`rl_scan_rejected` 3 条、`rl_reward kind=scan`
 *    0 条）⇒ scan 流的 Q 更新恒为 0 ⇒ RL 只有 life 流在爬，等于在学半套。
 *    ⇒ 门要跟着基线走（相对容差），另外单独留一个硬顶挡爆炸。 */
export const EFF_DELTA_MAX = 5000;

/** 相对容差：容差 = |上一次基线| × 本倍数。基线是整包加权花瓣总量（10⁴ 量级），
 *  一包之内再涨 4 倍已经是极端情况；实测最大正当增量是 2.45×（30304 / 12368）。
 *  取 4 是为"跨命/跨轮基线被重置"留余量，同时仍能挡住"凭空翻两个数量级"。 */
export const EFF_DELTA_RATIO = 4;

/** 防量级爆炸的硬顶：任何 |Δeff| 超过它都一定是读数出鬼了，不问基线多少一律拒。
 *  有了它，"基线一大就什么都能过"这个副作用就封死了 —— 3.37e33 那类值在这里出局，
 *  且它同时把 `max = EFF_DELTA_MAX` 那条绝对下限保护住：基线 0 时门仍是 EFF_DELTA_MAX。 */
export const EFF_DELTA_HARD_MAX = 1e6;

/** Q 表健康量级上限：|Q| 超过它就说明被离群事件污染过（正常奖励是 O(1)）。 */
export const Q_ABS_MAX = 50;

/** Q 表口径版本。口径一变（如本次引入效率归一），旧 Q 与新 Q 不可比，必须重置。 */
export const RL_SCHEMA = 3;

/**
 * 把 Δeff 归一成"级当量"并钳制。纯函数。
 *
 * 🔴🔴 2026-10-05：新增可选 `baseline` 做**相对归一**。整包读取（`complete:true`）后
 *   Δeff 实测 ~10⁴（12368→42672 一包涨 3 万），若仍用绝对尺度 `scale=100` 归一，每次都是
 *   129.5 级当量 → 永远打满 ±EFF_LEVELS_MAX(10) → 扫描奖励流 100% 饱和、从不计奖
 *   （现场 `rl_scan_saturated` 1 条、`rl_reward kind=scan` 0 条，是策略学习半条腿断的根因）。
 *   传 `baseline`（=上一次整包加权花瓣总量，10⁴ 量级）时改用 baseline 作分母：
 *   `级当量 = Δeff / baseline`，即"相对增长"，与整包读取体制同量纲、不随总存量膨胀。
 *   典型一次扫描涨 54%（12950/24068）→ 0.54 级当量，落在 ±10 内、正常计奖。
 *   不传 baseline（或 baseline≤0）→ 退化为原绝对尺度，旧调用方行为完全不变。
 */
export function effToLevels(deltaEff, { scale = EFF_SCALE_DEFAULT, maxAbs = EFF_LEVELS_MAX, baseline = null } = {}) {
  const g = Number(deltaEff) || 0;
  const s = Number.isFinite(scale) && scale > 0 ? scale : EFF_SCALE_DEFAULT;
  const denom = (Number.isFinite(Number(baseline)) && Number(baseline) > 0) ? Number(baseline) : s;
  const cap = Number.isFinite(maxAbs) && maxAbs > 0 ? maxAbs : EFF_LEVELS_MAX;
  const v = g / denom;
  return Math.max(-cap, Math.min(cap, v));
}

// ---------------------------------------------------------------- 经验流的量纲对齐
//
// 背景（2026-10-02 实测，这是"RSI 在学空气"的根因）：
//   life 流的奖励原来是 `α·Δlevel − γ·died`，而 **Δlevel 是整数级**。
//   实测 RSI 那条路卡在 28 级：一条命只涨 0.01~0.03 级（28 级升一级要 2600 经验，
//   实测速率只有 33~71 经验/小时 → 升一级要 **40~78 小时**）。于是
//     · Δlevel 恒为 0（`levelUps: []`、整轮 0 条 level_up 事件）；
//     · γ = 死亡停机 60s ÷ 52 小时 ≈ 0.0003，死亡项也几乎为 0；
//   → 每条命的 reward ≈ 0，两条臂的 Q 都是 0，**Bandit 什么都学不到**。
//
//   而经验条读数本身是好的：跨 1293 条 xp 事件、跨 29 个日志，pct 单调爬升
//   （0.158 → 0.316），连续可信。缺的只是"它从来没进过奖励函数"。
//
// 所以这里把**级内进度 Δpct** 接进来（不是绝对经验点数）：
//   · Δpct 天然是"级当量"，与 α·Δlevel **同量纲**，直接相加就是完整级当量
//     （`levels === levelGain + pctGain`，见 xp.mjs::xpDelta）；
//   · 用级当量而不是原始经验点数，是为了让"不同等级所需经验不同"这件事
//     自动被吃掉 —— 高等级涨 1% 值更多经验，但只值同样的 0.01 级，
//     奖励不会因为等级变高就自己变小（否则 Q 会随等级漂移，跨轮不可比）。
//
// ⚠️ 不是重复计奖：`levelGain` 是**整数级跳跃**（等级识别器给，离散但硬），
//    `xpGain` 是**级内小数进度**（像素条给，连续但软）。两者可信度不同，
//    分开计权才能在将来单独调（比如发现像素条飘了，就把 alphaXp 调小）。

/** 单条命的级内进度钳制上限（级当量）。Δpct 本身就在 ±1 内，这里是防御性上限。 */
export const XP_LEVELS_MAX = 1;

/** 把级内进度钳到 ±XP_LEVELS_MAX。纯函数。 */
export function clampXpLevels(gain, { maxAbs = XP_LEVELS_MAX } = {}) {
  const g = Number(gain) || 0;
  const cap = Number.isFinite(maxAbs) && maxAbs > 0 ? maxAbs : XP_LEVELS_MAX;
  return Math.max(-cap, Math.min(cap, g));
}

/**
 * Δeff 是否落在物理可能范围内（否则是读数异常，整条观测丢弃）。纯函数。
 *
 * 门由三段组成，**都是下限**，取最大值生效：
 *   ① 硬顶 `hardMax`  —— 任何超过它就是读数出鬼，不问基线（挡 3.37e33 / 1e9 那类）；
 *   ② 相对容差        —— |基线| × EFF_DELTA_RATIO（整包扫描时代的主门，见 EFF_DELTA_MAX 的注释）；
 *   ③ 绝对下限 `max`  —— 基线是 0 / NaN 时兜底（首包、基线刚被重置）。
 * 传 `baseline: null` 就退化成旧行为（只看 ③），老调用方不受影响。
 */
export function effDeltaOk(deltaEff, {
  max = EFF_DELTA_MAX, ratio = EFF_DELTA_RATIO, baseline = null, hardMax = EFF_DELTA_HARD_MAX,
} = {}) {
  const g = Number(deltaEff);
  if (!Number.isFinite(g)) return false;
  const hard = Number.isFinite(hardMax) && hardMax > 0 ? hardMax : EFF_DELTA_HARD_MAX;
  if (Math.abs(g) > hard) return false;
  const cap = Number.isFinite(max) && max > 0 ? max : EFF_DELTA_MAX;
  const r = Number.isFinite(ratio) && ratio > 0 ? ratio : EFF_DELTA_RATIO;
  const b = Number(baseline);
  const rel = Number.isFinite(b) && Math.abs(b) > 0 ? Math.abs(b) * r : 0;
  return Math.abs(g) <= Math.max(cap, rel);
}

/**
 * `effDeltaOk` 的诊断版：返回 `{ ok, limit, gate }`。
 * `gate` 说明这次是被**哪一道门**拦下的 —— hard / relative / absolute，日志与面板据此分诊：
 *   hard      = 撞硬顶（读数出鬼，基线再大也不放行）；
 *   relative  = 超出「|基线| × EFF_DELTA_RATIO」（整包扫描时代的正常拒绝路径）；
 *   absolute  = 基线不可用（0 / NaN / null），退回到 EFF_DELTA_MAX。
 * 过去只报一个 `limit: 5000`，看不出是基线没传、还是这一包真的长得离谱。
 */
/**
 * Δeff 归一后是否已经**饱和**（打满 EFF_LEVELS_MAX 上/下限）。纯函数。
 * 与 effToLevels 用同一分母（baseline 优先、否则绝对尺度），判据才一致：
 * 整包读取下"相对增长"才是可比信号，54% 增长不该判饱和，只有异常暴涨才该拦。
 */
export function effDeltaSaturated(deltaEff, { scale = EFF_SCALE_DEFAULT, maxAbs = EFF_LEVELS_MAX, baseline = null } = {}) {
  return Math.abs(effToLevels(deltaEff, { scale, maxAbs, baseline })) >= maxAbs;
}

export function effDeltaCheck(deltaEff, opts = {}) {
  const g = Number(deltaEff);
  if (!Number.isFinite(g)) return { ok: false, limit: 0, gate: "nan" };
  const hard = Number.isFinite(opts.hardMax) && opts.hardMax > 0 ? opts.hardMax : EFF_DELTA_HARD_MAX;
  if (Math.abs(g) > hard) return { ok: false, limit: hard, gate: "hard" };
  const cap = Number.isFinite(opts.max) && opts.max > 0 ? opts.max : EFF_DELTA_MAX;
  const r = Number.isFinite(opts.ratio) && opts.ratio > 0 ? opts.ratio : EFF_DELTA_RATIO;
  const b = Number(opts.baseline);
  const rel = Number.isFinite(b) && Math.abs(b) > 0 ? Math.abs(b) * r : 0;
  const limit = Math.max(cap, rel);
  const gate = rel > cap ? "relative" : "absolute";
  return { ok: Math.abs(g) <= limit, limit, gate };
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

/**
 * 定点清污：把**指定一臂**的 Q 归零（n 保留，其它臂一动不动）。纯函数。
 *
 * 🔴 `sanitizeQ` 抓不到这一类污染 —— 它的闸是 `|Q| > Q_ABS_MAX(50)`，专治 3.37e33 那种
 *    量级爆炸。而饱和观测造成的污染**量级是正常的**（现场：一次 `reward:-10` 把
 *    `Q.farm` 从 0.722 一次打成 −1.422，绝对值 1.4 远在 50 以内），只是**方向是假的**。
 *    根因（饱和观测不许再进 Q）已经堵住，但已经写进去的那个值还在盘上、也还在 daemon
 *    的内存_state 里 ⇒ 这条臂会一直被低估，而且 `sanitizeQ` 永远洗不掉它。
 *
 * 所以：只重置这一臂、且**必须显式传臂名**（不接受"顺手全清"—— 那等于把 RL 打回初值，
 * 一个月的学习成果作废，属于另一种事故）。`n` 不清，学习历史还在。
 *
 * @returns {{Q:Object, n:Object, changed:boolean, prev:number|null, arm:string}}
 */
export function resetArm(state, arm, { qAbsMax = Q_ABS_MAX } = {}) {
  const Q = { ...(state?.Q || {}) };
  const n = { ...(state?.n || {}) };
  if (!(arm in Q)) return { Q, n, changed: false, prev: null, arm: arm };
  const prev = Number(Q[arm]);
  const cap = Number.isFinite(qAbsMax) && qAbsMax > 0 ? qAbsMax : Q_ABS_MAX;
  Q[arm] = 0;
  return {
    Q, n,
    changed: true,
    prev: Number.isFinite(prev) ? prev : null,
    outOfRange: !Number.isFinite(prev) || Math.abs(prev) > cap,
    arm: arm,
  };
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
 * xpGain 是**级内进度 Δpct**（不是绝对经验点数），理由见上面"经验流的量纲对齐"那段。
 * 默认权重 `alphaXp = alpha`：级内那 0.01 级和整数那 1 级按同一把尺子算，
 * 等价于"奖励 = 这条命总共涨了几级（连续值）"。
 *
 * @param {{levelGain?:number, xpGain?:number, effGain?:number, deaths?:number}} d
 * @param {{alpha?:number, alphaXp?:number, beta?:number, gamma?:number,
 *          effScale?:number, effMaxAbs?:number, xpMaxAbs?:number}} w
 */
export function lifeReward({ levelGain = 0, xpGain = 0, effGain = 0, deaths = 0 } = {}, w = {}) {
  const alpha = Number.isFinite(w.alpha) ? w.alpha : 1;
  const alphaXp = Number.isFinite(w.alphaXp) ? w.alphaXp : alpha;
  const beta = Number.isFinite(w.beta) ? w.beta : 1;
  const gamma = Number.isFinite(w.gamma) ? w.gamma : DEATH_GAMMA_FALLBACK;
  const lg = Number(levelGain) || 0;
  const xg = clampXpLevels(xpGain, { maxAbs: w.xpMaxAbs });
  const eg = effToLevels(effGain, { scale: w.effScale, maxAbs: w.effMaxAbs });
  const d = Number(deaths) || 0;
  return alpha * lg + alphaXp * xg + beta * eg - gamma * d;
}

// ---------------------------------------------------------------- Bandit

/** Bandit 只控制这两个"收益型"模式；安全模式由策略层独占。 */
export const RL_MODES = ["farm", "explore"];

/** 中文标签（注入提示词用）。 */
export const RL_MODE_LABEL = { farm: "正常刷怪", explore: "换区域探索" };

/** ε 上限（自适应探索时抬到的天花板，避免退化成纯随机游走）。 */
export const RL_EPS_MAX = 0.5;

/** 反局部最优：每多少步**强制探索**一次（绕过 ε-greedy 的贪心锁定，保证次优臂定期被重新计奖）。0 = 关闭。 */
export const RL_FORCE_EXPLORE_EVERY = 15;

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
 * 反局部最优：自适应探索率。纯函数、可单测。
 *
 * 当 Bandit 还"看不清"时（没学明白 / 两臂奖励打平），自动把探索率 ε 抬上去，
 * 让它继续采样而不是锁死在 suboptimal 臂；抬到 epsMax 即封顶，避免退化成纯随机游走。
 *   · |bestV| 很小（最优臂平均奖励绝对值还很低）→ 证据不足，多探；
 *   · margin 很小（两臂差距接近）→ 最优臂不稳，多探。
 * 学已经清晰（|bestV| 大、margin 大）时退回基础 eps，保持"该贪心就贪心"。
 *
 * ⚠️ 自适应**只抬不压**：用户显式给的高 eps（如单测 eps=1）保持原值；
 * 只有自适应抬升出来的部分受 epsMax 天花板约束。
 *
 * @returns {number} 调整后的 ε ∈ [0, max(eps, epsMax)]
 */
export function adaptiveEps({ eps = 0.15, margin = 0, bestV = 0, epsMax = RL_EPS_MAX } = {}) {
  const e = Number.isFinite(eps) ? eps : 0.15;
  const cap = Number.isFinite(epsMax) && epsMax > 0 ? epsMax : RL_EPS_MAX;
  let out = e;
  if (Math.abs(Number(bestV) || 0) < 0.5) out += 0.2;   // 学得很浅 → 多探
  if (Math.abs(Number(margin) || 0) < 0.5) out += 0.1;   // 两臂打平 → 多探
  // 只"抬"不"压"：e 本身已高于 cap 时（如单测 eps=1）原样返回；否则自适应部分封顶到 cap。
  return e >= cap ? e : Math.min(out, cap);
}

/**
 * ε-greedy 选模式。纯函数（rng 可注入以便单测）。
 *
 * 反局部最优（2026-10-04 加）：Bandit 一旦把某臂 Q 顶高就永远贪心选它，容易锁死在
 * suboptimal —— 尤其当两条臂奖励很接近、或 Q 还没学明白时。这里加两道保险、
 * **都由调用方（daemon）在 farm 默认态下才用**，与保命语义完全隔离（rlBiasMode
 * 只在 strategyMode==="farm" 时才会采用这里的结论）：
 *   ① 自适应 ε：当 |bestV| 很小（学得很浅）或 margin 很小（两臂打平）时，自动抬高探索率，
 *      让采样继续；天花板 RL_EPS_MAX 防止退化成纯随机。
 *   ② 周期性强制探索：每 forceExploreEvery 步无条件探索一次（decisionNo 取模命中），
 *      保证次优臂定期被重新计奖，硬破"贪心锁死"。
 *
 * @param opts.decisionNo  调用方传入的运行步计数（单调），用于周期性强制探索；缺省则关闭该机制。
 * @returns {{mode:?string, enough:boolean, best:?string, margin:number, explored:boolean, forced:boolean, decisionNo:?number}}
 *   enough=false（样本不足）→ mode=null，调用方退化为原启发式。
 */
export function chooseMode(state, opts = {}) {
  const Q = state?.Q || {};
  const n = state?.n || {};
  const modes = opts.modes || RL_MODES;
  const minN = opts.minN ?? 5;
  const epsBase = opts.eps ?? 0.15;
  const epsMax = opts.epsMax ?? RL_EPS_MAX;
  const forceExploreEvery = opts.forceExploreEvery ?? RL_FORCE_EXPLORE_EVERY;
  const decisionNo = opts.decisionNo ?? null;
  const rng = opts.rng || Math.random;

  const enough = modes.every((m) => (n[m] || 0) >= minN);
  if (!enough) return { mode: null, enough: false, best: null, margin: 0, explored: false, forced: false, decisionNo };

  let best = modes[0], bestV = -Infinity;
  for (const m of modes) {
    const v = Q[m] ?? 0;
    if (v > bestV) { bestV = v; best = m; }
  }
  const vals = modes.map((m) => Q[m] ?? 0).sort((a, b) => b - a);
  const margin = vals.length >= 2 ? vals[0] - vals[1] : 0;
  const others = modes.filter((m) => m !== best);
  const pickOther = () => others.length ? others[Math.floor(rng() * others.length) % others.length] : best;

  // ① 自适应 ε：学得很浅 / 两臂打平时，多探索、别锁死
  const eps = adaptiveEps({ eps: epsBase, margin, bestV, epsMax });

  // ② 周期性强制探索：绕过贪心锁定，硬破局部最优
  const forced = forceExploreEvery > 0
    && Number.isInteger(decisionNo) && decisionNo > 0
    && decisionNo % forceExploreEvery === 0;

  let mode, explored;
  if (forced) { mode = pickOther(); explored = true; }
  else {
    explored = others.length > 0 && rng() < eps;
    mode = explored ? pickOther() : best;
  }
  return { mode, enough: true, best, margin, explored, forced, decisionNo };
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
  return `强化学习实测：「${RL_MODE_LABEL[best] || best}」模式平均奖励 ${fmtReward(bv)}，`
    + `明显高于「${RL_MODE_LABEL[worst] || worst}」的 ${fmtReward(wv)}，倾向多用前者`
    + `（但保命仍是第一优先，危险时照常转保守）。`;
}

/**
 * 奖励数字的显示精度。**不能一律 toFixed(1)**：
 * 接进经验进度之后，一条命的典型奖励掉到 0.01~0.03 级（高级别上整数级恒为 0），
 * `toFixed(1)` 会把 0.015 打成 "0.0"，于是提示词变成"两者都是 0.0"——
 * 看着像 RL 坏了，其实是显示把自己砍没了。按量级自适应留位数。纯函数。
 */
export function fmtReward(v) {
  const x = Number(v);
  if (!Number.isFinite(x)) return "0";
  const a = Math.abs(x);
  if (a >= 10) return x.toFixed(1);
  if (a >= 1) return x.toFixed(2);
  if (a >= 0.01) return x.toFixed(3);
  return x.toFixed(5);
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
      // 级内进度 Δpct（级当量）。跨级时为负是**正常**的：pct 从 0.9 归零到 0.02
      // 意味着这一段的级内部分 −0.88，而 +1 由 levelGain 补回来，合起来才是 +0.12 级。
      xpGain: Number(clampXpLevels(parts.xpGain ?? 0).toFixed(5)),
      // 折合经验点数（xp.mjs 用等级曲线换算，跨级也准）—— 面板要显示"经验/小时"靠它。
      xpPoints: parts.xpPoints == null ? null : Math.round(Number(parts.xpPoints) || 0),
      xpPerHour: parts.xpPerHour == null ? null : Math.round(Number(parts.xpPerHour) || 0),
      effGain: parts.effGain ?? 0,                                          // 原始 Δeff（可复算）
      // 归一后的级当量：scan 流传了 baseline 作 effScale → 显示"相对增长"；其余调用方不传 → 退回绝对尺度
      effGainNorm: Number(effToLevels(parts.effGain ?? 0, extra.effScale != null ? { scale: extra.effScale } : {}).toFixed(3)),
      deaths: parts.deaths ?? 0,
    },
    q: qState ? { ...qState.Q } : undefined,
    n: qState ? { ...qState.n } : undefined,
    ...extra,
  };
}
