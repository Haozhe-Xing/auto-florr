// ego-game-daemon / test-rl.mjs —— 定量强化学习层（rl.mjs）的回归测试。
//
// 为什么要有：RL 是"静默"性质 —— 奖励算错、Bandit 选错模式、或者**最危险的**——
// Bandit 越权去覆盖保命模式（cautious / rebuild），都不会报错，只会让一整局跑偏甚至送死。
// 所以用答案已知的数据把它钉死，纯 Node 就能跑，进 regress-gate 部署前必过。
//
// 跑法：node test-rl.mjs
//
// 设计不变量（被下面断言钉死）：
//   · 安全 > 效率：rlBiasMode 只在策略层判定为 farm 时才允许 Bandit 在 farm↔explore 间覆盖；
//     其它模式（cautious / rebuild / explore 已由策略层选定）一律保持，Bandit 碰不到。
//   · 两条奖励流不重叠：life 流只算 等级+死亡，scan 流只算 效率增量，避免重复计奖。
//   · updateQ 是纯函数：返回新状态、绝不修改入参（面板/回归要能并发读同一个 state 快照）。

import {
  RARITY_RANK, RARITY_WEIGHT, RL_MODES, RL_MODE_LABEL, RL_EPS_MAX,
  efficiencyOf, rankOf, weightOf, lifeReward,
  initQ, updateQ, chooseMode, adaptiveEps, describeReward, rlBiasMode, rewardEvent,
  deathGamma, DEATH_DOWNTIME_MS_DEFAULT, DEATH_GAMMA_MAX, DEATH_GAMMA_FALLBACK, DEATH_GAMMA_LEGACY,
  UNKNOWN_RARITY_WEIGHT,
  EFF_SCALE_DEFAULT, EFF_LEVELS_MAX, EFF_DELTA_MAX, EFF_DELTA_RATIO, EFF_DELTA_HARD_MAX,
  Q_ABS_MAX, RL_SCHEMA,
  effToLevels, effDeltaOk, effDeltaCheck, effDeltaSaturated, sanitizeQ, resetArm, migrateQ, rewardTrustworthy,
  XP_LEVELS_MAX, clampXpLevels, fmtReward,
} from "./rl.mjs";

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

console.log("[1] 稀有度等级 / 权重（与 dashboard.py / gen_bag_table.py 同源口径）");
check("RARITY_RANK 常见稀有度齐全", RARITY_RANK.common === 0 && RARITY_RANK.super === 7);
check("RARITY_WEIGHT = 2^rank", RARITY_WEIGHT.common === 1 && RARITY_WEIGHT.rare === 4 && RARITY_WEIGHT.epic === 8 && RARITY_WEIGHT.super === 128);
check("rankOf 已知稀有度", rankOf("epic") === 3 && rankOf("legendary") === 4);
check("rankOf 未知 = 99（**排序哨兵**：排在所有已知稀有度之后，不是权重）", rankOf("什么鬼") === 99);
check("weightOf 已知", weightOf("mythic") === 32);
// 🔴 2026-09-30 修复的静默故障：原来对未知稀有度返回 2^rankOf() = 2^99 ≈ 6.34e29。
//    注释写"权重最低"，实际是**最高** —— 真包 byRarity={"unknown":5318,...} 时
//    efficiency 被撑到 3.37e33，Δeff 变成天文数字把等级流彻底淹没。
check("weightOf 未知退到 UNKNOWN_RARITY_WEIGHT(=1)，绝不返回 2^99",
  weightOf("xyz") === UNKNOWN_RARITY_WEIGHT && !(weightOf("xyz") > 1000), String(weightOf("xyz")));
check("未知权重 ≤ 最低已知档（普通=1）—— 这才叫\"权重最低\"",
  weightOf("xyz") <= RARITY_WEIGHT.common);

console.log("[2] 卡牌收集效率 efficiencyOf（唯一真源，背包 → 奖励信号）");
// 真值口径：epic45×8 + rare296×4 + unusual8896×2 + common12442×1
const effKnown = 45 * 8 + 296 * 4 + 8896 * 2 + 12442 * 1;
check("真帧数量合算 = 31,778", efficiencyOf({ epic: 45, rare: 296, unusual: 8896, common: 12442 }) === 31778, String(effKnown));
check("空对象 → 0", efficiencyOf({}) === 0);
check("数量为 0 的稀有度被过滤", efficiencyOf({ common: 0, epic: 5 }) === 40);
check("已知稀有度按 2^rank 计（ultra=64）", efficiencyOf({ ultra: 2 }) === 128);
check("super 2×128 = 256", efficiencyOf({ super: 2 }) === 256);
check("非数字数量当 0", efficiencyOf({ epic: "x5", rare: 3 }) === 12);
// 真机回归（2026-09-30 实测包）：`byRarity = {"unknown":5318,"common":6080}`。
// 修复前 efficiency = 5318×2^99 + 6080 ≈ 3.37e33 —— 一个"看不出错、但整条奖励信号全废"的数。
const LIVE_BAG = { unknown: 5318, common: 6080 };
const liveEff = efficiencyOf(LIVE_BAG);
check("真机包（含 5318 个未分类）效率落在可解释量级（不是 e33）",
  Number.isFinite(liveEff) && liveEff === 5318 * 1 + 6080 * 1, String(liveEff));
check("未分类花瓣按普通档计（= 1），不再被放大", liveEff === 11398, String(liveEff));
check("效率上界受\"花瓣总数 × 最高权重\"约束（防回归到天文数字）",
  efficiencyOf({ super: 10, unknown: 1000 }) <= 10 * 128 + 1000 * 1, String(efficiencyOf({ super: 10, unknown: 1000 })));

