// ego-game-daemon / test-focus.mjs —— 「升级 vs 攒卡」建议（focus.mjs）的回归测试。
//
// 为什么要有：focus 是"给决策模型的倾向性理由"——算反了不会报错，只会让模型长期押错方向
// （该冲级时去乱逛、该攒卡时死磕等级）。用答案已知的输入把它钉死。
//
// 跑法：node test-focus.mjs

import {
  FOCUS_VALUES, FOCUS_LABEL, normalizeFocus, recommendFocus, buildFocusBlock,
} from "./focus.mjs";

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}

console.log("[1] 规范值 / 标签");
check("FOCUS_VALUES 三态", FOCUS_VALUES.length === 3 && FOCUS_VALUES.includes("level") && FOCUS_VALUES.includes("cards") && FOCUS_VALUES.includes("balanced"));
check("每个取值都有中文标签", FOCUS_VALUES.every((v) => FOCUS_LABEL[v]));

console.log("[2] normalizeFocus —— 收敛任意写法，认不出 → null");
check("规范值原样", normalizeFocus("level") === "level" && normalizeFocus("cards") === "cards" && normalizeFocus("balanced") === "balanced");
check("中文写法", normalizeFocus("优先升级") === "level" && normalizeFocus("攒卡") === "cards" && normalizeFocus("均衡") === "balanced");
check("英文近义", normalizeFocus("xp") === "level" && normalizeFocus("collect") === "cards" && normalizeFocus("both") === "balanced");
check("大小写 / 空白宽容", normalizeFocus("  LEVEL ") === "level");
check("空 / null / 认不出 → null", normalizeFocus("") === null && normalizeFocus(null) === null && normalizeFocus("瞎写") === null);

console.log("[3] recommendFocus —— 判据与取舍");
{
  // 停滞 → 升级
  const a = recommendFocus({ level: 27, stalled: true, sinceLevelUpMs: 920000 });
  check("停滞 → level", a.focus === "level" && a.levelScore > a.cardScore, JSON.stringify(a));
  check("停滞理由里带秒数", a.reason.includes("920"));

  // 距解锁 <=3 级 → 升级
  const b = recommendFocus({ level: 33, nextUnlock: { name: "白蚁地狱", recMin: 35, gap: 2 } });
  check("距解锁 2 级 → level", b.focus === "level" && b.gap === 2 && b.reason.includes("白蚁地狱"));

  // 距解锁 6 级 → 弱升级（1 分）
  const c = recommendFocus({ level: 29, nextUnlock: { name: "白蚁地狱", recMin: 35, gap: 6 } });
  check("距解锁 6 级 → level（弱）", c.focus === "level" && c.levelScore === 1);

  // 效率停滞 → 攒卡（无升级压力时）
  const d = recommendFocus({ level: 24, stalled: false, effGain: 0, nextUnlock: { name: "白蚁地狱", recMin: 35, gap: 11 } });
  check("效率不涨且无升级压力 → cards", d.focus === "cards" && d.cardScore > d.levelScore, JSON.stringify(d));
  check("攒卡理由里点出效率没增长", d.reason.includes("效率"));

  // 很久没看背包 → 攒卡 +1
  const e = recommendFocus({ level: 24, bagMsSince: 20 * 60000 });
  check("很久没看背包 → cards", e.focus === "cards" && e.cardScore >= 1);

  // 两边都没有 → balanced
  const f = recommendFocus({ level: 24, stalled: false, effGain: 5, bagMsSince: 60000, nextUnlock: { name: "白蚁地狱", recMin: 35, gap: 11 } });
  check("都顺畅 → balanced", f.focus === "balanced" && f.levelScore === 0 && f.cardScore === 0);

  // 停滞(3) 压过 攒卡(2)
  const g = recommendFocus({ level: 27, stalled: true, sinceLevelUpMs: 900000, effGain: 0 });
  check("停滞(3) 压过 攒卡(2) → level",
    g.focus === "level" && g.levelScore === 3 && g.cardScore === 2, JSON.stringify(g));
  // 同分 → balanced（不硬押一边）
  const g2 = recommendFocus({ level: 27, stalled: true, sinceLevelUpMs: 900000, effGain: 0, bagMsSince: 20 * 60000 });
  check("停滞(3) 与 攒卡(2+1) 同分 → balanced（不硬押）", g2.focus === "balanced", JSON.stringify(g2));

  // RL 佐证：n 足够大才引用
  const h = recommendFocus({ level: 24, rl: { Q: { farm: 0, explore: -0.8 }, n: { farm: 0, explore: 1 } } });
  check("RL 样本不足(共1) 不引用 rlHint", h.rlHint === null, String(h.rlHint));
  const i = recommendFocus({ level: 24, rl: { Q: { farm: -3, explore: 2 }, n: { farm: 5, explore: 5 } } });
  check("RL 探索明显更高 → 提示探索", i.rlHint && i.rlHint.includes("探索"), String(i.rlHint));
  const j = recommendFocus({ level: 24, rl: { Q: { farm: 2, explore: -3 }, n: { farm: 5, explore: 5 } } });
  check("RL 刷级明显更高 → 提示刷级", j.rlHint && j.rlHint.includes("刷级"), String(j.rlHint));
}

console.log("[4] buildFocusBlock —— 注入决策模型的阶段目标块");
{
  const blk = buildFocusBlock({ level: 27, stalled: true, sinceLevelUpMs: 920000, nextUnlock: { name: "白蚁地狱", recMin: 35, gap: 8 } });
  check("含标题且要求 focus 表态", blk.includes("阶段目标") && blk.includes("focus"));
  check("给出三个可选值", blk.includes('"level"') && blk.includes('"cards"') && blk.includes('"balanced"'));
  check("点出建议倾向 + 理由", blk.includes("建议倾向") && blk.includes("白蚁地狱"));
  check("数据不足也不崩", buildFocusBlock({}).includes("阶段目标"));
}

console.log(`\n${fail === 0 ? "✅" : "❌"} test-focus: ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
