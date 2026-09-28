// ego-game-daemon / test-planner.mjs —— 作战计划层（决策层 → 操控层）的回归测试。
//
// 为什么要有：规划判错**不会报错**，只会让整局跑偏 —— 一份形状不对的计划会被
// 操控层拿去执行一个整个刷新周期（3 分钟）；一个"失败就立刻重试"的节奏会把
// 122B 打成常驻阻塞（区域分类那层已经交过一次学费）。全部答案已知，纯 Node 就能跑。
//
// 跑法：node test-planner.mjs

import {
  DEFAULT_PLAN_EVERY_MS, buildPlannerPrompt, normalizePlan, planBlock, shouldReplan,
} from "./planner.mjs";
import { readFileSync } from "node:fs";

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}
const has = (re, name, src) => check(name, re.test(src), `没找到 /${re.source}/`);

const GOOD = {
  target: { aim: [0.5, 0.4], desc: "右上有怪群" },
  attack: { name: "红色甲虫", at: [0.7, 0.4] },
  collect: { name: "紫色花瓣", at: [0.6, 0.7] },
};

// ── [1] normalizePlan：形状不对一律 null ──────────────────────────────────
console.log("[1] normalizePlan：好形状放行，坏形状一律 null（绝不猜）");
const ok = normalizePlan(structuredClone(GOOD));
check("合法计划通过", !!ok && Array.isArray(ok.target.aim), JSON.stringify(ok));
check("aim 数值原样保留", ok?.target?.aim?.[0] === 0.5 && ok?.target?.aim?.[1] === 0.4, JSON.stringify(ok?.target?.aim));
check("attack 保留名字与坐标", ok?.attack?.name === "红色甲虫" && ok?.attack?.at?.[0] === 0.7, JSON.stringify(ok?.attack));
check("collect 保留", !!ok?.collect, JSON.stringify(ok?.collect));

check("缺 aim → null", normalizePlan({ attack: GOOD.attack }) === null);
check("aim 出界（1.5）→ 整条拒收，不夹回来", normalizePlan({ target: { aim: [1.5, 0.2] } }) === null);
check("aim 出界（负数）→ 整条拒收", normalizePlan({ target: { aim: [-0.2, 0.2] } }) === null);
check("临界 1.0 / 0.0 合法", normalizePlan({ target: { aim: [1, 0] } })?.target?.aim?.join(",") === "1,0");
check("坐标写像素（>1.5）→ null", normalizePlan({ target: { aim: [669, 709] } }) === null);
check("非对象输入 → null", normalizePlan(null) === null && normalizePlan("x") === null);
// ② 形状：target 那层被省掉（真模型跑偏见过）
const flat = normalizePlan({ aim: [0.3, 0.8], attack: { name: "工蚁", at: [0.4, 0.5] } });
check("省掉 target 层也能整出来（跑偏形状②）", flat?.target?.aim?.[0] === 0.3 && flat?.attack?.name === "工蚁", JSON.stringify(flat));
check("attack/collect 缺席 → null 字段而不是报错", normalizePlan({ target: { aim: [0.5, 0.5] } })?.attack === null);

// ── [1b] talent / bag：是否点天赋 / 是否查看背包（2026-09-27 交给决策模型）──
console.log("[1b] talent/bag 决策：want 必须是布尔，猜的一律不认");
const withTb = normalizePlan({
  target: { aim: [0.5, 0.5] },
  talent: { want: true, why: "还有 3 点没花" },
  bag: { want: false, why: "刚查过" },
});
check("talent.want=true + 原因保留", withTb?.talent?.want === true && withTb?.talent?.why === "还有 3 点没花", JSON.stringify(withTb?.talent));
check("bag.want=false 保留", withTb?.bag?.want === false && withTb?.bag?.why === "刚查过", JSON.stringify(withTb?.bag));
check("want 写成 \"yes\"（字符串）→ 不表态", normalizePlan({ target: { aim: [0.5, 0.5] }, talent: { want: "yes" } })?.talent === null);
check("want 写成 1（数字）→ 不表态", normalizePlan({ target: { aim: [0.5, 0.5] }, bag: { want: 1 } })?.bag === null);
check("talent/bag 缺席 → null（不表态）", normalizePlan({ target: { aim: [0.5, 0.5] } })?.talent === null);
check("只有 want 没有 why 也认", normalizePlan({ target: { aim: [0.5, 0.5] }, talent: { want: false } })?.talent?.want === false);
check("want 缺失只有 why → 不表态", normalizePlan({ target: { aim: [0.5, 0.5] }, talent: { why: "x" } })?.talent === null);

