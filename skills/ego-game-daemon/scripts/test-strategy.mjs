// ego-game-daemon / test-strategy.mjs —— 策略状态机的回归测试。
//
// 为什么要有：策略判错**不会报错**，只会让整局跑偏 ——
// 比如"刚复活也判定成正常刷怪"，角色就会连着送死；"一直在 farm/explore 之间抖"，
// 模型收到的指令每步都在自相矛盾。所以用答案已知的状态把它钉死，纯 Node 就能跑。
//
// 跑法：node test-strategy.mjs

import { decideStrategy, baselineLevelMs, directivesFor, strategyEffectiveness, describeEffectiveness, buildStrategyBlock, MODE_LABEL } from "./strategy.mjs";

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

console.log("[2] 四种模式的基本判定");
const base = { now: 1000000, lifeMs: 300000, level: 3, levelStart: 3, sinceLevelUpMs: 60000, recentDeaths: 0, activeMode: null, modeSince: 0 };
const farm = decideStrategy(base, summary);
check("默认是 farm", farm.mode === "farm", farm.mode);
check("首次进入算 switched", farm.switched === true);

const rb = decideStrategy({ ...base, lifeMs: 8000 }, summary);
check("刚复活 8 秒 → rebuild", rb.mode === "rebuild", rb.mode);
check("rebuild 的指令提到先站起来", rb.directives.join(" ").includes("先站起来"), rb.directives.join(" "));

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

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