console.log("[3] 奖励函数 lifeReward（R = α·Δ等级 + β·Δ效率级当量 − γ·死亡）");
check("默认 α=β=1：升 1 级 = +1", near(lifeReward({ levelGain: 1 }), 1));
// 效率流要**先归一成级当量**再乘 β（2026-10-01 量纲对齐，详见 [3c]）。
check("效率增量按 100:1 折算成级当量（+100 → +1 级）", near(lifeReward({ effGain: 100 }), 1));
// 🔴 口径变更（2026-09-30）：γ 默认从 4 改成 DEATH_GAMMA_FALLBACK(=1)。
//    4 建立在"死亡会把等级和花瓣清零"这条**被实测推翻**的前提上：2000 条命实测
//    "死亡→下一条命首次读到的等级"比值中位数 = 1.000（99 次里 48 次完全相同），
//    官方 Wiki 亦写明 PVE 死亡不掉花瓣。代价只有停机时间（见 [3b]）。
check("死亡 1 次 = −1（新默认，不再是 −4）", near(lifeReward({ deaths: 1 }), -DEATH_GAMMA_FALLBACK));
check("旧口径 −4 只能靠显式传 DEATH_GAMMA_LEGACY 复现（保留作对照）",
  near(lifeReward({ deaths: 1 }, { gamma: DEATH_GAMMA_LEGACY }), -4));
check("升2+效100(=1级)−死1(默认γ=1) = 2+1−1 = 2",
  near(lifeReward({ levelGain: 2, effGain: 100, deaths: 1 }), 2));
check("自定义权重 α=2 β=3 γ=5（effScale=1 关掉折算便于验权重）：2·1+3·2−5·1 = 3",
  near(lifeReward({ levelGain: 1, effGain: 2, deaths: 1 }, { alpha: 2, beta: 3, gamma: 5, effScale: 1 }), 3));
check("字符串输入被数值化（'3'级 − '1'死×1 = 2）", near(lifeReward({ levelGain: "3", deaths: "1" }), 2));
check("life 流不掺效率（effGain 缺省=0），scan 流不掺等级（levelGain 缺省=0）",
  near(lifeReward({ deaths: 0, effGain: 0 }), 0) && near(lifeReward({ levelGain: 0, deaths: 0 }), 0));

console.log("[3b] 死亡惩罚的时间口径 deathGamma（γ 不是常数）");
// 设计依据：docs/florr-rl-self-improvement.md §3.2 ——
//   "死亡惩罚要按失去的经验/时间折算，而不是一个固定常数 —— 否则高级别时会过度保守"。
check("拿不到升级基线 → 退回温和兜底 1（不是 4）", near(deathGamma({ levelMs: null }), DEATH_GAMMA_FALLBACK));
check("基线非法（0 / 负 / 非数字）都退回兜底",
  near(deathGamma({ levelMs: 0 }), 1) && near(deathGamma({ levelMs: -5 }), 1) && near(deathGamma({ levelMs: "x" }), 1));
check("γ = 停机时长 ÷ 升一级时长（60s / 200s = 0.3）", near(deathGamma({ downtimeMs: 60000, levelMs: 200000 }), 0.3));
check("高级别（升一级更慢）→ γ 更小 = 更不该为保命牺牲节奏",
  deathGamma({ downtimeMs: 60000, levelMs: 600000 }) < deathGamma({ downtimeMs: 60000, levelMs: 100000 }));
check("低级段升得极快 → γ 被 DEATH_GAMMA_MAX 压住", deathGamma({ downtimeMs: 60000, levelMs: 10000 }) === DEATH_GAMMA_MAX);
check("实测口径可复算：停机 46s ÷ 升一级 191s ≈ 0.24", near(deathGamma({ downtimeMs: 45800, levelMs: 191000 }), 0.2398, 1e-3));
check("停机时长缺省 = DEATH_DOWNTIME_MS_DEFAULT（实测中位 46s + 归位余量）",
  near(deathGamma({ levelMs: 200000 }), DEATH_DOWNTIME_MS_DEFAULT / 200000));
check("停机时长非法 → 退回兜底", near(deathGamma({ downtimeMs: NaN, levelMs: 200000 }), DEATH_GAMMA_FALLBACK));
check("时间口径下死一次只值「少刷零点几级」，远小于旧的 −4",
  Math.abs(lifeReward({ deaths: 1 }, { gamma: deathGamma({ downtimeMs: 45800, levelMs: 191000 }) })) < 0.5);

console.log("[3b] 经验流量纲对齐（2026-10-02：RSI 之前在学空气，这是根因）");
// 实测：RSI 卡在 28 级，升一级要 2600 经验，而速率只有 33~71 经验/小时 → 40~78 小时一级。
// 于是 Δlevel（整数级）在一条命里恒为 0，γ ≈ 0.0003，reward 恒为 0，
// 两条臂的 Q 都是 0 —— Bandit 完全分辨不出 farm / explore。
// 经验条是连续的（一条命 0.01~0.03 级），接进来才有可学的信号。
check("clampXpLevels：级内进度按原值过（0.015 级不被吃掉）", near(clampXpLevels(0.015), 0.015, 1e-9));
check("clampXpLevels：钳到 ±XP_LEVELS_MAX，单次观测不能主导 Q",
  clampXpLevels(5) === XP_LEVELS_MAX && clampXpLevels(-5) === -XP_LEVELS_MAX);
check("clampXpLevels：NaN/非数字 → 0（不把 NaN 放进奖励）", clampXpLevels(NaN) === 0 && clampXpLevels("x") === 0);
// 只涨级内进度、没跨级：这就是现在绝大多数命的真实形态
check("lifeReward：只涨 0.015 级（无跨级、没死）→ R = 0.015",
  near(lifeReward({ levelGain: 0, xpGain: 0.015 }), 0.015, 1e-9), String(lifeReward({ xpGain: 0.015 })));
// 跨级：整数 +1 与级内 −0.88 合起来才是真的 +0.12 级
check("lifeReward：跨级（Δlevel=+1、Δpct=−0.88）→ R = 0.12（不是 1，也不是 −0.88）",
  near(lifeReward({ levelGain: 1, xpGain: -0.88 }), 0.12, 1e-9), String(lifeReward({ levelGain: 1, xpGain: -0.88 })));
