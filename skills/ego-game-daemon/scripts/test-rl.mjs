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
  RARITY_RANK, RARITY_WEIGHT, RL_MODES, RL_MODE_LABEL,
  efficiencyOf, rankOf, weightOf, lifeReward,
  initQ, updateQ, chooseMode, describeReward, rlBiasMode, rewardEvent,
  deathGamma, DEATH_DOWNTIME_MS_DEFAULT, DEATH_GAMMA_MAX, DEATH_GAMMA_FALLBACK, DEATH_GAMMA_LEGACY,
  UNKNOWN_RARITY_WEIGHT,
  EFF_SCALE_DEFAULT, EFF_LEVELS_MAX, EFF_DELTA_MAX, Q_ABS_MAX, RL_SCHEMA,
  effToLevels, effDeltaOk, sanitizeQ, migrateQ, rewardTrustworthy,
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
