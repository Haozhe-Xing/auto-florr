// ego-game-daemon / test-strategy.mjs —— 策略状态机的回归测试。
//
// 为什么要有：策略判错**不会报错**，只会让整局跑偏 ——
// 比如"刚复活也判定成正常刷怪"，角色就会连着送死；"一直在 farm/explore 之间抖"，
// 模型收到的指令每步都在自相矛盾。所以用答案已知的状态把它钉死，纯 Node 就能跑。
//
// 跑法：node test-strategy.mjs

import { decideStrategy, baselineLevelMs, representativeLevelMs, directivesFor, strategyEffectiveness, describeEffectiveness, buildStrategyBlock, MODE_LABEL, deckReviewReminder } from "./strategy.mjs";

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}

// 经验库摘要：升到 3 级中位 120 秒（2 个样本），头号死因工蚁
const summary = {
  lives: 12, deaths: 6, topCause: "工蚁",
  levelSpeed: { 3: { n: 2, medianMs: 120000 }, 5: { n: 1, medianMs: 300000 } },
  causeCount: { 工蚁: 4, 蜜蜂: 2 },
};

console.log("[1] 基线抽取：取最接近的等级，样本不足的不给");
const b = baselineLevelMs(summary, 4);
check("4 级时取到最接近的 3 级基线", b?.level === 3 && b?.ms === 120000, JSON.stringify(b));
check("样本只有 1 个的 5 级不被采用", baselineLevelMs({ levelSpeed: { 5: { n: 1, medianMs: 300000 } } }, 5) === null);
check("完全没有基线时返回 null", baselineLevelMs({ levelSpeed: {} }, 3) === null);

console.log("[1b] representativeLevelMs：给死亡惩罚折算用的时间代表值");
// 存在的理由（2026-09-30 实测踩到）：等级 27 在经验库里只有 n=1 → baselineLevelMs 返回 null
// → γ 兜底成 1（= "死亡≈丢一级"那条被推翻的旧假设）。所以要有这个"退一步"的代表值。
check("完全没有数据 → null", representativeLevelMs({ levelSpeed: {} }) === null
  && representativeLevelMs(null) === null && representativeLevelMs({}) === null);
check("只有 n=1 的等级段 → 仍不给（样本不够不作数）",
  representativeLevelMs({ levelSpeed: { 27: { n: 1, medianMs: 431000 } } }) === null);
// 两个合格段：n 大的那个（200s, n=100）应当胜出，而不是简单取中位数
const rep = representativeLevelMs({ levelSpeed: { 10: { n: 100, medianMs: 200000 }, 11: { n: 3, medianMs: 900000 } } });
check("按样本量加权：n=100 的段压过 n=3 的段 → 200s", rep === 200000, String(rep));
check("加权中位数落在实际存在的样本值上（不是插值出来的幻数）",
  [200000, 900000].includes(rep), String(rep));
// 真实形态：等级 27 只有 n=1，但 14/15 段样本很多 —— 代表值必须能取到
const realish = representativeLevelMs({
  levelSpeed: {
    14: { n: 148, medianMs: 704000 }, 15: { n: 742, medianMs: 911000 },
    20: { n: 32, medianMs: 752000 }, 27: { n: 1, medianMs: 431000 },
  },
});
check("真实形态：27 段样本不足但 14/15/20 够 → 仍能给出代表值", Number.isFinite(realish) && realish > 0, String(realish));
check("代表值落在 700~1000 秒量级（不会退化成 431s 或 null）", realish >= 700000 && realish <= 1000000, String(realish));
check("非法 medianMs（0 / 负 / 非数字）被过滤",
  representativeLevelMs({ levelSpeed: { 10: { n: 9, medianMs: 0 }, 11: { n: 9, medianMs: -5 }, 12: { n: 9, medianMs: "x" } } }) === null);

console.log("[2] 四种模式的基本判定");
const base = { now: 1000000, lifeMs: 300000, level: 3, levelStart: 3, sinceLevelUpMs: 60000, recentDeaths: 0, activeMode: null, modeSince: 0 };
const farm = decideStrategy(base, summary);
check("默认是 farm", farm.mode === "farm", farm.mode);
check("首次进入算 switched", farm.switched === true);