check("lifeReward：alphaXp 默认跟随 alpha（两者同尺子 = 完整级当量）",
  near(lifeReward({ levelGain: 1, xpGain: -0.88 }, { alpha: 2 }), 0.24, 1e-9));
check("lifeReward：alphaXp 可单独覆盖（像素条飘了就能单独调小）",
  near(lifeReward({ xpGain: 0.02 }, { alpha: 1, alphaXp: 0.5 }), 0.01, 1e-9));
check("lifeReward：不传 xpGain 时与旧口径完全一致（向后兼容）",
  near(lifeReward({ levelGain: 2, deaths: 1 }), 2 - DEATH_GAMMA_FALLBACK, 1e-9));
check("lifeReward：经验流与效率流可叠加（两条流不重叠，各自有观测点）",
  near(lifeReward({ xpGain: 0.02, effGain: 100 }), 1.02, 1e-9));
// 端到端：一条命涨 0.02 级、另一条命涨 0.01 级 → Bandit 必须分得出高下
let stx = initQ();
for (let k = 0; k < 10; k++) stx = updateQ(stx, "farm", lifeReward({ xpGain: 0.02 }), 0.2);
for (let k = 0; k < 10; k++) stx = updateQ(stx, "explore", lifeReward({ xpGain: 0.01 }), 0.2);
check("端到端：两条臂都只有级内进度时，Q 仍然分得出高下（这是本次改动的意义）",
  stx.Q.farm > stx.Q.explore && near(stx.Q.farm, 0.02 * (1 - Math.pow(0.8, 10)), 1e-9),
  `${stx.Q.farm} / ${stx.Q.explore}`);
// 提示词里的数字：0.015 被 toFixed(1) 打成 "0.0" 就等于没说
check("fmtReward：小量级保留有效位（0.015 → \"0.015\"，不是 \"0.0\"）",
  fmtReward(0.015) === "0.015", fmtReward(0.015));
check("fmtReward：大量级仍然简洁（12.34 → \"12.3\"）", fmtReward(12.34) === "12.3", fmtReward(12.34));
check("fmtReward：NaN → \"0\"（不把 NaN 拼进提示词）", fmtReward(NaN) === "0");
const xpEvt = rewardEvent("life", "farm", 0.015, { xpGain: 0.015, xpPoints: 33, xpPerHour: 50.4 }, initQ());
check("rewardEvent：经验三件套进 parts（可复算、面板可直接显示）",
  xpEvt.parts.xpGain === 0.015 && xpEvt.parts.xpPoints === 33 && xpEvt.parts.xpPerHour === 50);
check("rewardEvent：缺经验读数时 parts 归零/null，不产生 NaN",
  rewardEvent("life", "farm", 0, {}, initQ()).parts.xpGain === 0 &&
  rewardEvent("life", "farm", 0, {}, initQ()).parts.xpPoints === null);

console.log("[3c] 效率流量纲对齐 + 离群拒绝 + Q 表清洗（2026-10-01）");
// 为什么要：两条奖励流写进同一个 Q，但量纲差 1~2 个数量级。全量事件复核（n=2043 轮）：
//   life 流 23 条 reward 中位 −0.046 / p90 +4.5；scan 流 4 条为 +11 / +88 / +114。
//   β=1 时 scan 单次观测大 1~2 个数量级 → Q 被判成"奖励 20 分"（实测 Q.farm=18.99）。
//   更糟的一次：Δeff = −3.37e33（weightOf 的 2^99 bug 产物）直接把 Q.cautious 打成 −6.74e32。
check("effToLevels：典型 +100 → +1 级（与 life 流同量纲）", near(effToLevels(100), 1));
check("effToLevels：实测过的 +11 / +88 / +114 → 0.11 / 0.88 / 1.14",
  near(effToLevels(11), 0.11) && near(effToLevels(88), 0.88) && near(effToLevels(114), 1.14));
check("effToLevels：负增量也归一（−114 → −1.14）", near(effToLevels(-114), -1.14));
check("effToLevels：单点钳制到 ±EFF_LEVELS_MAX，任何一次观测都不能主导 Q",
  effToLevels(1e9) === EFF_LEVELS_MAX && effToLevels(-1e9) === -EFF_LEVELS_MAX);
check("effToLevels：非法尺度/上限回落到默认，不抛错",
  near(effToLevels(100, { scale: 0 }), 1) && effToLevels(1e9, { maxAbs: NaN }) === EFF_LEVELS_MAX);
check("effDeltaOk：实测范围内的增量放行", effDeltaOk(114) && effDeltaOk(-114) && effDeltaOk(0));
check("effDeltaOk：3.37e33 那类量级爆炸被拒（只钳制不够，必须拒绝整条观测）",
  !effDeltaOk(-3.370682946006862e33) && !effDeltaOk(1e9));
check("effDeltaOk：NaN/Infinity 一律拒", !effDeltaOk(NaN) && !effDeltaOk(Infinity));
check("被拒的离群值若只看钳制会凭空注入满分奖励（+10）—— 所以必须 reject 而非 clamp",
  effToLevels(-3.370682946006862e33) === -EFF_LEVELS_MAX && !effDeltaOk(-3.370682946006862e33));

console.log("[3d] 整包扫描（complete:true）后 Δeff 正当放大，离群门必须跟着基线走（2026-10-04）");
// 为什么会改：扫描从"只翻 3 屏"（complete:false，Δeff 只有 11/88/114）改成**整包读**
// （complete:true）之后，一包一包往上长。实测线上两次：
//   12368 → 42672（Δeff=+30304，即 Q 被喂的那次 12368→42672）、12380 → 35064（+22684）。
// 而门是**固定 5000 绝对上限** ⇒ 那轮日志里 `rl_scan_rejected` 3 条、
// `rl_reward kind=scan` **0 条** —— scan 流的 Q 更新恒为 0，RL 只爬 life 流半套。
// 这就是"RL 奖励死"的死因：不是学不到，是**一次都学不到**。
check("整包扫描的正当大增量被放行（旧行为一律撞死在固定 5000）",
  effDeltaOk(30304, { baseline: 12368 }) && effDeltaOk(-30292, { baseline: 42672 }));
