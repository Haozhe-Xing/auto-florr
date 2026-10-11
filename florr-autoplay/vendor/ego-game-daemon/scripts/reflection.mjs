// ego-game-daemon / reflection.mjs —— 「反思」：让**大模型自己**把这一局的教训写成一条经验。
//
// 玩家 2026-09-22 要求「让大模型积累经验」。这条链的分工：
//   · 引擎（knowledge.mjs 的 experience/mistakes）负责记录**发生了什么**（活多久、死于谁、哪个按钮点不动）；
//   · **模型**负责把"发生了什么"上升成**为什么 / 下次怎么办**（这一层）；写下的经验存进 lessons.jsonl，
//     再被注入后续每一步决策 → 于是模型跨轮、跨天地积累（见 knowledge.mjs::buildLessonBlock）。
//
// 为什么只在**死亡**这个节点反思：
//   · 那是代价最大、信息量最密的一刻（结算页/死亡画面直接暴露了"什么杀了我"）；
//   · 频率天然低（一局一条命才一次）+ 再叠节流/预算，所以对主循环步频几乎无影响。
//
// 设计原则（和 review.mjs 一致）：
//   · 模型答不出 / JSON 坏 / 写成空话 → 一律当"没反思出东西"（返回 null），**不伪造、不硬塞**；
//   · 输出结构化（`{lesson, tag}`）而不是散文 —— 散文没法去重、没法聚合、没法限长；
//   · 长度约束 + 相似度去重（在调用方）→ 挡住模型爱写的废话/重复话。

import { askCrop } from "./review.mjs";
import { lessonSimilar } from "./knowledge.mjs";

/** 经验分类（枚举，不让模型自由发挥 —— 自由发挥出来的是词，聚合不了）。 */
export const LESSON_TAGS = ["survival", "leveling", "loadout", "enemy", "zone", "other"];

/** 中文标签 → 英文枚举（模型偶尔会写中文）。 */
const TAG_ALIAS = {
  生存: "survival", 保命: "survival", 存活: "survival",
  升级: "leveling", 效率: "leveling", 经验: "leveling", 成长: "leveling",
  配装: "loadout", 卡组: "loadout", 花瓣: "loadout", 装备: "loadout",
  敌人: "enemy", 怪: "enemy", 怪物: "enemy",
  区域: "zone", 地图: "zone", 位置: "zone",
};

export const DEFAULT_REFLECT_PROMPT =
  "这是 florr.io 里你**刚刚死亡**时的画面（死亡结算页/死亡瞬间）。"
  + "请你站在「以后打得更久、升级更快」的角度，总结**一条**可复用的经验教训。\n"
  + "只输出 JSON，不要解释："
  + '{"lesson": "<一句话经验>", "tag": "survival|leveling|loadout|enemy|zone|other"}\n'
  + "要求：\n"
  + "· 一句话、**具体、可执行**（说清「做什么 / 别做什么」，最好带上条件，例如"
  + "「3 级前别单独进有高级怪的区」「范围伤害的花瓣优先放主槽」）；\n"
  + "· **不要**写「要小心」「别死」这类空话，也不要复述画面上已经很明显的东西；\n"
  + "· 如果这一局没让你学到任何新东西，就输出 {\"lesson\": null}。";

/**
 * 校验模型写出的经验。**纯函数**、可单测。
 *
 * 挡掉的（都是模型真实会写的）：
 *   · 非对象 / 没有 lesson 字段 / 空串；
 *   · 太短（<6 字，多半是"小心"/"别死"这类空话）或太长（>140 字，多半在写作文）；
 *   · 字面量 "null"/"none"/"无" —— 模型该给 JSON null 却给了字符串；
 *   · tag 不在枚举里且无别名 → 归 "other"（不因此整条丢弃）。
 *
 * @returns {{text:string, tag:string}|null}
 */
export function validateLesson(o) {
  if (!o || typeof o !== "object") return null;
  const raw = o.lesson ?? o.text ?? o.经验 ?? null;
  if (raw == null) return null;
  const text = String(raw).trim();
  if (!text || /^(null|none|n\/a|无|没有|无新经验)$/i.test(text)) return null;
  if (text.length < 6 || text.length > 140) return null;
  let tag = String(o.tag ?? o.类型 ?? "other").trim().toLowerCase();
  tag = TAG_ALIAS[tag] || tag;
  if (!LESSON_TAGS.includes(tag)) tag = "other";
  return { text, tag };
}

/**
 * 节流判定。**纯函数**、可单测 —— 把"什么时候该反思"这条口径钉在测试里。
 * @returns {boolean} 距离上次够久 且 本轮预算还有剩
 */
export function reflectEligible({ now, lastAt = 0, minGapMs = 120000, spent = 0, budget = 8 } = {}) {
  if (!(budget > 0)) return false;
  if (spent >= budget) return false;
  return now - lastAt >= minGapMs;
}

/**
 * 让模型对着**当前帧**（死亡画面）写一条经验。
 *
 * 任何一步失败（缺输入 / 超时 / JSON 坏 / 校验不过 / 空话）→ 返回 null。
 * 调用方拿不到就直接跳过，**绝不**自己编一条塞进库。
 *
 * @param opts.facts  本局的硬事实（等级/存活秒数/死因/区域/打法），拼进提示词给模型当依据
 * @param opts.known  已入库的经验文本数组；命中相似 → 直接返回 null（省一次入库，也避免重复）
 * @returns {{text:string, tag:string, raw:any, source:"model"}|null}
 */
export async function reflectOnLife(vlm, provider, img, opts = {}) {
  if (!vlm?.call || !provider || !img?.width || !img?.height) return null;
  const facts = String(opts.facts || "").trim();
  const prompt = (opts.prompt ?? DEFAULT_REFLECT_PROMPT)
    + (facts ? `\n\n【本局的客观事实（供你归纳，别照抄）】\n${facts}` : "");
  const o = await askCrop(vlm, provider, img, [0, 0, img.width, img.height], prompt, {
    scale: opts.scale ?? 1,
  });
  const v = validateLesson(o);
  if (!v) return null;
  // 跟已入库的经验重复 → 当"没反思出新东西"，不返回（省一次入库，也不让提示词里出现近义重复）
  if (Array.isArray(opts.known) && opts.known.some((k) => lessonSimilar(String(k || ""), v.text))) return null;
  return { ...v, raw: o, source: "model" };
}
