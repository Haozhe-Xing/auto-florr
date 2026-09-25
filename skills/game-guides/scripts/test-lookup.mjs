#!/usr/bin/env node
// game-guides / test-lookup.mjs —— 要点抽取的行为回归。
//
// 为什么需要它：抽取是**纯确定性**的（不调模型），所以这些性质都能离线钉住。
// 守的是 2026-09-25 修掉的那个毛病：问「怎么快速升级」却返回一堆按键说明 ——
// 那不是"没抓到"，是"抓到了但抓错了"，而且从外面看就是"攻略查出来了但没用"，
// 属于最难发现的静默退化。
//
// 跑：node scripts/test-lookup.mjs

import { tokensOf, scoreOf, excerptOf, topicRuns } from "./lookup.mjs";

let pass = 0, fail = 0;
const ok = (cond, msg, detail = "") => {
  if (cond) { pass++; console.log("  ✓ " + msg + (detail ? "  " + detail : "")); }
  else { fail++; console.log("  ✗ " + msg + (detail ? "  " + detail : "")); }
};
const W = (toks, t) => (toks.find((x) => x.t === t) || {}).w;

console.log("== 主题词：从问题里剥掉疑问词和修饰词 ==");
{
  const cases = [
    ["怎么快速升级", "升级"],
    ["最佳配卡", "配卡"],
    ["天赋怎么点", "天赋"],
    ["合成成功率", "合成成功率"],
    ["florr 怎么刷经验", "刷经验"],
  ];
  for (const [q, want] of cases) {
    const got = topicRuns(q);
    ok(got.includes(want), `「${q}」→ 主题词「${want}」`, JSON.stringify(got));
  }
  ok(!topicRuns("怎么快速升级").includes("快速"), "修饰词「快速」不是主题词");
  ok(!topicRuns("天赋怎么点").includes("怎么"), "疑问词「怎么」不是主题词");
}

console.log("\n== 词元权重：主题词 > 修饰词 ==");
{
  const t = tokensOf("怎么快速升级");
  ok(W(t, "升级") === 3, "主题词「升级」权重 3", String(W(t, "升级")));
  ok(W(t, "快速") === 1, "修饰词「快速」权重只有 1", String(W(t, "快速")));
  ok(W(t, "升级") > W(t, "快速"), "主题词权重严格大于修饰词（这是能分开噪声的关键）");
}

console.log("\n== 打分：命中主题词 >> 只蹭到修饰词 ==");
{
  const t = tokensOf("怎么快速升级");
  const good = scoreOf("杀了大约10个怪后，升级角色等级提升战力。", t);
  const noise = scoreOf("R 键：快速交换上方装备栏与下方备用栏花瓣。", t);
  ok(good.specific > 0, "真答案命中主题词", JSON.stringify(good));
  ok(noise.specific === 0, "噪声句没命中主题词（只蹭到「快速」）", JSON.stringify(noise));
  ok(good.v > noise.v, "真答案分数更高", `${good.v.toFixed(3)} > ${noise.v.toFixed(3)}`);
}

console.log("\n== 抽取：按键/UI 说明必须被滤掉 ==");
{
  const t = tokensOf("怎么快速升级");
  const text = [
    "z是物品，x是技能，c是升级和合成，v是生物图鉴。",
    "R 键：快速交换上方装备栏与下方备用栏花瓣。",
    "杀了大约10个怪后，点c来升级，升级后战力提升明显。",
  ].join("\n");
  const ex = excerptOf(text, t, 3).map((x) => x.s);
  ok(!ex.some((s) => s.includes("z是物品")), "「z是物品…」被滤掉");
  ok(!ex.some((s) => s.includes("R 键")), "「R 键：快速交换」被滤掉");
  ok(ex.some((s) => s.includes("点c来升级")), "真答案保留", JSON.stringify(ex));
}

console.log("\n== 抽取：讲「怎么做」的句子排在前面 ==");
{
  const t = tokensOf("怎么快速升级");
  const text = [
    "花园是一个区域，玩家可以升级。",
    "升级拿到天赋点，优先点出增加花瓣槽位，输出会明显变强。",
  ].join("\n");
  const ex = excerptOf(text, t, 2);
  ok(ex.length >= 1 && /优先点出/.test(ex[0].s), "含「优先」的建议句排第一", ex[0]?.s || "(空)");
}

console.log("\n== 长问题不会因为分母膨胀而 0 命中 ==");
{
  // 踩过的坑：「合成成功率」的 total=16，只命中「合成」的句子被稀释到 0.1875，
  // 而当时的绝对阈值是 0.2 → 明明命中了主题词却被判为不相关。
  const t = tokensOf("合成成功率");
  const ex = excerptOf("Skilled Crafting 增加合成几率，成功率提升。", t, 3);
  ok(ex.length >= 1, "「Skilled Crafting 增加合成几率」能被抽出来", JSON.stringify(ex.map((x) => x.s)));
}

console.log("\n== 空/畸形输入不炸 ==");
{
  ok(Array.isArray(tokensOf("")), "空问题 → 空数组不抛错");
  ok(excerptOf("", tokensOf("升级"), 3).length === 0, "空正文 → 无要点");
  ok(scoreOf("任意句子", []).v === 0, "无词元 → 0 分（不是 NaN）");
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