check("实测另一组正当增量同样放行（12380 → 35064，+22684）", effDeltaOk(22684, { baseline: 12380 }));
check("实测最大正当倍率 2.45×（30304/12368）在容差内", effDeltaOk(12368 * 2.45, { baseline: 12368 }));
check("基线为 0 / 没传 ⇒ 退回绝对下限（首包仍受 5000 保护，不能因为‘门放宽了’就裸奔）",
  !effDeltaOk(30304) && effDeltaOk(114) && !effDeltaOk(30304, { baseline: 0 }));
check("硬顶不被基线放大：基线涨到 1e5，超过硬顶照样拒",
  !effDeltaOk(2e6, { baseline: 1e5 }) && !effDeltaOk(-3.370682946006862e33, { baseline: 1e5 }));
check("容差仍挡得住'凭空翻两个数量级'（正当最大 2.45×，这里给 20×）",
  !effDeltaOk(250000, { baseline: 12368 }));
check("effDeltaCheck 报出被哪一道门拦下（hard / relative / absolute），便于分诊",
  effDeltaCheck(3.370682946006862e33, { baseline: 12368 }).gate === "hard"
  && effDeltaCheck(250000, { baseline: 12368 }).gate === "relative"
  && effDeltaCheck(6000, { baseline: 0 }).gate === "absolute");
check("effDeltaCheck 与 effDeltaOk 结论一致（诊断版不许跟布尔版分家）",
  effDeltaCheck(30304, { baseline: 12368 }).ok === effDeltaOk(30304, { baseline: 12368 })
  && effDeltaCheck(1e9, { baseline: 12368 }).ok === effDeltaOk(1e9, { baseline: 12368 }));

console.log("[3e] 饱和即不计奖（放行大 Δeff 之后必须补这道，否则等于凭空注入满分罚）");
// 为什么改：上面把门从"固定 5000 全拒"改成"相对容差放行"之后，一个大 Δeff 会走进 effToLevels 的
//   钳制域 —— 钳到 ±EFF_LEVELS_MAX(10) 再进 Q，就是一次"满分/满分罚"。这跟 3.37e33 那次是同一类
//   污染，只是来源不同（不是量级爆炸，而是信号已饱和）。
//   实测（daemon 1791092039 换码后第一条 scan 奖励）：Q.farm 0.722 一次性被打到 −1.422。
check("饱和判定：|Δeff| 打满 ±10 级当量即饱和",
  effDeltaSaturated(22677) && effDeltaSaturated(-22677) && effDeltaSaturated(1e6));
check("小增量不饱和 → 门放行且计奖（scan 流真在学的那种观测）",
  effDeltaOk(582, { baseline: 12368 }) && !effDeltaSaturated(582));
// 这条才是关键场景：整包扫描的实测增量（30304）**门放行了、但信号本身饱和**。
// 也就是说「离群门」和「饱和门」是两道独立的门 —— 放行那一道不等于就能计奖，
// 少了这道，30304 会顺着 effToLevels 钳成 +10 直接注进 Q。
check("整包实测增量 30304：门放行、但饱和拦住（两道门分工，缺一不可）",
  effDeltaOk(30304, { baseline: 12368 }) && effDeltaSaturated(30304)
  && effToLevels(30304) === EFF_LEVELS_MAX);
check("恰好打满边界也算饱和（>= 不是 >，别留一个 Fraction 的缝）",
  effDeltaSaturated(EFF_SCALE_DEFAULT * EFF_LEVELS_MAX));
{
  const samples = [582, 30304, 22677, 150, -1e6, -582, 0];
  const allAgree = samples.every((s) => effDeltaSaturated(s) === (Math.abs(effToLevels(s)) >= EFF_LEVELS_MAX));
  check("饱和判定与 effToLevels 的钳制值一致（判饱和就是看它有没有贴着上下限）", allAgree);
}
console.log("[3e2] 2026-10-05：baseline 相对归一 —— 整包读取下扫描流不再 100% 饱和");
// 为什么改：整包读取（complete:true）后 Δeff 实测 ~10⁴（12368→42672 一包涨 3 万）。
//   原绝对尺度 scale=100 → 每次 129.5 级当量 → 永远打满 ±10 → 扫描奖励流 100% 饱和、从不计奖。
//   传 baseline（上一次整包总量，10⁴ 量级）作分母做「相对增长」归一，54% 增长≈0.54 级当量，正常计奖。
check("effToLevels 相对归一：12950/24068 ≈ 0.538 级当量（不再 129.5 打满上限）",
  near(effToLevels(12950, { baseline: 24068 }), 0.538, 1e-3));
check("相对增长不判饱和：54% 增长（12950/24068）不饱和 → 该计奖",
  !effDeltaSaturated(12950, { baseline: 24068 }));
check("旧『整包增量 30304』在 baseline 下 2.45× 不再饱和（这是之前误杀的那条）",
  effDeltaOk(30304, { baseline: 12368 }) && !effDeltaSaturated(30304, { baseline: 12368 }));
check("极端暴涨仍拦得住：10× 增长（123680/12368）判饱和",
  effDeltaSaturated(123680, { baseline: 12368 }));