// 注入块要把表态写给操控层（它接下来几帧会看到面板叠上来，得知道那是计划安排的）
const blkTb = planBlock(withTb);
check("计划块写明「要去点天赋」", blkTb.includes("要去") && blkTb.includes("点天赋"), blkTb);
check("计划块写明「不要去查看背包」+ 原因", blkTb.includes("不要去") && blkTb.includes("查看背包") && blkTb.includes("刚查过"), blkTb);
check("没有表态时不写这两行", !planBlock(normalizePlan({ target: { aim: [0.5, 0.5] } })).includes("点天赋"));

// ── [2] planBlock：每步注入的那段文本 ─────────────────────────────────────
console.log("[2] planBlock：三节齐全、优先级与保命让位写明白");
const blk = planBlock(ok, 1000_000, { madeAt: 1000_000 - 45_000 });
check("有目标地点那行", blk.includes("目标地点") && blk.includes("[0.50, 0.40]"), blk);
check("有优先攻击那行（带名字与位置）", blk.includes("优先攻击") && blk.includes("红色甲虫") && blk.includes("[0.70, 0.40]"), blk);
check("有优先收集那行", blk.includes("优先收集") && blk.includes("紫色花瓣"), blk);
check("标了计划年龄（45 秒前）", blk.includes("45 秒前"), blk);
check("写了与打法指令的优先关系", blk.includes("冲突时按计划来"), blk);
check("写了保命让位条款（danger>=0.7 仍最高）", blk.includes("保命预判仍然最高优先"), blk);
check("没有计划 → 空串（操控层行为与今天完全一致）", planBlock(null) === "" && planBlock({ target: { aim: null } }) === "");

const blkNoSub = planBlock(normalizePlan({ target: { aim: [0.5, 0.5], desc: "先探探" } }));
check("attack/collect 缺席时只省那一节、不写「无」", !blkNoSub.includes("优先攻击") && !blkNoSub.includes("优先收集") && blkNoSub.includes("目标地点"), blkNoSub);

// ── [3] shouldReplan：别拿 122B 当心跳 ────────────────────────────────────
console.log("[3] shouldReplan：到期/换命/换打法触发，刚试过先冷静");
const now = 10_000_000;
const fresh = { plan: GOOD, lastPlanAt: now - 60_000, lastAttemptAt: now - 60_000, planLife: 100, planMode: "farm", lifeStartAt: 100, mode: "farm", now };
check("新鲜计划 + 同命同打法 → 不重规划", shouldReplan(fresh) === false);
check("超过 3 分钟 → 重规划", shouldReplan({ ...fresh, lastPlanAt: now - DEFAULT_PLAN_EVERY_MS - 1, lastAttemptAt: now - DEFAULT_PLAN_EVERY_MS - 1 }) === true);
check("换命（死亡重开）→ 重规划", shouldReplan({ ...fresh, lifeStartAt: 200 }) === true);
check("换打法 → 重规划", shouldReplan({ ...fresh, mode: "explore" }) === true);
check("没有计划 → 重规划", shouldReplan({ ...fresh, plan: null }) === true);
// ⓪ 档：刚试过（哪怕失败）先冷静 —— 否则失败会在每一步都重试 122B
check("刚试过 10 秒（哪怕该换命）→ 先不重试", shouldReplan({ ...fresh, lifeStartAt: 200, lastAttemptAt: now - 10_000 }) === false);
check("试过 70 秒后恢复触发", shouldReplan({ ...fresh, lifeStartAt: 200, lastAttemptAt: now - 70_000 }) === true);
check("everyMs 可调（1 分钟节奏下 70 秒就算到期）", shouldReplan({ ...fresh, lastPlanAt: now - 70_000, lastAttemptAt: now - 70_000 }, { everyMs: 60_000 }) === true);

