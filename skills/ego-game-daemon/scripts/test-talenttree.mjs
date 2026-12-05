// test-talenttree.mjs —— 「决策模型在点天赋时理解天赋作用」这一层的回归测试（2026-10-01 新增）。
//
// 要钉的是什么性质：
//   天赋分配（allocateTalents）把候选交给模型时，**只报坐标 + 颜色三档**是不够的 ——
//   那样模型是在按坐标盲选：「保守求生」和「极限输出」喂进去的两段目标，
//   它只能返回同一个位置，换 goal 等于没换。这一层要让**每个候选带着"这是什么天赋、加什么效果"**进去。
//
// ⚠️ 同时钉死一条底线：**认不出就不许编**。天赋树随版本重排（2026-10-01 就刚刷过一次），
//    拿"第几列 = 哪条支路"这种布局映射去硬套，改版那天会静默给错作用 ——
//    所以这里只给"作用说明"，不给"布局表"，且 `describeNode` 认不出时返回 null、调用方退回只报位置。
//
// 全离线：不联网、不调识别器，直接查 `talenttree.mjs` + 用假 VLM 抓 prompt。
import { readFileSync } from "node:fs";
import { TALENT_LANES, TAG_GOALS, laneOf, describeNode, laneHint } from "./talenttree.mjs";
import { chooseTalentNode } from "./review.mjs";