check("无 baseline 时退化为绝对尺度（向后兼容，旧调用方行为不变）",
  effToLevels(22677) === EFF_LEVELS_MAX && effDeltaSaturated(30304) === true);
{
  // 用真实相对奖励推一步 Q，确认扫描流确实能把 Q 推离 0（之前恒为 0 是因为从不计奖）
  const w = { alpha: 1, beta: 1, effScale: 24068 };
  const R = lifeReward({ levelGain: 0, effGain: 12950, deaths: 0 }, w);   // ≈ 0.538
  const s1 = updateQ({ Q: { farm: 0, explore: 0 }, n: { farm: 0, explore: 0 }, schema: 3 }, "farm", R, 0.2);
  check("相对奖励能推进 Q：扫描流不再恒为 0（Q.farm 从 0 → ≈0.108）",
    near(s1.Q.farm, 0.2 * R, 1e-6) && Math.abs(R) > 0 && Math.abs(R) < EFF_LEVELS_MAX);
}
console.log("[3e3] 2026-10-05：周期学习（经验条增量持续灌进 Q）—— 滚动基线推进，死亡只补剩余，绝不重复计奖");
// 为什么补：旧设计只靠死亡/扫包两个离散事件学。bot 一旦进入「不死不扫、经验条不动」的死循环，
//   Q 表永久冻结。新增周期学习段把「屏幕识别的经验条增量」按节奏持续灌进 Q，复用 xpLifeStart 当滚动基线：
//   每次计完增量就把基线推到当下，于是死亡时只结算「上次计奖 → 死前」的剩余增量。
//   本测试验证：① 周期段能把 Q 推离 0；② 多段周期 + 死亡的总计奖 == 整条命总进度（不重复计奖）；
//   ③ 对照旧写法（死亡从整条命起点算，忽略已推进的基线）会重复计奖成 2×，反证必须改。
{
  const w = { alpha: 1, beta: 1 };
  const lv = (l, p) => l + p;                 // 连续「级当量」度量（与 xpCurve.xpDelta 的 levels 同语义）
  const levels = (a, b) => lv(b.level, b.pct) - lv(a.level, a.pct);
  const EPS = 0.0005;
  // ① 单次周期段能把 Q 推离 0（之前两路流恒为 0 就是因为从不计奖）
  const s0 = { Q: { farm: 0, explore: 0 }, n: { farm: 0, explore: 0 }, schema: 3 };
  const R1 = lifeReward({ levelGain: levels({ level: 29, pct: 0 }, { level: 29, pct: 0.5 }), xpGain: 0, effGain: 0, deaths: 0 }, w);  // +0.5
  const s1 = updateQ(s0, "farm", R1, 0.2);
  check("周期学习段能把 Q 推离 0（Q.farm 0 → 0.1）", near(s1.Q.farm, 0.2 * 0.5, 1e-9) && s1.Q.farm > 0);
  // ② 复现 daemon 的「滚动基线」：段1(29.0→29.5) + 段2(29.5→30.0) + 死亡(30.0→30.0) → 总进度 +1.0
  let base = { level: 29, pct: 0 };
  let totalR = 0, d;
  d = levels(base, { level: 29, pct: 0.5 });
  if (Math.abs(d) >= EPS) { totalR += lifeReward({ levelGain: d, xpGain: 0, effGain: 0, deaths: 0 }, w); base = { level: 29, pct: 0.5 }; }
  d = levels(base, { level: 30, pct: 0 });
  if (Math.abs(d) >= EPS) { totalR += lifeReward({ levelGain: d, xpGain: 0, effGain: 0, deaths: 0 }, w); base = { level: 30, pct: 0 }; }
  d = levels(base, { level: 30, pct: 0 });   // 死亡：从滚动基线(=30.0)到当前(30.0) = 0，不再重复计奖
  totalR += lifeReward({ levelGain: d, xpGain: 0, effGain: 0, deaths: 0 }, w);
  check("滚动基线：两段周期 + 死亡 总计奖 == 整条命总进度 1.0（不重复计奖）", near(totalR, 1.0, 1e-9));
  // ③ 对照：旧写法死亡从整条命起点(29.0)算，忽略已推进的基线 → 段1+段2(1.0)再 +1.0 = 2.0 重复计奖
  const lifeStart = { level: 29, pct: 0 };
  let b2 = { level: 29, pct: 0 }, totalROld = 0;
  let dd = levels(b2, { level: 29, pct: 0.5 });
  if (Math.abs(dd) >= EPS) { totalROld += lifeReward({ levelGain: dd, xpGain: 0, effGain: 0, deaths: 0 }, w); b2 = { level: 29, pct: 0.5 }; }
  dd = levels(b2, { level: 30, pct: 0 });
  if (Math.abs(dd) >= EPS) { totalROld += lifeReward({ levelGain: dd, xpGain: 0, effGain: 0, deaths: 0 }, w); b2 = { level: 30, pct: 0 }; }
  totalROld += lifeReward({ levelGain: levels(lifeStart, { level: 30, pct: 0 }), xpGain: 0, effGain: 0, deaths: 0 }, w);
  check("对照：旧写法（死亡不从滚动基线算）会重复计奖成 2.0 —— 反证必须改", near(totalROld, 2.0, 1e-9));
}
console.log("[3f] 定点清污 resetArm（sanitizeQ 够不到、但同样会毁掉一条臂的那类污染）");
// 为什么补这个：饱和观测把 Q.farm 打成的那个值**量级完全正常**（|1.4| << Q_ABS_MAX=50），
//   sanitizeQ 只认量级爆炸，永远洗不掉它；只能指名道姓地重置这一臂。
{
  const sat = { Q: { farm: -1.4220097121386153, explore: 0.5723219792414294, cautious: 10.877944492486478, rebuild: 6.063293961678465 }, n: { farm: 34, explore: 37, cautious: 31, rebuild: 10 }, schema: 3 };
  const r = resetArm(sat, "farm");
  check("resetArm：只把指名的那一臂归零", r.changed && r.Q.farm === 0);
  check("resetArm：其它臂一个字节都不动（不清零、不重排）",
    near(r.Q.explore, 0.5723219792414294)
    && near(r.Q.cautious, 10.877944492486478)
    && near(r.Q.rebuild, 6.063293961678465));
  check("resetArm：n 保留（学习历史不清空，只是把这臂的估值拉回中性）",
    r.n.farm === 34 && r.n.explore === 37);
  check("resetArm：交回被清掉的原值（留痕、可复算）", near(r.prev, -1.4220097121386153));
  check("resetArm：纯函数，不改入参", near(sat.Q.farm, -1.4220097121386153));
  const miss = resetArm(sat, "nonexistent");
  check("resetArm：指名一个不存在的臂 → changed:false，不许偷偷把 RL 打回初值",
    miss.changed === false && miss.Q.farm === -1.4220097121386153);
  const exploded = resetArm({ Q: { cautious: -2.76e32 } }, "cautious");
  check("resetArm：能顺手把量级爆炸的臂一起点名清掉（outOfRange 标记出来）",
    exploded.Q.cautious === 0 && exploded.outOfRange === true);
  check("resetArm：不传臂名不许清（必须指名，避免手滑全清毁掉一个月的学习）",
    resetArm(sat, undefined).changed === false);
}