const rb = decideStrategy({ ...base, lifeMs: 8000 }, summary);
check("刚复活 8 秒 → rebuild", rb.mode === "rebuild", rb.mode);
check("rebuild 的指令把目标定成\"归位\"（复活丢的是位置，不是等级/装备）",
  rb.directives.join(" ").includes("把位置补回来"), rb.directives.join(" "));
// 回归护栏：rebuild 原来写"装备和血量都是最弱的时候 / 优先捡地上掉落的花瓣"，前提是"死亡掉装备"。
// 实测死亡不掉等级、PVE 也不掉花瓣 —— 这条前提被推翻后，指令必须跟着改，别又写回去。
check("rebuild 不再宣称\"死亡后最弱/要捡回装备\"",
  !/最弱|捡到装备|捡地上掉落的花瓣/.test(rb.directives.join(" ")), rb.directives.join(" "));

const ca = decideStrategy({ ...base, recentDeaths: 3 }, summary);
check("近期死 3 次 → cautious", ca.mode === "cautious", ca.mode);

const ex = decideStrategy({ ...base, sinceLevelUpMs: 240000 }, summary);   // 120s*1.6=192s
check("240 秒没升级（超基线 1.6 倍）→ explore", ex.mode === "explore", ex.mode);
check("explore 的理由里带上了基线数字", ex.reason.includes("通常"), ex.reason);

console.log("[3] 优先级：安全 > 效率（这是最容易搞反的地方）");
const both = decideStrategy({ ...base, lifeMs: 5000, recentDeaths: 5, sinceLevelUpMs: 999999 }, summary);
check("刚复活 + 频繁死亡 + 停滞 → 取 rebuild", both.mode === "rebuild", both.mode);
const caOverEx = decideStrategy({ ...base, recentDeaths: 2, sinceLevelUpMs: 999999 }, summary);
check("频繁死亡 压过 停滞 → cautious", caOverEx.mode === "cautious", caOverEx.mode);

console.log("[4] 滞回：不要每步都抖");
// 当前 farm，才生效 10 秒，这时判定想切 explore —— 但不够紧急，应该保持
const hold = decideStrategy(
  { ...base, sinceLevelUpMs: 240000, activeMode: "farm", modeSince: 1_000_000 - 10000 },
  summary,
);
check("生效不足 90 秒时不切（非紧急）", hold.mode === "farm", hold.mode);
check("并说明了是在保持", hold.reason.includes("保持"), hold.reason);
check("保持时不算 switched", hold.switched === false);
// 但紧急模式可以立刻打断
const urgent = decideStrategy(
  { ...base, lifeMs: 5000, activeMode: "farm", modeSince: 1_000_000 - 10000 },
  summary,
);
check("紧急模式（rebuild）可以立刻打断", urgent.mode === "rebuild", urgent.mode);
check("打断时 switched=true", urgent.switched === true);
// 满 90 秒后允许切换
const later = decideStrategy(
  { ...base, sinceLevelUpMs: 240000, activeMode: "farm", modeSince: 1_000_000 - 95000 },
  summary,
);
check("满 90 秒后允许切换", later.mode === "explore", later.mode);

console.log("[5] 没有基线时用绝对阈值兜底");
const noBase = decideStrategy(
  { ...base, level: 9, sinceLevelUpMs: 400000, activeMode: null },
  { levelSpeed: {} },
);
check("无基线、停滞 400 秒 → explore", noBase.mode === "explore", noBase.mode);
check("无基线时用了绝对阈值 5 分钟", noBase.stallLimitMs === 300000, String(noBase.stallLimitMs));
const noBaseShort = decideStrategy(
  { ...base, level: 9, sinceLevelUpMs: 200000, activeMode: null },
  { levelSpeed: {} },
);
check("无基线、只停 200 秒 → 仍 farm", noBaseShort.mode === "farm", noBaseShort.mode);

console.log("[6] 指令必须落到动作上，不能只写情绪");
for (const m of ["farm", "explore", "cautious", "rebuild"]) {
  const d = directivesFor(m, summary).join(" ");
  check(`${m} 的指令提到了具体动作或方位`, /aim|按住左键|移动|后撤|绕开|捡/.test(d), d.slice(0, 60));
}
check("cautious 指令点名了这个玩家的头号死因", directivesFor("cautious", summary).join(" ").includes("工蚁"));
check("没有头号死因时也不崩", typeof directivesFor("cautious", {}).join(" ") === "string");

