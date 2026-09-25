// ego-game-daemon / test-reflection.mjs —— 「让大模型积累经验」（反思循环）的回归测试。
//
// 覆盖（都是离线、确定性；不碰浏览器、不真调模型）：
//   ① validateLesson  —— 模型写的经验怎么算"合格"（挡空话/超长/null/坏 tag）；
//   ② bigrams / lessonSimilar —— 中文相似度（去重的基础）；
//   ③ selectLessons   —— 注入前挑哪几条（取最近 + 折叠重复 + 上限）；
//   ④ 落盘 round-trip —— record/load/prune + buildLessonBlock（用**临时 runs 目录**，不碰真实知识库）；
//   ⑤ reflectEligible —— 节流口径（够久 & 预算未用尽）；
//   ⑥ reflectOnLife   —— 假 VLM：正常写出经验 / 与已知重复→null / 模型给 null→null / 缺输入→null。
//
// ⚠️ 真机那一步（模型对着真死亡画面能不能写出**有价值**的经验）属于行为验证，和 test-startpage-live
//    同类，故意不进 regress-gate。这里只钉"解析/去重/存储/节流"这些确定性逻辑。

import os from "node:os";
import fsp from "node:fs/promises";
import path from "node:path";

// 把知识库指到临时目录 —— EGO_RUNS_DIR 必须在 import knowledge.mjs **之前**设好（模块加载时读）。
const TMP = await fsp.mkdtemp(path.join(os.tmpdir(), "ego-refl-"));
process.env.EGO_RUNS_DIR = TMP;
const know = await import("./knowledge.mjs");
const refl = await import("./reflection.mjs");

let pass = 0, fail = 0;
const ok = (cond, label, detail = "") => {
  if (cond) { pass++; console.log(`  ✓ ${label}${detail ? "  " + detail : ""}`); }
  else { fail++; console.log(`  ✗ ${label}${detail ? "  " + detail : ""}`); }
};

console.log("① validateLesson（挡废话/超长/null/坏 tag）");
{
  const v = refl.validateLesson({ lesson: "3 级前别单独进有高级怪的区", tag: "enemy" });
  ok(v && v.tag === "enemy" && /高级怪/.test(v.text), "合法经验被接受", JSON.stringify(v));
  ok(refl.validateLesson({ lesson: null }) === null, "lesson=null → 不算经验");
  ok(refl.validateLesson({ lesson: "小心" }) === null, "太短(<6 字，空话) → 丢");
  ok(refl.validateLesson({ lesson: "null" }) === null, "字面量 'null' → 丢");
  ok(refl.validateLesson({ lesson: "要".repeat(200) }) === null, "太长(>140) → 丢");
  ok(refl.validateLesson(null) === null, "非对象 → null");
  ok(refl.validateLesson({ text: "生命低于一半就先撤离回血" }).tag === "other", "缺 tag → other");
  ok(refl.validateLesson({ lesson: "生存第一，血少就跑", tag: "生存" }).tag === "survival", "中文 tag 别名 → 英文枚举");
  ok(refl.validateLesson({ lesson: "生存第一，血少就跑", tag: "??? " }).tag === "other", "未知 tag → other（不因此丢整条）");
}

console.log("② bigrams / lessonSimilar（中文相似度）");
{
  ok(know.lessonSimilar("3级前别进高级怪区", "3级前不要进高级怪区") === true, "近似说法 → 判为同一件事");
  ok(know.lessonSimilar("3级前别进高级怪区", "生命低时优先回血") === false, "不同教训 → 判为不同");
  ok(know.lessonSimilar("", "任何") === false, "空串 → 不相似（不假阳性）");
}

console.log("③ selectLessons（取最近 + 折叠重复 + 上限）");
{
  const rows = [
    { text: "aaaabbbbcc", tag: "survival" },
    { text: "aaaabbbbcc", tag: "survival" },   // 与上一条重复
    { text: "1122334455", tag: "leveling" },
    { text: "xxyyzzwwvv", tag: "enemy" },
  ];
  ok(know.selectLessons(rows, { max: 6 }).length === 3, "折叠掉完全重复的一条");
  ok(know.selectLessons(rows, { max: 2 }).length === 2, "上限 max 生效");
  ok(know.selectLessons(rows, { max: 6 })[0].tag === "enemy", "取最近（列表末尾最新 → 反转后在前）");
}