// 线上真实污染（2026-10-01 rl.json 原文）
const POLLUTED = { Q: { farm: 18.99488766585083, explore: 17.964307200953225, rebuild: 4.088378858031886, cautious: -2.7612634693688216e+32 }, n: { farm: 10, explore: 5, rebuild: 5, cautious: 5 } };
const san = sanitizeQ(POLLUTED);
check("sanitizeQ：只归零被污染的那一臂（cautious），健康臂原样保留",
  san.Q.cautious === 0 && near(san.Q.farm, 18.99488766585083) && near(san.Q.rebuild, 4.088378858031886));
check("sanitizeQ：返回被丢的臂名（落盘留痕、可事后复算）", san.dropped.length === 1 && san.dropped[0] === "cautious");
check("sanitizeQ：纯函数，不改入参", near(POLLUTED.Q.cautious, -2.7612634693688216e+32));
const migOld = migrateQ(POLLUTED);           // 旧口径（无 schema 字段）
check("migrateQ：口径不同（旧 rl.json 无 schema）→ 整体重置而不是接着学",
  migOld.reset === true && migOld.reason === "schema" && migOld.state.Q.farm === 0 && migOld.state.Q.explore === 0);
const migNew = migrateQ({ schema: RL_SCHEMA, Q: { farm: 1.2, explore: -0.4 }, n: { farm: 9, explore: 7 } });
check("migrateQ：同口径且干净 → 原样沿用（不丢学习）",
  migNew.reset === false && migNew.reason === null && near(migNew.state.Q.farm, 1.2) && migNew.state.schema === RL_SCHEMA);
const migDirty = migrateQ({ schema: RL_SCHEMA, Q: { farm: 1.2, explore: -1e30 }, n: { farm: 9, explore: 7 } });
check("migrateQ：同口径但有离群臂 → 只清洗该臂、reason=sanitize",
  migDirty.reset === false && migDirty.reason === "sanitize" && migDirty.state.Q.explore === 0 && near(migDirty.state.Q.farm, 1.2));
check("migrateQ：空/损坏文件 → 重置为干净初始态",
  migrateQ(null).reset === true && migrateQ({}).reset === true && migrateQ("x").reset === true);
check("updateQ 保留 schema（持久化后口径不丢）", updateQ({ Q: { farm: 0 }, n: {}, schema: RL_SCHEMA }, "farm", 1).schema === RL_SCHEMA);
check("rewardTrustworthy：正常奖励量级可信，污染量级不可信",
  rewardTrustworthy(4.5) && rewardTrustworthy(-10) && !rewardTrustworthy(-2.76e32) && !rewardTrustworthy(NaN));
// 拦住"拿被污染的 Q 去误导决策模型"：这份 Q 会拼出"平均奖励 19.0"注入提示词
const pollutedDesc = describeReward({ Q: { farm: 18.99, explore: 17.96 }, n: { farm: 10, explore: 10 } });
check("describeReward：Q 被撑到不可信量级时拒绝注入（宁可不说，也不能误导）", pollutedDesc === null);
const cleanDesc = describeReward({ Q: { farm: 1.4, explore: 0.2 }, n: { farm: 10, explore: 10 } });
check("describeReward：量级正常时照常给出结论", typeof cleanDesc === "string" && cleanDesc.includes("正常刷怪"));


console.log("[4] initQ / updateQ（TD(0) 纯函数、不可变）");
const q0 = initQ();
check("initQ 两个模式从 0 起", q0.Q.farm === 0 && q0.Q.explore === 0 && q0.n.farm === 0);
const q1 = updateQ(q0, "farm", 10, 0.2);
check("首次更新 Q[farm] = lr·R = 0.2·10 = 2", near(q1.Q.farm, 2));
check("首次更新 n[farm] = 1", q1.n.farm === 1);
check("入参未被修改（不可变）", q0.Q.farm === 0 && q0.n.farm === 0);
// 连续相同更新收敛到 R
let qc = q0;
for (let k = 0; k < 50; k++) qc = updateQ(qc, "explore", 10, 0.2);
check("50 次相同更新收敛到 ~R（10）", near(qc.Q.explore, 10, 1e-3), String(qc.Q.explore));
check("updateQ 会给缺失模式补键", updateQ(initQ(["farm"]), "farm", 5).Q.farm !== undefined);
// 真实负奖：farm 每命都死（默认 γ=1 → R=−1），explore 每命升 1 级（R=1）
// 注意阈值按新口径收窄：γ 从 4 降到 1 后，"每命都死"的 Q 收敛到 −1 而不是 −4。
// 这恰恰是本次改动的意义 —— 死亡不再一个常数就碾压掉全部等级收益。
let st = initQ();
for (let k = 0; k < 10; k++) st = updateQ(st, "farm", lifeReward({ deaths: 1 }), 0.2);
for (let k = 0; k < 10; k++) st = updateQ(st, "explore", lifeReward({ levelGain: 1 }), 0.2);
// TD(0) 从 0 起步、10 次同奖的闭式解：Q = R·(1 − (1−lr)^10) = R·(1 − 0.8^10)
const conv = 1 - Math.pow(0.8, 10);
check("farm 总是死 → Q[farm] = −1·(1−0.8^10) ≈ −0.893（新口径，不再是 −4 量级）",
  near(st.Q.farm, -conv, 1e-9), String(st.Q.farm));
check("explore 总能升 → Q[explore] = +1·(1−0.8^10) ≈ +0.893", near(st.Q.explore, conv, 1e-9), String(st.Q.explore));
check("但 farm 仍严格劣于 explore（Bandit 依然分得清）", st.Q.farm < st.Q.explore, `${st.Q.farm}/${st.Q.explore}`);