console.log("[7] 策略成效评估：样本不足不给结论");
const recs = [
  { kind: "life", strategy: "farm", survived: false, livedMs: 60000, level: 3, levelStart: 2 },
  { kind: "life", strategy: "farm", survived: false, livedMs: 80000, level: 3, levelStart: 2 },
  { kind: "life", strategy: "farm", survived: false, livedMs: 70000, level: 4, levelStart: 3 },
  { kind: "life", strategy: "cautious", survived: true, livedMs: 400000, level: 5, levelStart: 3 },
  { kind: "life", strategy: "cautious", survived: true, livedMs: 420000, level: 5, levelStart: 3 },
  { kind: "life", strategy: "cautious", survived: true, livedMs: 380000, level: 5, levelStart: 3 },
  { kind: "life", strategy: "rebuild", survived: false, livedMs: 90000, level: 2, levelStart: 2 },
];
const eff = strategyEffectiveness(recs);
check("farm 有 3 个样本 = 够", eff.farm.n === 3 && eff.farm.enough === true, JSON.stringify(eff.farm));
check("cautious 有 3 个样本 = 够", eff.cautious.enough === true);
check("rebuild 只有 1 个样本 = 不够", eff.rebuild.enough === false, JSON.stringify(eff.rebuild));
check("farm 存活中位数 = 70000", eff.farm.medianLivedMs === 70000, String(eff.farm.medianLivedMs));
check("farm 平均净升级 = 1", eff.farm.avgLevelGain === 1, String(eff.farm.avgLevelGain));
const desc = describeEffectiveness(eff);
check("够样本且差距显著 → 给出比较", typeof desc === "string" && desc.includes("保守求生"), String(desc));
check("比较里带上了具体秒数", /\d+ 秒/.test(desc || ""), String(desc));
// 差距不显著时不该下结论
const flat = strategyEffectiveness([
  ...recs.slice(0, 3),
  ...recs.filter((r) => r.strategy === "cautious").map((r) => ({ ...r, livedMs: 72000 })),
]);
check("差距 <15% 时不给结论", describeEffectiveness(flat) === null, String(describeEffectiveness(flat)));
check("只有一种打法有样本时不给结论",
  describeEffectiveness(strategyEffectiveness(recs.filter((r) => r.strategy === "farm"))) === null);

console.log("[8] 兜底：脏输入不能炸");
check("空 state 不抛异常", typeof decideStrategy({}, {}).mode === "string");
check("summary 为 null 也不崩", decideStrategy({ now: 1 }, null).mode === "farm");
check("未知 activeMode 被忽略", decideStrategy({ ...base, activeMode: "不存在的模式" }, summary).mode === "farm");
check("模式标签齐全", ["farm", "explore", "cautious", "rebuild"].every((m) => MODE_LABEL[m]));

console.log("[9] 注入文本：必须写明“冲突时听谁”的");
const blk = buildStrategyBlock(ca);
check("带上了模式名", blk.includes("保守求生"), blk.slice(0, 40));
check("带上了定这个模式的原因", blk.includes("这样定的原因"), blk.slice(0, 80));
check("明确声明优先于通用策略", blk.includes("优先于上面的通用策略"), blk);
check("每条指令都在正文里", ca.directives.every((d) => blk.includes(d)));
check("空结果返回空串", buildStrategyBlock(null) === "" && buildStrategyBlock({}) === "");

console.log("[10] 紧急避险：模型报“几秒内会死”必须秒级生效");
const dz = decideStrategy({ ...base, imminentDanger: true }, summary);
check("报危险 → 立即 cautious", dz.mode === "cautious", dz.mode);
check("带上了紧急撤离指令", dz.directives[0].includes("紧急") && dz.directives.join(" ").includes("撤离"), dz.directives[0]);

// 关键：慢层的滞回是 90 秒，紧急避险必须能绕过它，否则等满 90 秒早就死了
const justSwitched = { ...base, activeMode: "farm", modeSince: base.now, imminentDanger: true };
const dz2 = decideStrategy(justSwitched, summary);
check("刚切过模式也照样切（紧急绕过滞回）", dz2.mode === "cautious" && dz2.switched === true, `${dz2.mode}/${dz2.switched}`);