// ── [4] 提示词：把踩过的坑写进规则里 ──────────────────────────────────────
console.log("[4] buildPlannerPrompt：坐标说死 0..1、只许一行 JSON、带现状背景");
const prompt = buildPlannerPrompt({ level: 12, modeLabel: "换区域探索", modeReason: "已经 90 秒没升级", topCause: "工蚁", lastPlanText: "目标地点 [0.5,0.5]" });
has(/0\.\.1/, "坐标范围说明存在", prompt);
has(/不要报像素|不要.*像素/, "明说不要像素（122B 也混着报过像素）", prompt);
has(/一行紧凑 JSON/, "只许一行紧凑 JSON（防 max_tokens 截断）", prompt);
has(/接下来几分钟/, "强调计划的时效是几分钟（不是这一秒）", prompt);
has(/换区域探索/, "把当前打法给进去", prompt);
has(/工蚁/, "把头号死因给进去", prompt);
has(/上一份计划/, "把上一份计划给进去（可延续可推翻）", prompt);
has(/保守求生|刚复活重建/, "保守打法时的特殊交代（远离威胁）", prompt);
has(/null/, "没有合适目标时允许填 null（不许编）", prompt);
// talent / bag 的规则要说清楚（这是决策模型新接的两件事）
has(/talent\.want/, "问的是「要不要去点天赋」", prompt);
has(/bag\.want/, "问的是「要不要去查看背包」", prompt);
has(/天赋点/, "把天赋点余量给进去当背景", prompt);
has(/查看背包/, "把背包多久没看给进去当背景", prompt);
has(/批准去做|安全/, "说清 want=true 只批准、安全时机由操控层把关", prompt);