console.log("④ 落盘 round-trip（临时 runs 目录）");
{
  const g = "florr.io";
  ok(await know.recordLesson(g, { text: " ", tag: "x" }) === false, "空文本不落盘");
  ok(await know.recordLesson(g, { text: "在拥挤区别贴脸硬拼，先绕后打", tag: "survival", level: 4, zone: "蚂蚁窝" }) === true, "合法经验落盘");
  const rows = await know.loadLessons(g);
  ok(rows.length === 1, "读回 1 条");
  ok(rows[0].tag === "survival" && rows[0].zone === "蚂蚁窝" && rows[0].kind === "lesson", "字段保留（tag/zone/kind）");

  const blk = await know.buildLessonBlock(g);
  ok(/你自己总结的经验/.test(blk) && /绕后打/.test(blk) && /蚂蚁窝/.test(blk), "经验块含标题+内容+区域");
  ok(await know.buildLessonBlock("no-such-game") === "", "没有经验 → 空串（不塞空块）");

  // prune
  for (let i = 0; i < 5; i++) await know.recordLesson(g, { text: `第 ${i} 条各不相同的经验教训示例`, tag: "other" });
  const removed = await know.pruneLessons(g, 3);
  ok(removed > 0 && (await know.loadLessons(g)).length === 3, "prune 只留最近 N 条", `removed=${removed}`);
}

console.log("⑤ reflectEligible（节流口径）");
{
  ok(refl.reflectEligible({ now: 200000, lastAt: 0, minGapMs: 120000, spent: 0, budget: 8 }) === true, "首次且预算足 → 可反思");
  ok(refl.reflectEligible({ now: 100000, lastAt: 50000, minGapMs: 120000, spent: 1, budget: 8 }) === false, "距上次不够久 → 不反思");
  ok(refl.reflectEligible({ now: 999999, lastAt: 0, minGapMs: 120000, spent: 8, budget: 8 }) === false, "预算用尽 → 不反思");
  ok(refl.reflectEligible({ now: 999999, lastAt: 0, minGapMs: 120000, spent: 0, budget: 0 }) === false, "预算=0 → 永不反思");
}

console.log("⑥ reflectOnLife（假 VLM）");
{
  const img = { width: 8, height: 8, data: Buffer.alloc(8 * 8 * 4, 100) };
  const fakeVlm = (obj) => ({
    call: async () => JSON.stringify(obj),
    extractJson: (t) => { try { return JSON.parse(t); } catch { return null; } },
  });

  const good = await refl.reflectOnLife(fakeVlm({ lesson: "血少时先撤到安全区回血再打", tag: "survival" }), { model: "x" }, img, { facts: "等级 3" });
  ok(good && good.tag === "survival" && /回血/.test(good.text), "正常写出一条经验", good ? good.text : "null");

  const dup = await refl.reflectOnLife(fakeVlm({ lesson: "血少时先撤到安全区回血再打", tag: "survival" }), { model: "x" }, img, {
    known: ["血少时先撤到安全区回血再打"],
  });
  ok(dup === null, "与已知经验重复 → 当没反思出东西（null）");

  ok(await refl.reflectOnLife(fakeVlm({ lesson: null }), { model: "x" }, img, {}) === null, "模型给 null → null");
  ok(await refl.reflectOnLife(fakeVlm({ lesson: "小心" }), { model: "x" }, img, {}) === null, "模型写空话 → null");
  ok(await refl.reflectOnLife(null, null, null, {}) === null, "缺输入 → null（不抛）");
  ok(await refl.reflectOnLife(fakeVlm({ lesson: "有效的一条经验教训示例" }), { model: "x" }, { width: 0, height: 0 }, {}) === null, "无尺寸的帧 → null");
}

await fsp.rm(TMP, { recursive: true, force: true });
console.log(`\n结果: test-reflection ${pass} passed, ${fail} failed ${fail === 0 ? "✅ 全部通过" : "❌"}`);
process.exit(fail === 0 ? 0 : 1);