console.log("[5] chooseMode（ε-greedy，样本不足不偏置）");
const few = { Q: { farm: 0, explore: 0 }, n: { farm: 2, explore: 2 } };
const cFew = chooseMode(few, { minN: 5 });
check("样本不足 → enough=false, mode=null（退化为原启发式）", cFew.enough === false && cFew.mode === null);
const enough = { Q: { farm: 10, explore: 2 }, n: { farm: 8, explore: 8 } };
const cBest = chooseMode(enough, { minN: 5, eps: 0, rng: () => 0.9 });   // eps=0 必贪心，rng 不触发
check("样本够 + 贪心 → 选 Q 最高的 farm", cBest.enough === true && cBest.mode === "farm" && cBest.best === "farm");
check("margin = 最高 − 次高 = 8", cBest.margin === 8);
const cExplore = chooseMode(enough, { minN: 5, eps: 1, rng: () => 0 });   // eps=1 必探索，rng=0 取 others[0]
check("eps=1 + rng=0 → 探索选 explore", cExplore.mode === "explore" && cExplore.explored === true);
// rng 注入边界：others 只有一个元素，floor(rng*1)%1 恒为 0
const cExplore2 = chooseMode(enough, { minN: 5, eps: 1, rng: () => 0.999 });
check("rng 接近 1 的探索仍落在唯一其它模式 explore", cExplore2.mode === "explore");

console.log("[5b] ε 的语义是「概率」—— RL_EPS 就是那个旋钮（2026-10-02 补）");
// ⚠️ 方向别搞反：eps 越大越敢试。RSI 探索路跑 0.55（约一半决策去试非最优打法），
//    基线留默认 0.15 —— 对照才读得出信息量。这里把方向钉死，免得哪天被改成反的。
const exploreRate = (eps) => {
  const s = { Q: { farm: 10, explore: 2 }, n: { farm: 8, explore: 8 } };
  let hit = 0;
  for (let i = 0; i < 3000; i++) if (chooseMode(s, { minN: 1, eps, rng: Math.random }).mode === "explore") hit++;
  return hit / 3000;
};
const rEps0 = exploreRate(0), rEps15 = exploreRate(0.15), rEps55 = exploreRate(0.55), rEps1 = exploreRate(1);
check("eps=0 → 一次都不探索", rEps0 === 0, String(rEps0));
check("eps=1 → 每次都探索", rEps1 === 1, String(rEps1));
check("eps 越大越敢试：0.15 档 < 0.55 档", rEps15 < rEps55, `${rEps15.toFixed(3)} vs ${rEps55.toFixed(3)}`);
check("0.55 档实测≈55%（±8%，钉的是概率不是布尔）", Math.abs(rEps55 - 0.55) < 0.08, rEps55.toFixed(3));
check("minN=1 时样本 2/2 就允许偏置（RSI 路压低 RL_MIN_N 的意义）",
  chooseMode({ Q: { farm: 0, explore: 0 }, n: { farm: 2, explore: 2 } }, { minN: 1, eps: 0 }).enough === true);

console.log("[5c] 反局部最优：adaptiveEps（学浅/打平时自动多探，但只抬不压）");
// 清晰态：|bestV| 大、margin 大 → 退回基础 eps（该贪心就贪心）
check("学清晰（bestV=10, margin=8）→ 退回基础 eps=0.2",
  near(adaptiveEps({ eps: 0.2, margin: 8, bestV: 10 }), 0.2, 1e-9));
check("学清晰（bestV=-0.9, margin=1.5）→ 退回基础 eps",
  near(adaptiveEps({ eps: 0.15, margin: 1.5, bestV: -0.9 }), 0.15, 1e-9));
// 学得很浅（|bestV|<0.5）→ 抬 +0.2
check("学很浅（bestV=0.05）→ 抬到 0.2+0.2=0.4", near(adaptiveEps({ eps: 0.2, margin: 8, bestV: 0.05 }), 0.4, 1e-9));
// 两臂打平（margin<0.5）→ 抬 +0.1
check("两臂打平（margin=0.03）→ 抬到 0.2+0.1=0.3", near(adaptiveEps({ eps: 0.2, margin: 0.03, bestV: 10 }), 0.3, 1e-9));
// 两者都中 → 抬 +0.3
check("学浅且打平 → 抬 0.2+0.3=0.5", near(adaptiveEps({ eps: 0.2, margin: 0.03, bestV: 0.05 }), 0.5, 1e-9));
// 天花板：抬升超出 RL_EPS_MAX(0.5) 时被钳回 0.5（这里基础 0.4 + 0.3 = 0.7 → 钳到 0.5）
check("自适应抬升封顶不超过 RL_EPS_MAX=0.5", adaptiveEps({ eps: 0.4, margin: 0, bestV: 0 }) === RL_EPS_MAX);
// 只抬不压：用户显式给高 eps（单测 eps=1）原样返回，不被压到 0.5
check("用户显式 eps=1 原样返回（不压到天花板）", adaptiveEps({ eps: 1, margin: 0, bestV: 0 }) === 1);
check("非法 eps 回退默认 0.15 后再自适应（落在 [0.15, caps] 内、有限）",
  Number.isFinite(adaptiveEps({ eps: NaN, margin: 0.03, bestV: 0.05 }))
  && adaptiveEps({ eps: NaN, margin: 0.03, bestV: 0.05 }) > 0.15
  && adaptiveEps({ eps: NaN, margin: 0.03, bestV: 0.05 }) <= RL_EPS_MAX);