// 对照：非紧急的 explore 在同一条件**不该**绕过滞回（证明上面的绕过不是碰巧）
const stalledNotUrgent = { ...base, activeMode: "farm", modeSince: base.now, sinceLevelUpMs: 999999 };
const dz3 = decideStrategy(stalledNotUrgent, summary);
check("非紧急的切换仍受滞回约束（对照）", dz3.mode === "farm" && dz3.switched === false, `${dz3.mode}/${dz3.switched}`);

// 危险优先级必须高于"刚复活重建"
const dr = decideStrategy({ ...base, lifeMs: 8000, imminentDanger: true }, summary);
check("危险优先于刚复活", dr.mode === "cautious", dr.mode);

// 不报危险时一切照旧（不能因为加了新分支就改变原有判定）
check("不报危险时仍是 farm", decideStrategy(base, summary).mode === "farm");
check("刚复活仍走 rebuild", decideStrategy({ ...base, lifeMs: 8000 }, summary).mode === "rebuild");

// directivesFor 每次返回新数组 —— unshift 不许累积（连调两次长度必须一样）
// 注意：不同模式的指令条数本来就不同（cautious 4 条、farm 2 条），
// 所以只能"同模式比同模式"，不能拿跨模式的差值当判据。
const dLen1 = decideStrategy({ ...base, imminentDanger: true }, summary).directives.length;
const dLen2 = decideStrategy({ ...base, imminentDanger: true }, summary).directives.length;
check("紧急指令不累积（unshift 没污染共享数组）", dLen1 === dLen2, `${dLen1}/${dLen2}`);
// 同为 cautious：紧急版只应比普通版多出那一条紧急指令
const usualCautious = decideStrategy({ ...base, recentDeaths: 3 }, summary).directives.length;
check("紧急 cautious 比普通 cautious 恰好多一条", dLen1 === usualCautious + 1, `${dLen1}/${usualCautious}`);

console.log("[11] 卡组提醒 deckReviewReminder（提醒 RSI 主动审视卡组，只提示不碰安全）");
// 进入新区域（explore）→ 必提醒（新区威胁谱可能不同）
check("mode=explore → 返回卡组提醒", typeof deckReviewReminder({ mode: "explore", now: 1000, lastLoadoutAt: 0 }) === "string"
  && deckReviewReminder({ mode: "explore", now: 1000, lastLoadoutAt: 0 }).includes("卡组提醒"));
// 距上次换装已接近一个周期（默认 240s×0.75=180s）→ 提醒
check("距上次换装 200s（>0.75 周期）→ 提醒",
  typeof deckReviewReminder({ mode: "farm", now: 200000, lastLoadoutAt: 0 }) === "string");
// 刚换装不久（lastLoadoutAt 接近 now）→ 不提醒（避免每步刷屏）
check("刚换装 10s（<0.75 周期）→ 不提醒（null）",
  deckReviewReminder({ mode: "farm", now: 200000, lastLoadoutAt: 190000 }) === null);
// 显式 deckReviewRemindMs 阈值生效（用真实纪元毫秒：lastLoadoutAt≠0 表示"真的换过"）
check("显式 remindMs=60000：距上次 70s 提醒、距上次 30s 不提醒",
  typeof deckReviewReminder({ mode: "farm", now: 130000, lastLoadoutAt: 60000, deckReviewRemindMs: 60000 }) === "string"
  && deckReviewReminder({ mode: "farm", now: 90000, lastLoadoutAt: 60000, deckReviewRemindMs: 60000 }) === null);
// 缺省 lastLoadoutAt（=0）→ since=Infinity ≥ 阈值 → 提醒（首次运行也该提醒一次）
check("lastLoadoutAt 缺省 → 视为很久没换 → 提醒",
  typeof deckReviewReminder({ mode: "farm", now: 123, lastLoadoutAt: 0 }) === "string");
// 提醒文案要落到"具体动作"（换更强的卡 / 适配新区），不能只喊口号
check("提醒文案提到具体动作（换上/适配/保命）",
  /换上|适配|保命/.test(deckReviewReminder({ mode: "explore", now: 1000, lastLoadoutAt: 0 }) || ""));

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