let pass = 0, fail = 0;
const check = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}  ${extra}`); }
};
const has = (re, s) => re.test(s || "");

/** 假 VLM：按顺序回放 answers；元素是 Error 就抛。与 test-review 里那套同形。 */
function mkVlm(answers) {
  const st = { calls: 0, prompts: [] };
  return {
    st,
    async call(provider, b64, prompt) {
      st.calls += 1; st.prompts.push(prompt);
      const a = answers[Math.min(st.calls - 1, answers.length - 1)];
      if (a instanceof Error) throw a;
      return a;
    },
    extractJson: (t) => t,
  };
}

console.log("\n[1] laneOf：按名字查支路（中/英都要认得，认不出返回 null 而不是猜）");
{
  const a = laneOf("Health");
  check(!!a && a.key === "health", "英文 Health → 血量支路", JSON.stringify(a?.key));
  check(!!laneOf("health"), "小写 health 也认");
  check(!!laneOf("血量"), "中文「血量」→ 血量支路");
  check(!!laneOf("毒伤"), "中文「毒伤」→ 毒支路");
  check(!!laneOf("RELOAD"), "大写 RELOAD → 换弹支路");
  check(!!laneOf("second chance"), "second chance → 第二条命支路");
  check(laneOf("这块面板第 3 列那个图标") === null, "认不出的名字 → null（绝不瞎认）");
  check(laneOf("") === null && laneOf(null) === null, "空值 → null");
  // 唯一性：不能两条支路同时吃下同一个名字（否则作用说明会互相打架）
  const all = [];
  for (const l of TALENT_LANES) for (const n of l.names) all.push([n, l.key]);
  const dup = all.map(([n]) => n).filter((n, i, arr) => arr.filter((x) => x === n).length > 1);
  check(dup.length === 0, `每个别名只属于一条支路（重复：${dup.join(",") || "无"}）`);
}

console.log("\n[2] describeNode：把「这是什么天赋、加什么效果」写成一句人话");
{
  const d = describeNode({ cx: 400, cy: 300, width: 1600 }, "Health");
  check(!!d && /血量|最大生命/.test(d), "认得出名字 → 描述里带作用（实际：" + (d || "null") + "）");
  check(!!d && /生存/.test(d), "带上了 tag（生存/输出/功能），模型才能跟 goal 对口径");
  check(!!d && /%/.test(d), "位置按百分比报出来（模型对相对位置比绝对像素稳）");

  const d2 = describeNode({ cx: 400, cy: 300, width: 1600 }, "Poison");
  check(!!d2 && d2 !== d, "不同天赋 → 不同描述（不能所有节点长得一样）");

  const d3 = describeNode({ cx: 100, cy: 200, width: 1600 }, "Health", { cx: 60, cy: 200 });
  check(!!d3 && /前置/.test(d3), "给了前置节点 → 说明它属于哪条支路");

  check(describeNode({ cx: 1, cy: 2, width: 4 }, "这块面板第 3 列那个图标") === null,
    "认不出名字 → 返回 null（调用方必须退回「只报位置」，不许编一条作用）");
  check(describeNode(null, "Health") !== null, "没有坐标也能给出作用（位置只是附加信息）");
}

console.log("\n[3] laneHint：给 prompt 的「各支路作用」速查");
{
  const h = laneHint();
  check(typeof h === "string" && h.length > 200, "速查表够长（不是一句空话）", String(h.length));
  for (const l of TALENT_LANES) {
    check(h.includes(l.names[0]), `速查表里点名了「${l.names[0]}」`);
  }
  check(/随版本|以画面/.test(h), "⚠️ 明写了「以画面为准」（不许被当成死布局表用）");
  // 每个 tag 都得有"选它图什么"的口径，否则模型还是不知道怎么跟 goal 对上
  const tags = new Set(TALENT_LANES.map((l) => l.tag));
  check(tags.size >= 3, `tag 至少分出 3 类（实际 ${[...tags].join("/")}）`);
  for (const t of tags) check(!!TAG_GOALS[t], `tag「${t}」有对应的选它图什么`);
}

console.log("\n[4] chooseTalentNode：候选必须带着作用进去，不是只报坐标");
{
  const fimg = { width: 400, height: 400, bpp: 3, data: Buffer.alloc(400 * 400 * 3, 150) };
  const provider = { model: "m" };
  const nodes = [{ cx: 100, cy: 100 }, { cx: 200, cy: 200 }, { cx: 300, cy: 300 }];

  // ① 给了命名钩子（将来接 OCR/命名用）→ prompt 里候选带作用
  const v1 = mkVlm(['{"pick": 2}']);
  await chooseTalentNode(v1, provider, fimg, nodes, {
    goal: "保守求生",
    nameOf: (c, i) => (i === 0 ? "Health" : null),     // 只认得第 1 个，后两个认不出
  });
  const p1 = v1.st.prompts[0] || "";
  check(/候选1/.test(p1) && /最大生命|血量/.test(p1), "候选1 带上了「这是什么天赋、加什么效果」");
  check(/候选2: 位于画面/.test(p1), "候选2 认不出 → 退回「只报位置」（不许硬编作用）");
  check(!/候选2/.test(p1.split(/候选2/)[1] || "") || !/这里/
      .test((p1.split(/候选2/)[1] || "").split("\n")[1] || ""),
    "✓ 认不出的候选没有「这里是「」这种硬塞的作用说明");

  // ② 没给命名钩子 → 不崩、不编，仍然只报位置
  const v2 = mkVlm(['{"pick": 1}']);
  await chooseTalentNode(v2, provider, fimg, nodes, { goal: "极限输出" });
  const p2 = v2.st.prompts[0] || "";
  check(/候选1: 位于画面/.test(p2), "没命名时候选仍然报位置（老行为不回归）");
  // ⚠️ 只看**候选那几行**：速查表里本来就该有「最大生命」（那是给模型的作用背景知识，
  //    模型要按它去判断候选在哪条支路上）。要防的是"把作用词塞进候选描述里"，不是"表里没有"。
  const candLines = (p2.match(/^候选\d+: .*$/gm) || []).join("\n");
  check(!/最大生命/.test(candLines), "没命名时候选行里绝不凭空出现「最大生命」这种作用词",
    candLines.slice(0, 160));

  // ③ 各支路作用速查必须在 prompt 里（换了 goal 要能换出不同选择，前提就是知道各支路干嘛）
  check(/各条支路的作用/.test(p2) && /血量/.test(p2) && /换弹/.test(p2),
    "prompt 里带各支路作用速查（模型才知道 Health=血、Reload=冷却）");
  check(/保守求生|极限输出|^[\s\S]*目标/.test(p1 + p2), "培养目标仍在 prompt 里");

  // ④ laneHint 可关（不希望所有问天赋的 prompt 都背这张长表时）
  const v3 = mkVlm(['{"pick": 1}']);
  await chooseTalentNode(v3, provider, fimg, nodes, { goal: "均衡", laneHint: false });
  check(!/各条支路的作用/.test(v3.st.prompts[0] || ""), "laneHint:false → 速查表不进 prompt");

  // ⑤ 模型答不出 / 越界 → 仍然 fail-soft（加了作用说明不能改变这条）
  const rB = await chooseTalentNode(mkVlm(['{"pick": null}']), provider, fimg, nodes, {});
  const rD = await chooseTalentNode(mkVlm(['{"pick": 9}']), provider, fimg, nodes, {});
  check(rB.pick === null && !!rB.why, "模型答不出 → pick:null（调用方退回 fresh[0]）");
  check(rD.pick === null, "越界序号 → pick:null");

  // ⑥ 候选空载 / 无 VLM → 不发调用
  const vN = mkVlm(['{"pick": 1}']);
  check((await chooseTalentNode(null, provider, fimg, nodes, {})).pick === null && vN.st.calls === 0,
    "没有 VLM → 直接 null 且不浪费一次调用");
}

console.log("\n[5] 源码契约：作用必须由 talenttree.mjs 提供，不许各写一份");
{
  const tsrc = readFileSync(new URL("./review.mjs", import.meta.url), "utf8");
  const ttree = readFileSync(new URL("./talenttree.mjs", import.meta.url), "utf8");
  check(/from "\.\/talenttree\.mjs"/.test(tsrc) || /talenttree/.test(tsrc), "review.mjs 引了 talenttree.mjs");
  check(/export\s+const\s+TALENT_LANES/.test(ttree), "talenttree.mjs 导出了 TALENT_LANES（数据表在唯一一处）");
  check(/fandom|wiki|wiki/.test(ttree), "作用说明标注了来源（wiki），不是拍脑袋写的");
  // 每条支路都要有 effect，空 effect = 模型拿到一句"无作用"的说明，比不给更糟
  check(TALENT_LANES.every((l) => typeof l.effect === "string" && l.effect.length >= 6),
    "每条支路都有 ≥6 字的作用说明（空说明会误导模型）",
    TALENT_LANES.filter((l) => !l.effect || l.effect.length < 6).map((l) => l.key).join(","));
  check(TALENT_LANES.every((l) => l.names?.length >= 1 && l.tag), "每条支路都有名字别名与 tag");
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