console.log("[5d] 反局部最优：周期性强制探索（硬破贪心锁死，且绝不碰安全）");
// 样本足、decisionNo 命中 forceExploreEvery（默认 15）→ 强制探索（选非最优臂）
const cForce = chooseMode({ Q: { farm: 10, explore: 2 }, n: { farm: 8, explore: 8 } }, { minN: 5, eps: 0, rng: () => 0.9, decisionNo: 15 });
check("decisionNo=15 命中周期 → forced=true", cForce.forced === true);
check("强制探索选了非最优臂 explore（而非贪心的 farm）", cForce.mode === "explore" && cForce.best === "farm");
check("强制探索仍标记 explored=true", cForce.explored === true);
// 不命中周期（decisionNo=14, eps=0）→ 贪心选 farm，forced=false
const cNoForce = chooseMode({ Q: { farm: 10, explore: 2 }, n: { farm: 8, explore: 8 } }, { minN: 5, eps: 0, rng: () => 0.9, decisionNo: 14 });
check("decisionNo=14 未命中 → 贪心 farm，forced=false", cNoForce.mode === "farm" && cNoForce.forced === false);
// decisionNo 缺省 → 强制探索机制关闭（向后兼容，不影响旧调用方）
const cNoNo = chooseMode({ Q: { farm: 10, explore: 2 }, n: { farm: 8, explore: 8 } }, { minN: 5, eps: 0, rng: () => 0.9 });
check("不传 decisionNo → 强制机制关闭、退回贪心", cNoNo.forced === false && cNoNo.mode === "farm" && cNoNo.decisionNo === null);
// 返回结构带 forced / decisionNo 字段（observability）
check("chooseMode 返回含 forced / decisionNo 字段", "forced" in cForce && "decisionNo" in cForce);
// 强制探索**与保命语义隔离**：chooseMode 只产 farm/explore，rlBiasMode 只在 farm 默认态采用，
// 所以即便强制探索命中，cautious/rebuild/imminentDanger 也绝不会被覆盖（回归 [7] 已钉死）。
check("强制探索结论在 cautious 下仍不被采用（安全钉死）",
  rlBiasMode("cautious", { enough: true, mode: cForce.mode, forced: cForce.forced }) === "cautious");

console.log("[6] describeReward（差距不显著就不误导模型）");
check("只有一种模式样本够 → null（不可比）", describeReward({ Q: { farm: 9 }, n: { farm: 6, explore: 1 } }) === null);
const dSig = describeReward({ Q: { farm: 10, explore: 2 }, n: { farm: 6, explore: 6 } });
check("差距显著 → 返回含『强化学习』的中文句", typeof dSig === "string" && dSig.includes("强化学习"));
const dTiny = describeReward({ Q: { farm: 2.2, explore: 2 }, n: { farm: 6, explore: 6 } });
check("差距 ≤1.1× → null（不误导）", dTiny === null);

console.log("[7] 安全钉死 rlBiasMode（最关键：保命模式 Bandit 碰不到）");
// 样本不足 / 无选择 → 不动
check("rlChoice 为 null → 保持原模式", rlBiasMode("farm", null) === "farm");
check("样本不足(enough=false) → 保持原模式", rlBiasMode("farm", { enough: false, mode: "explore" }) === "farm");
check("策略层已选 explore 且 Bandit 想 farm → 保持 explore（策略层优先）", rlBiasMode("explore", { enough: true, mode: "farm" }) === "explore");
// ⚠️ 安全模式一律不被覆盖（这是最容易搞反、也最致命的地方）
check("策略层 cautious → Bandit 不准改成 explore", rlBiasMode("cautious", { enough: true, mode: "explore" }) === "cautious");
check("策略层 rebuild → Bandit 不准改成 explore", rlBiasMode("rebuild", { enough: true, mode: "explore" }) === "rebuild");
check("策略层 imminent/cautious 下 Bandit 想 farm 也不动", rlBiasMode("cautious", { enough: true, mode: "farm" }) === "cautious");
// 只有在策略层判定为 farm（默认、无安全/停滞触发）时，Bandit 才能在 farm↔explore 间覆盖
check("farm + Bandit 选 explore → 切到 explore", rlBiasMode("farm", { enough: true, mode: "explore" }) === "explore");
check("farm + Bandit 也选 farm → 保持 farm", rlBiasMode("farm", { enough: true, mode: "farm" }) === "farm");

console.log("[8] 端到端（函数级）：学出『explore 更安全』后安全钉死地切过去");
// st 来自 [4]：farm 总是死(Q 负)、explore 总能升(Q 正)，两者样本都够
const decide = chooseMode(st, { minN: 5, eps: 0, rng: () => 0.5 });
check("样本够 → enough=true", decide.enough === true);
check("贪心选 Q 更高的 explore", decide.mode === "explore");
check("策略层 farm 时，Bandit 把打法切到 explore", rlBiasMode("farm", decide) === "explore");
check("策略层若 cautious，仍不被覆盖", rlBiasMode("cautious", decide) === "cautious");

console.log("[9] rewardEvent（事件载荷形状 / 可观测可审计）");
const ev = rewardEvent("life", "farm", 1.23456, { levelGain: 1, deaths: 1 }, { Q: { farm: 2, explore: 1 }, n: { farm: 5, explore: 3 } });
check("event 字段 = rl_reward", ev.event === "rl_reward");
check("kind / mode 透传", ev.kind === "life" && ev.mode === "farm");
check("reward 截到 3 位小数", ev.reward === 1.235, String(ev.reward));
check("parts 带默认值（effGain 缺 → 0）", ev.parts.levelGain === 1 && ev.parts.effGain === 0 && ev.parts.deaths === 1);
check("q / n 是快照副本（不含 undefined）", ev.q && ev.q.farm === 2 && ev.n && ev.n.explore === 3);
const evScan = rewardEvent("scan", "explore", 7, { effGain: 7 }, null);
check("qState 为 null 时 q/n 为 undefined", evScan.q === undefined && evScan.n === undefined);
check("scan 事件 parts 仅 effGain", evScan.kind === "scan" && evScan.parts.effGain === 7 && evScan.parts.deaths === 0);

console.log("");
console.log(`结果: ${pass} 通过 / ${fail} 失败`);
if (fail > 0) { console.log("❌ test-rl 有失败"); process.exit(1); }
console.log("✅ test-rl 全部通过");