// ── [5] 接线契约：daemon 与 decide 的防回潮 ───────────────────────────────
console.log("[5] 接线契约（daemon.mjs / decide.mjs / daemon.sh）");
const dsrc = readFileSync(new URL("./daemon.mjs", import.meta.url), "utf8");
const decideSrc = readFileSync(new URL("../../ego-vlm-decide/scripts/decide.mjs", import.meta.url), "utf8");
const shSrc = readFileSync(new URL("./daemon.sh", import.meta.url), "utf8");
has(/planner\.shouldReplan\(/, "daemon 每步问 shouldReplan", dsrc);
has(/planner\.normalizePlan\(/, "daemon 拿回答先 normalizePlan（形状不对就扔）", dsrc);
has(/planner\.planBlock\(planState\.plan/, "操控提示词每步注入计划块", dsrc);
has(/plan: lastScreen === "ingame"/, "只有上一帧确认在局内才注入/规划", dsrc);
has(/planState\.at = Date\.now\(\)/, "失败把 lastAttempt 顶到现在（退避一档，别每步撞 122B）", dsrc);
has(/event: "plan"/, "计划要发事件（可观测）", dsrc);
has(/event: "plan_error"/, "失败也要发事件", dsrc);
has(/opts\.plan\) L\.push\("", opts\.plan\)/, "decide.mjs 在策略块之后渲染计划块", decideSrc);
has(/planner: \$\(\[ "\$PLANNER"/, "daemon.sh 透传 planner 开关", shSrc);
has(/planEveryMs: \$\{PLAN_EVERY/, "daemon.sh 透传 planEveryMs", shSrc);
has(/--plan-every\)/, "daemon.sh 认得 --plan-every", shSrc);
// 防回潮：计划块必须渲染在策略块**之后**（越靠后执行越坚决），且不能把策略块顶掉
const stratIdx = decideSrc.indexOf("if (opts.strategy) L.push");
const planIdx = decideSrc.indexOf("if (opts.plan) L.push");
check("plan 块在 strategy 块之后", stratIdx >= 0 && planIdx > stratIdx, `strategy@${stratIdx} plan@${planIdx}`);
// 决策模型新接的两件事（2026-09-27）：表态要真的拦在动作前面
has(/talent\.want === false/, "talent.want=false 拦住天赋块", dsrc);
has(/bag\.want === false/, "bag.want=false 拦住背包块", dsrc);
has(/source: "planner"/, "被计划拦下的事件要标 source=planner（排障时能分清谁拦的）", dsrc);
has(/talentPoints: lastTalentPoints/, "把天赋点余量喂给规划层", dsrc);
has(/bagMsSince: lastBagAt/, "把背包新鲜度喂给规划层", dsrc);
has(/lastTalentPoints = r\.points/, "面板读到的点数回写进账", dsrc);
has(/lastBagAt = Date\.now\(\)/, "翻过背包要记账", dsrc);

// ── 卡组构筑（2026-09-28）：让决策模型真的"想"配卡，而不只是报个坐标 ──────────
console.log("[N] build 卡组构筑：可选字段 —— 收得到就用，收不到绝不能拖垮整份计划");
const withBuild = normalizePlan({
  ...structuredClone(GOOD),
  build: { archetype: "风筝流求稳", want: "Faster", swap: "Basic Leaf", why: "低等级先堆移速" },
});
check("build 收得到", !!withBuild?.build, JSON.stringify(withBuild?.build));
check("build.archetype 保留", withBuild?.build?.archetype === "风筝流求稳");
check("build.want 保留", withBuild?.build?.want === "Faster");
check("build.swap 保留", withBuild?.build?.swap === "Basic Leaf");
check("build 不得损害计划主体（aim 仍在）", withBuild?.target?.aim?.[0] === 0.5);

// 🔴 关键：build 是可选的。122B 的输出会被 max_tokens 截断，多要一个必填字段
//    就可能把 target.aim 挤没了 —— aim 没了整份计划作废，代价远大于少一段卡组思路。
check("没答 build → null（向后兼容，旧模型照跑）", normalizePlan(structuredClone(GOOD))?.build === null);
check("build 是空对象 → null（别注入一句空话）", normalizePlan({ ...structuredClone(GOOD), build: {} })?.build === null);
check("build 是字符串 → null（形状不对就丢）", normalizePlan({ ...structuredClone(GOOD), build: "风筝流" })?.build === null);

// 注入：build 要真的进操控提示词，且落在"捡什么 / 换什么"上
const buildBlk = planBlock(withBuild, Date.now(), {});
check("计划块里出现卡组思路", /卡组思路/.test(buildBlk), buildBlk);
check("卡组思路带上流派", /风筝流求稳/.test(buildBlk));
check("卡组思路带上想补的卡", /优先补 Faster/.test(buildBlk));
check("卡组思路带上该换掉的卡", /可以换掉 Basic Leaf/.test(buildBlk));
check("没有 build 时不出现空的卡组行", !/卡组思路/.test(planBlock(normalizePlan(structuredClone(GOOD)), Date.now(), {})));

// "为什么去那里"必须说到区域 / 掉落 / 等级适配，而不是"那边有怪"
const buildPrompt = buildPlannerPrompt({ level: 8, loadout: "3×Leaf, 2×Stinger, 1×Faster" });
check("提示词要求说出区域/掉落/等级适配的理由", /区域\/掉落\/等级适配/.test(buildPrompt));
check("提示词喂了当前配卡", /3×Leaf, 2×Stinger, 1×Faster/.test(buildPrompt));
check("提示词给了强势思路做参考系", /死亡旋风|风筝流/.test(buildPrompt));
check("提示词说明 build 可整个省略（宁可少一段，不能挤掉 aim）", /答不出来就整个省略/.test(buildPrompt));
check("提示词把 build 标为可选", /build = \*\*卡组构筑思路\*\*（可选/.test(buildPrompt));
check("提示词给出选区原则（先定要攒什么卡）", /先定「要攒哪张卡」/.test(buildPrompt));
// desc 原来只留 80 字，写不下"去哪个区域、为什么"——放宽到 120
const longDesc = normalizePlan({ target: { aim: [0.5, 0.5], desc: "去".repeat(200) } });
check("desc 上限放宽到 120（够写清区域理由）", longDesc?.target?.desc?.length === 120, String(longDesc?.target?.desc?.length));

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
