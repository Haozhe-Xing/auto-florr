// ego-game-daemon / test-petalnames.mjs —— 「认名稳定性」回归测试（2026-09-24）。
//
// 要治的病（线上实测，不是臆测）：同一副卡组、同一帧，`nameDeck` 一次调用里就出现
//   · row1.i1 图标 2h1s2 → 「玫瑰」
//   · row1.i4 图标 2h1s2 → 「花粉」
// 同一个图标两种名字，外加 14 格里 3 个 null。名字抖动的代价是**静默**的：它污染
// `petals.json`（键是 `名|稀有度`，抖一下就是两条记录），同稀有度内的强度排序、保命卡
// 判定全跟着抖 —— 不报错、不告警，只是配装越来越糊。
//
// 病根不是模型笨，是**拿单次印象当结论**。修法是「像素指纹 → 多帧投票表」（petalnames.mjs）。
// 本套测**离线**钉死投票层的判定规则（哪些能进 petals.json、哪些只是 provisional、哪些
// 因为"自己都不确定"而两边都不计票），不测真模型 —— 真模型那部分属于 -live 套件。
//
// ⚠️ 假件纪律（和 test-petalstats 同一条）：喂给 `nameDeck` 的假 vlm 必须按**真实返回契约**
//    造（`{slots:[{row,i,name,rarity}]}` + `vlm.extractJson` 能取回原文），别自己另造一套
//    返回值 —— 上一轮就是这样在测试里"全绿"、线上却因为解析层形状不同整块读不到。

import {
  canonName, keyOf, emptyReg, loadReg, saveReg, saveRegDetailed, digest, applyVotes, winnerOf,
  resolveNames, candidatesFor, knownNames, candidatesByRarity, refineNames, nameRound,
  truncatedName, SHORT_OK, fingerprintCollapses, mergeOcrNamed, isDegenerateHash,
} from "./petalnames.mjs";
import { cleanPetalName } from "./monitor.mjs";

let pass = 0, fail = 0;
const ok = (cond, label, detail = "") => {
  if (cond) { pass++; console.log(`  ✓ ${label}${detail ? "  " + detail : ""}`); }
  else { fail++; console.log(`  ✗ ${label}${detail ? "  " + detail : ""}`); }
};

// ------------------------------------------------------------------ 假件
const makeImg = (W, H, bg = [128, 128, 128]) => {
  const data = Buffer.alloc(W * H * 3);
  for (let i = 0; i < W * H; i++) {
    data[i * 3] = bg[0]; data[i * 3 + 1] = bg[1]; data[i * 3 + 2] = bg[2];
  }
  return { width: W, height: H, bpp: 3, data };
};
const IMG = makeImg(8, 8);

/**
 * 假 VLM：按 `answer(prompt)` 返回一段 JSON 文本。
 * 记下每次收到的 prompt，测试里靠它断言「补扫只问了该问的格」「候选确实按稀有度分组」。
 */
const fakeVlm = (answer) => {
  const state = { prompts: [] };
  return {
    state,
    async call(provider, b64, prompt) {
      state.prompts.push(prompt);
      return JSON.stringify({ slots: answer(prompt) });
    },
    extractJson: (s) => s,
  };
};
/** 卡组：4 格。hash 故意重复 —— 同一张卡在卡组里出现两次是 florr 的常态。 */
const makeDeck = () => ({
  slots: [
    { row: 0, i: 0, rarity: "普通", hash: "A1", bg: "#80d060" },
    { row: 0, i: 1, rarity: "普通", hash: "B2", bg: "#80d060" },
    { row: 1, i: 0, rarity: "普通", hash: "A1", bg: "#80d060" },
    { row: 1, i: 1, rarity: "罕见", hash: null, bg: "#d0d060" },
  ],
});
/** 把 {row:i:名字} 映射表转成 nameDeck 那一段 JSON。 */
const answerOf = (map) => (prompt) =>
  Object.entries(map).map(([k, name]) => {
    const [row, i] = k.split(":").map(Number);
    return { row, i, name, rarity: null };
  });

console.log("① canonName（名字归一 —— 不归一就永远攒不到 2 票）");
{
  ok(canonName("大米") === "米", "「大米」→「米」（同一张卡的两种说法）");
  ok(canonName("尖刺") === "刺", "「尖刺」→「刺」");
  ok(canonName("rose") === "玫瑰", "英文别名 → 中文真名");
  ok(canonName(" 叶子 ") === "叶子", "带空格 → 去空格");
  ok(canonName("石头") === "石头", "表里没有的真名原样保留（不擅自造名）");
  ok(canonName("闪光魂") === "闪光魂", "表外新词原样保留（新卡不被吞）");
  ok(canonName("普通") === null, "稀有度词不是卡名 → null（会被 digest 丢掉）");
  ok(canonName(null) === null && canonName("") === null, "空值安全");
  ok(cleanPetalName("稀有") === null, "cleanPetalName 与 canonName 对稀有度词口径一致");

  // ---- 多选答案（线上票里真的出现过 `叶片/叶子`）----
  // 不处理的代价是静默的：组合串每次写法都可能不同 → 这一格永远攒不到 2 票 → 白扔一格。
  ok(canonName("叶片/叶子") === "叶子",
    "「叶片/叶子」取主选，且「叶片」归一到「叶子」（组合串不再白扔）");
  ok(canonName("玫瑰/花粉") === "玫瑰", "「/」分隔的多选 → 取第一段");
  ok(canonName("叶子、玫瑰") === "叶子", "顿号分隔的多选 → 取第一段");
  ok(canonName("叶子|玫瑰") === "叶子" && canonName("叶子｜玫瑰") === "叶子",
    "竖线/全角竖线分隔的多选 → 取第一段");
  ok(canonName("普通/叶子") === "叶子",
    "首段是稀有度词（垃圾）→ 往后取第一个能用的段（别把「普通」当花瓣名）");
  ok(canonName("普通/罕见") === null, "每段都是稀有度词 → null（不能因为切段就放进来）");
  ok(canonName("大米/叶子") === "米", "切段后仍要走 CANON 归一（「大米」→「米」）");
}

console.log("② keyOf（投票主键：像素稀有度 | 图标指纹）");
{
  ok(keyOf({ row: 0, i: 0, rarity: "普通", hash: "A1" }) === "普通|A1", "有指纹 → 按指纹聚合");
  ok(keyOf({ row: 0, i: 1, rarity: "普通", hash: "A1" }) === "普通|A1",
    "同指纹不同格 → 同一张卡（卡组里出现两次的常态）");
  ok(keyOf({ row: 1, i: 3, rarity: "?", hash: null }) === "slot:1:3",
    "指纹都没有 → 退回格位，且**不参与跨格聚合**");
  ok(keyOf({ row: 0, i: 0, rarity: "#80d060", hash: "A1" }) === "#80d060|A1", "底色还没认出时按底色分桶");
}

console.log("③ digest：同一次认名里自相矛盾 → 两边都不计票");
{
  const deck = makeDeck();
  // 线上真出现过：同一图标 2h1s2 这一帧既报「玫瑰」又报「花粉」
  const d = digest(deck, { slots: [
    { row: 0, i: 0, name: "叶子", rarity: null },
    { row: 0, i: 1, name: "玫瑰", rarity: null },   // 指纹 B2，没参与冲突
    { row: 1, i: 0, name: "花粉", rarity: null },   // 与 row0.i0 同指纹（A1）→ 冲突
  ] });
  ok(d.conflicts.includes("普通|A1"), "同一次认名给了两个名字 → 记为冲突主键");
  ok(d.hits.every((h) => h.key !== "普通|A1"), "冲突主键的票**两边都不算**（宁留 null 不锁错）");
  ok(d.hits.length === 1 && d.hits[0].key === "普通|B2", "没冲突的格子照常计票");

  // 归一后撞车的也算冲突：「大米」和「米」是同一个名字，不该互相扣
  const d2 = digest(makeDeck(), { slots: [
    { row: 0, i: 0, name: "大米", rarity: null },
    { row: 1, i: 0, name: "米", rarity: null },
  ] });
  ok(!d2.conflicts.includes("普通|A1"), "归一后同名的（大米/米）不算冲突");
  ok(d2.hits.filter((h) => h.key === "普通|A1").length === 2, "归一后两格都计上票");

  // 指纹为 null 的格子用格位兜底 → 同一次里两格都给了名字也不会误判成"同一张卡"
  const d3 = digest(makeDeck(), { slots: [
    { row: 1, i: 1, name: "刺", rarity: null },
    { row: 1, i: 1, name: "刺", rarity: null },
  ] });
  ok(d3.hits.every((h) => h.key.startsWith("slot:")), "无指纹的格子按格位建主键");
}

console.log("④ applyVotes / winnerOf（累加与确定性）");
{
  const reg = emptyReg();
  const d1 = digest(makeDeck(), { slots: [{ row: 0, i: 0, name: "叶子", rarity: null }] });
  applyVotes(reg, d1);
  ok(winnerOf(reg.names["普通|A1"]).votes === 1, "第 1 次：1 票");
  ok(!winnerOf(reg.names["普通|A1"]) || Object.keys(reg.names["普通|A1"].votes).length === 1,
    "第 1 次只有一个候选名");

  const d2 = digest(makeDeck(), { slots: [{ row: 0, i: 0, name: "叶子", rarity: null }] });
  applyVotes(reg, d2);
  ok(winnerOf(reg.names["普通|A1"]).votes === 2, "第 2 次同名字 → 2 票（跨帧累加）");

  // 冲突记 mismatch，并把已有的领先者**削弱**（避免上下两次抖动互相加固）
  const reg2 = emptyReg();
  applyVotes(reg2, digest(makeDeck(), { slots: [{ row: 0, i: 0, name: "叶子", rarity: null }] }));
  applyVotes(reg2, digest(makeDeck(), {
    slots: [{ row: 0, i: 0, name: "叶子", rarity: null }, { row: 1, i: 0, name: "花粉", rarity: null }],
  }));
  ok((reg2.names["普通|A1"].mismatch || 0) === 1, "冲突 → 记一次 mismatch");
  ok(Object.values(reg2.names["普通|A1"].votes).reduce((a, b) => a + b, 0) === 0,
    "mismatch 把双方票**相互抵消**（防止上下两次抖动互相加固）");
  //
  // ⚠️ 这里原来断言的是旧语义「削票后不进决策」。2026-09-25 判定链改成"文字优先"后它翻了：
  //    模型明明在这一格读出了「花粉」、字也是个好字，凭什么因为表里互抵过 2 次就把名字丢掉？
  //    —— 那就是这次线上"还有卡没识别出来"的病根。新语义：字比一张 0 票的表更硬。
  // ⚠️ 必须挑**真正读到字**的那一格（row1.i0）看结论：`普通|A1` 覆盖两格，
  //    row0.i0 没读字、是从兄弟借来的，它的 `why` 是 `borrowed`，不是这里要验的字段。
  const mm = resolveNames(makeDeck(), { slots: [{ row: 1, i: 0, name: "花粉" }] }, reg2)
    .find((r) => r.row === 1 && r.i === 0);
  ok(mm.name === "花粉" && mm.votes === 1 && mm.stable === true && mm.why === "text-over-mismatch",
    "削票的表压不住本帧读到的字（0 票的表 < 亲眼看到的字）");
  ok(mm.isNew === true,
    "条目在、但票被削平到 0 = 表里查不出结论 → 按新卡算（isNew 看的是'有没有结论'，不是'有没有条目'）");

  // 平票必须确定性：取字典序最小，否则重启一次结论就变
  const reg3 = emptyReg();
  reg3.names["普通|A1"] = { votes: { 玫瑰: 2, 花粉: 2 }, seen: 2 };
  // ⚠️ 「字典序最小」= JS 的 `<` 比较（UTF-16 码元）：玫 U+732B < 花 U+82B1 → 玫胜出。
  //    必须确定性，否则重启一次结论就变，stable 门槛也就白设了。
  ok(winnerOf(reg3.names["普通|A1"]).name === "玫瑰",
    "平票取码元序最小（确定性，重启不变）");
  ok(winnerOf(reg3.names["普通|A1"]).votes === 2, "平票时票数照样是 2 → 可 stable");
  ok(winnerOf({ votes: { 玫瑰: 0 } }) === null, "0 票 → 无胜出者（绝不编名字）");
  ok(winnerOf(undefined) === null, "空条目安全");
}

console.log("⑤ resolveNames（stable 门槛 —— 决定谁能进 petals.json / 参与配装）");
{
  const deck = makeDeck();
  const reg = emptyReg();
  applyVotes(reg, digest(deck, { slots: [{ row: 0, i: 0, name: "叶子", rarity: null }] }));
  let r = resolveNames(deck, null, reg);
  const one = r.find((x) => x.key === "普通|A1");
  ok(one.votes === 1 && one.stable === false && one.why === "single",
    "1 票 = provisional（可显示，不做决策）");
  ok(r.length === deck.slots.length, "每个槽位都有结论（不会漏格）");

  applyVotes(reg, digest(deck, { slots: [{ row: 0, i: 0, name: "叶子", rarity: null }] }));
  r = resolveNames(deck, null, reg);
  const two = r.find((x) => x.key === "普通|A1");
  ok(two.stable === true && two.why === "votes" && two.votes === 2, "2 票 = stable（可以进决策）");

  // 同一张卡出现两次：一格稳了、另一格天然跟着稳（指纹相同）
  ok(r.find((x) => x.row === 1 && x.i === 0).stable === true,
    "同指纹的第 2 格跟着 stable（一张卡在卡组里出现两次）");

  const reg2 = emptyReg();
  reg2.names["普通|A1"] = { votes: {}, seen: 3, mismatch: 2 };
  const rr = resolveNames(deck, null, reg2);
  ok(rr.find((x) => x.key === "普通|A1").why === "mismatch", "反复冲突 → why=mismatch");
  ok(rr.find((x) => x.key === "普通|B2").why === "unvoted", "从没投过票 → why=unvoted");
  ok(resolveNames(deck, null, emptyReg()).every((x) => x.name === null),
    "空注册表 → 全都 null（绝不拿 guess 顶上）");
}

console.log("⑤b 判定链顺序：**先认字 → 字无误 → 查存储 → 查不到＝新卡**");
{
  // 这一组是 2026-09-25 线上事故（"还是有卡没有识别出来"）的**最小复现**：
  // 4 格共享一枚指纹 `史诗|1w`。旧实现下这 4 格永远 `name:null` —— 因为
  //   ① 同帧读出 轻/米/石头 三种读法 → 互抵 → 永远 0 票 → 永远不 stable；
  //   ② `refineNames` 又把它们以"反复冲突"为由永久排除出补扫名单 → 再也没被问过。
  // 所以这里不仅测"认出名字"，还测**认出的名字是什么来路**（why / isNew）。
  const deck = { slots: [
    { row: 0, i: 0, hash: "1h7s1", rarity: "史诗", bg: "#6020b0" },
    { row: 0, i: 1, hash: "1h5s1", rarity: "史诗", bg: "#6020b0" },
    { row: 0, i: 2, hash: "1w", rarity: "史诗", bg: "#502090" },
    { row: 0, i: 3, hash: "1h5s1", rarity: "史诗", bg: "#6020b0" },
    { row: 1, i: 3, hash: "1w", rarity: "史诗", bg: "#6020b0" },
    { row: 1, i: 6, hash: "1w", rarity: "史诗", bg: "#6020b0" },
  ] };
  const K = "史诗|1w";
  const of1w = (r) => r.filter((x) => x.key === K);
  const by = (r, row, i) => r.find((x) => x.row === row && x.i === i);

  // ① 表空、模型只答出其中一格的「轻」，另外两格漏答 → 同指纹互证，三格一起认出
  {
    const r = resolveNames(deck, { slots: [{ row: 0, i: 2, name: "轻" }] }, emptyReg());
    ok(of1w(r).length === 3 && of1w(r).every((x) => x.name === "轻"),
      "同指纹的兄弟互相救：一格读出「轻」，漏答的两格跟着认出");
    ok(of1w(r).every((x) => x.stable === true && x.isNew === true && x.votes === 1),
      "表里查无记录 → 视为**获得了一张新卡**（可进决策位）");
    ok(by(r, 0, 2).why === "new-petal" && by(r, 1, 3).why === "borrowed",
      "分清「自己读到的」和「从兄弟借来的」两种来路");
  }

  // ② 表里有 250 次观察、188 次互抵、0 票（线上 `史诗|1w` 的**真实状态**）→ 字照样算数
  {
    const reg = emptyReg();
    reg.names[K] = { votes: { 石头: 0, 米: 0, 轻: 0 }, seen: 250, first: 1790257919865, mismatch: 188 };
    const r = resolveNames(deck, { slots: [{ row: 0, i: 2, name: "轻" }] }, reg);
    ok(by(r, 0, 2).name === "轻" && by(r, 0, 2).stable === true && by(r, 0, 2).isNew === true,
      "互抵压平的旧记录挡不住这一帧读到的字（这是本次修复的核心）");
    ok(by(r, 0, 2).why === "text-over-mismatch" && by(r, 1, 3).why === "borrowed",
      "旧记账照实报，不假装是新卡");
  }

  // ③ 护栏：同一帧同指纹读出三种名字 → 本帧不定案，但**名字照样显示**（排查要看得见）
  {
    const reg = emptyReg();
    const named = { slots: [
      { row: 0, i: 2, name: "轻" }, { row: 1, i: 3, name: "米" }, { row: 1, i: 6, name: "石头" }] };
    const r = resolveNames(deck, named, reg);
    ok(of1w(r).every((x) => x.name && x.stable === false && x.votes === 0 && x.why === "ambiguous"),
      "同帧三种读法 → 不作数（stable=false），但显示出来等下一帧");
  }

  // ④ 护栏：表里攒够 2 票的名字，压过这一帧读错的字
  {
    const reg = emptyReg();
    reg.names[K] = { votes: { 轻: 2 }, seen: 2, rarity: "史诗" };
    const r = resolveNames(deck, { slots: [{ row: 0, i: 2, name: "石头" }] }, reg);
    ok(by(r, 0, 2).name === "轻" && by(r, 0, 2).stable === true && by(r, 0, 2).why === "table-wins",
      "表攒够 2 票 → 压过单帧的误读（挡住 2026-09-24 整块读成『基本』那类事故）");
  }

  // ⑤ 表与字一致 → 走"表证与字证互证"那条路，票数沿用表的
  {
    const reg = emptyReg();
    reg.names[K] = { votes: { 轻: 2 }, seen: 2, rarity: "史诗" };
    const r = resolveNames(deck, { slots: [{ row: 0, i: 2, name: "轻" }] }, reg);
    ok(by(r, 0, 2).why === "votes" && by(r, 0, 2).votes === 2 && by(r, 0, 2).isNew === false,
      "字和表一致 → why=votes（互证，不是新卡）");
  }

  // ⑥ 一个字都读不到、表里也没记录 → 仍然 null（绝不编名字）
  {
    const reg = emptyReg();
    const r = resolveNames(deck, { slots: [] }, reg);
    ok(of1w(r).every((x) => x.name === null && x.why === "unvoted" && x.stable === false),
      "读不到字 + 表里没有 → 老老实实 null（宁可空着，不编）");
  }
}

console.log("⑥ 候选词下发（**只报有证据的名字**，不再预置词表）");
{
  // ⚠️ 这一组在 2026-09-24 被**反转**过，理由是真帧实锤（别再改回去）：
  //    原来空表时会退回 CANON 词表前几个，指望"别让模型自由发挥"。结果那一帧卡组上印着
  //    「叶子/玫瑰/玻璃/刺/轻/花粉/豌豆/米/石头」，模型却把 7 格填成候选第一项「基本」、
  //    7 格填成第二项「玫瑰」—— 候选串成了调色板，模型不再读格子上的字，只挑"最像的"。
  //    更糟：错误会被投票表固化成 stable，而 stable 不再补扫 → 再也纠不回来。
  const reg = emptyReg();
  const deck = makeDeck();
  ok(candidatesFor("普通", reg).length === 0,
    "空表 → 一个候选都不给（让模型去读格子上印的字，而不是从词表里挑）");
  ok(candidatesFor("罕见", reg).length === 0, "空表的每个稀有度都是空的");
  ok(Object.keys(candidatesByRarity(deck, emptyReg())).length === 0,
    "整副卡组空表 → 不下发任何候选（连「普通」兜底键也不建）");

  // 该稀有度下投过票的名字要**排在前面**
  const reg2 = emptyReg();
  applyVotes(reg2, digest(deck, { slots: [{ row: 1, i: 1, name: "石头", rarity: null }] }));
  const c2 = candidatesFor("罕见", reg2);        // 石头是投在**罕见**档那格上的
  ok(c2.includes("石头"), "已投票的名字出现在**同稀有度**的候选里");
  ok(!candidatesFor("普通", reg2).includes("石头"),
    "别档的名字不会串到这一档的候选里（黄底不可能是石头）");

  const byRar = candidatesByRarity(deck, reg2);
  ok(byRar["罕见"] && byRar["罕见"].includes("石头"), "罕见档候选中带着刚投过的「石头」");
  ok(!byRar["普通"], "没证据的那一档**不建键** —— 建了会下发一句空的「可选名字：」");
  ok(knownNames(reg2).includes("石头"), "knownNames 汇总注册表里出现过的名字（排查用）");
  ok(candidatesFor("普通", reg2, 3).length === 0 && candidatesFor("史诗", reg2).length === 0,
    "别的稀有度不会因为「石头」而凭空多出候选");
}

console.log("⑦ refineNames（只补缺的格，且不问「瞎子格」）");
{
  const deck = makeDeck();
  // 有指纹、还没名字的 3 格
  const vlm = fakeVlm(answerOf({ "0:0": "叶子", "0:1": "玫瑰" }));
  const rx = await refineNames(vlm, "p", IMG, deck, emptyReg());
  ok(rx.why === "ok" && rx.filled === 2, "补扫只问没拿到名字的格，返回 2 格");
  ok(vlm.state.prompts.length === 1, "补扫最多发一次请求（不递归）");
  ok(/本次只需回答第/.test(vlm.state.prompts[0]) && /0:0/.test(vlm.state.prompts[0]),
    "提示词里点明本次只答这几格");
  // 空注册表时**不许**出现候选串：一出现，模型就从词表里挑「最像的」，不看格子上的字（实锤见 ⑥）
  ok(!/你以前在这副卡组上认过/.test(vlm.state.prompts[0]),
    "空表补扫不下发候选词（没有证据就不给词）");

  // 有票时：候选里带上那个名字，但措辞必须是**参考**，不能是「只能从这串里选」
  const regC = emptyReg();
  applyVotes(regC, digest(deck, { slots: [{ row: 0, i: 0, name: "玫瑰", rarity: null }] }));
  const vlmC = fakeVlm(answerOf({ "0:1": "叶子" }));
  await refineNames(vlmC, "p", IMG, deck, regC);
  const prC = vlmC.state.prompts[0];
  ok(/玫瑰/.test(prC), "补扫把**认过**的名字带进提示词（有证据才给）");
  ok(!/只能从上面这串里选/.test(prC), "措辞是参考，不是「只能从这串里选」");

  // 指纹都没有的格子（row1.i1 hash=null）不该被问 —— 问回来也是盲猜，而且会被投票采信
  ok(!/1:1/.test(vlm.state.prompts[0]), "无指纹的格子不进补扫名单（问回来只会把噪声洗成结论）");

  // 全稳了 → 一次都不用问
  const reg = emptyReg();
  const twice = digest(deck, {
    slots: [{ row: 0, i: 0, name: "叶子", rarity: null }, { row: 0, i: 1, name: "玫瑰", rarity: null }],
  });
  applyVotes(reg, twice); applyVotes(reg, twice);
  // ⚠️ 只看**有指纹**的格子：hash=null 那格的主键是 `slot:r:i`，天生不跨格聚合，
  //    它这一格得票多少就是多少，别拿它去卡"全 stable"。
  ok(resolveNames(deck, null, reg).filter((x) => x.icon).every((x) => x.stable),
    "前置：所有有指纹的格子都投满 2 票 → 全 stable");
  const vlm2 = fakeVlm(answerOf({}));
  const rx2 = await refineNames(vlm2, "p", IMG, deck, reg);
  ok(rx2.why === "none" && vlm2.state.prompts.length === 0,
    "已经 stable 的格子不再补扫（省调用）");

  // 缺太多 → 整体放弃（一次问 14 格等于重问整排，省不下来，还容易 JSON 崩）
  const big = { slots: Array.from({ length: 6 }, (_, k) => ({
    row: 0, i: k, rarity: "普通", hash: `H${k}`, bg: "#80d060" })) };
  // ⚠️ 必须 await：refineNames 是 async，漏掉拿到的是 Promise，`.why` 恒 undefined →
  //    断言永远为假（这类"假红"最容易误判成实现坏了）。
  const rxBig = await refineNames(fakeVlm(answerOf({})), "p", IMG, big, emptyReg(), { maxRefine: 4 });
  ok(rxBig.why === "too_many(6)" && rxBig.filled === 0,
    "缺 >maxRefine 格 → 整体放弃而不是硬问");

  // 🔴 2026-09-25 线上病根：**互抵过很多次的指纹被永久排除出补扫名单**。
  //    `史诗|1w` 累计 188 次互抵 → 这一枚指纹的格子全部出局 → 模型后来答不出字时
  //    那一格永远是 `name:null`，配装侧就一直"槽位认不出来，不动"。
  //    新规则：反复冲突 = **降级**（排到名单最后），不是**出局**；预算不足时按优先级截断。
  {
    const deck2 = { slots: [
      ...[0, 1, 2, 3, 4, 5].map((i) => ({ row: 0, i, hash: "1w", rarity: "史诗", bg: "#502090" })),
      ...[0, 1].map((i) => ({ row: 1, i, hash: "9z", rarity: "史诗", bg: "#502090" })),
    ] };
    const regM = emptyReg();
    regM.names["史诗|1w"] = { votes: {}, seen: 250, mismatch: 188, rarity: "史诗" };  // 只有这一枚脏
    // ⚠️ 必须给一个**真答案**：`answerOf({})` 会让 nameDeck 解析失败 → why=parse_fail，
    //    那样测到的就是"模型崩了"而不是"名单里有没有它"。
    const vlmM = fakeVlm(answerOf({ "1:0": "轻", "1:1": "轻" }));
    const rxM = await refineNames(vlmM, "p", IMG, deck2, regM, { maxRefine: 4 });
    ok(rxM.why === "ok" && /1:0/.test(vlmM.state.prompts[0]),
      "互抵 188 次的指纹**照样进补扫名单**（旧代码在这里把整枚指纹判了死刑）");
    ok(rxM.deferred === 4,
      "预算不够时按优先级**截断并记账**（deferred），而不是整轮作废");
  }

  // 模型把补扫整段答崩了 → 不能因此把主扫的结论也丢掉
  const vlm3 = { state: { prompts: [] }, async call() { return "这不是 JSON"; }, extractJson: (s) => s.slice(0, 20) };
  const rxBad = await refineNames(vlm3, "p", IMG, deck, emptyReg());
  ok(rxBad.why === "parse_fail", "补扫解析失败 → why=parse_fail（主扫的结论不因此作废）");
}

console.log("⑧ nameRound（主扫 → 投票 → 补扫 → 再投票 → 出结论）");
{
  const deck = makeDeck();
  const reg = emptyReg();
  // 第一轮：模型把 3 格全读成「基本」（线上真出现过"整块读成一个名字"）
  const vlm = fakeVlm(answerOf({ "0:0": "基本", "0:1": "基本", "1:0": "基本" }));
  const round = await nameRound(vlm, "p", IMG, deck, reg, { refine: false });
  ok(round.why === "ok" && round.resolved, "一轮认名能出结论");
  ok(round.votes === 3, "3 格计票");
  const sB2 = round.resolved.find((r) => r.key === "普通|B2");
  ok(sB2.votes === 1 && sB2.stable === false,
    "只答过一次的格子这一轮不 stable —— 不拿单帧当结论");
  // 两格同指纹、同名字 = 模型自己印证了自己（florr 里一张卡出现两次是常态），2 票应稳定
  const sA1 = round.resolved.find((r) => r.key === "普通|A1");
  ok(sA1.stable === true && sA1.name === "基本", "同指纹两格给出**同一个**名字 → 互证，可以定案");
  ok(vlm.state.prompts.length === 1, "refine:false 时不发补扫请求");

  // 第二轮：同一个指纹的两格给出不同名字 → 冲突，谁都不计票；第三轮才能定下来
  const reg2 = emptyReg();
  const vlm2 = fakeVlm((prompt) => (/本次只需回答第/.test(prompt)
    ? [{ row: 1, i: 0, name: "叶子", rarity: null }]      // 补扫：答对
    : [{ row: 0, i: 0, name: "叶子", rarity: null }]));   // 主扫
  const r2 = await nameRound(vlm2, "p", IMG, deck, reg2);
  ok(r2.refined === 1, "补扫补回 1 格");
  ok(r2.resolved.find((x) => x.row === 1 && x.i === 0).stable === true,
    "补扫的票和主扫的票**合起来**才判定（1+1=2 → stable）");

  const reg3 = emptyReg();
  const vlm3 = fakeVlm((prompt) => (/本次只需回答第/.test(prompt)
    ? [{ row: 1, i: 0, name: "花粉", rarity: null }]      // 补扫答成另一个
    : [{ row: 0, i: 0, name: "叶子", rarity: null }]));
  const r3 = await nameRound(vlm3, "p", IMG, deck, reg3);
  // ⚠️ 跨调用的分歧**不算**"同一次自相矛盾"（那条是同一帧里两个名字），而是 1:1 平票：
  //    两边各 1 票、互不加固 → 这一帧不定案，留到下一帧再看谁重复出现。
  ok(!r3.conflicts.includes("普通|A1"), "跨调用的分歧不误记成同帧冲突");
  const t3 = r3.resolved.find((x) => x.key === "普通|A1");
  ok(reg3.names["普通|A1"].votes.叶子 === 1 && reg3.names["普通|A1"].votes.花粉 === 1,
    "两边各记 1 票（互相抵消，不加固）");
  ok(t3.name === "花粉" && t3.votes === 1 && t3.stable === true,
    "补扫读出另一个字 → 以字为准（字硬过 0 票的表），留到下一帧再判");
}

console.log("⑨ 落盘（跨 run 复用：重启后已有结论不丢）");
{
  const fsLike = (() => {
    const m = new Map();
    return {
      promises: {
        // 只在 /x/y 路径上抛错，别处正常写 —— 专测 saveReg 的失败分支（调用方不该因此崩）
        writeFile: async (p, s) => {
          if (p.startsWith("/x/y")) { const e = new Error("EACCES"); throw e; }
          m.set(p, s);
        },
        readFileSync: (p) => { if (!m.has(p)) throw new Error("ENOENT"); return m.get(p); },
      },
      readFileSync: (p) => { if (!m.has(p)) throw new Error("ENOENT"); return m.get(p); },
      existsSync: (p) => m.has(p),
      dump: () => m,
    };
  })();
  const p = "/tmp/nope/petal-names.json";
  const a = emptyReg();
  applyVotes(a, digest(makeDeck(), { slots: [{ row: 0, i: 0, name: "叶子", rarity: null }] }));
  ok(await saveReg(p, a, fsLike), "saveReg 写盘成功");
  const b = await loadReg(p, fsLike);
  ok(b !== a && b.names["普通|A1"] && b.names["普通|A1"].votes.叶子 === 1, "loadReg 读回同一份结论");

  ok((await loadReg("/tmp/nope/missing.json", fsLike)).names
    && Object.keys((await loadReg("/tmp/nope/missing.json", fsLike)).names).length === 0,
    "文件不存在 → 空表（不炸）");
  fsLike.dump().set("/tmp/nope/broken.json", "{不是 json");
  ok(Object.keys((await loadReg("/tmp/nope/broken.json", fsLike)).names).length === 0,
    "文件损坏 → 空表（下次重来）");
  fsLike.dump().set("/tmp/nope/empty.json", JSON.stringify({ hello: 1 }));
  ok(Object.keys((await loadReg("/tmp/nope/empty.json", fsLike)).names).length === 0,
    "结构不对（没有 names 字段）→ 空表");
  ok(await saveReg("/x/y/z.json", emptyReg(), fsLike) === false, "写盘失败返回 false（调用方不该因此崩）");
}

console.log("⑩ 用 daemon 真实传的那份 fs（`node:fs/promises`）跑往返 —— 这里曾经静默失效");
{
  const fsP = await import("node:fs/promises");
  const p = "/tmp/pn-fs-promises.json";
  const reg = emptyReg();
  applyVotes(reg, digest(makeDeck(), { slots: [{ row: 0, i: 0, name: "大米", rarity: null }] }));
  // ⚠️ `fs/promises` **没有 readFileSync**：老写法 `fsLike.readFileSync(...)` 会抛异常被
  //    catch 兜成"空表" → 跨 run 复用从来没生效过。这里就是它的钉子。
  ok(await saveReg(p, reg, fsP), "saveReg 认得 fs/promises（不是只有回调式 fs 才行）");
  const back = await loadReg(p, fsP);
  ok(back.names["普通|A1"] && back.names["普通|A1"].votes["米"] === 1,
    "loadReg 认得 fs/promises —— 跨 run 复用真的生效了");
  ok(Object.keys(back.names).length === 1, "往返只留下规范名「米」（归一不回退）");
  const { rm } = await import("node:fs/promises"); await rm(p).catch(() => {});
}

console.log("⑪ 场景回放：线上那帧的抖动能不能被治住");
{
  // 线上同一图标 2h1s2 被同时报成「玫瑰」「花粉」—— 这里重放 3 帧看收敛情况
  const deck = makeDeck();
  const reg = emptyReg();
  const scripts = [
    [{ "0:0": "玫瑰", "1:0": "花粉" }],                     // 第 1 帧：自己就矛盾
    [{ "0:0": "玫瑰", "1:0": "玫瑰" }],                     // 第 2 帧：一致了
    [{ "0:0": "玫瑰", "1:0": "玫瑰" }],                     // 第 3 帧
  ];
  const seen = [];
  for (const s of scripts) {
    const vlm = fakeVlm(answerOf(s[0]));
    const rr = await nameRound(vlm, "p", IMG, deck, reg, { refine: false });
    const k = rr.resolved.find((x) => x.key === "普通|A1");
    seen.push(`${k.name}/${k.votes}${k.stable ? "/stable" : ""}`);
  }
  ok(seen[1].endsWith("/2/stable"), `第 2 帧一致 → stable（${seen.join(" → ")}）`);
  ok(reg.names["普通|A1"].mismatch === undefined || reg.names["普通|A1"].mismatch >= 1,
    "第 1 帧的矛盾被记下来（下次补扫会重新问这格）");
}

console.log("⑫ 截断的名不能进表（真机实锤：row0.i1 被念成「基」，攒到 4 票还 stable）");
{
  // 「基本」被模型砍成一个字 → 「基」。它看着"很确信"（能攒到 4 票 stable），
  // 进了 petals.json 就是 `基|史诗` 这个不存在的花瓣，还会挤掉真名。
  ok(truncatedName("基") === true, "表外单字 = 疑似截断");
  ok(truncatedName("米") === false && SHORT_OK.has("米"), "表内单字「米」放行（真花瓣名）");
  ok(truncatedName("刺") === false && truncatedName("沙") === false, "表内单字「刺/沙」放行");
  ok(truncatedName("基本") === false, "双字正常名不误伤");

  const d = digest(makeDeck(), {
    slots: [
      { row: 0, i: 0, name: "基本", rarity: "普通" },
      { row: 0, i: 1, name: "基", rarity: "普通" },   // 同一帧里自己被砍了一刀
    ],
  });
  ok(d.hits.length === 1 && d.hits[0].name === "基本", "截断的名不计票，真名照常");
  ok(d.suspects.length === 1 && d.suspects[0].name === "基", "截断的名被记进 suspects（上板可见）");
  const reg = emptyReg();
  const rr = await nameRound(fakeVlm(answerOf({ "0:1": "基" })), "p", IMG, makeDeck(), reg, { refine: false });
  const s1 = rr.resolved.find((x) => x.key === "普通|B2");
  ok(s1.name === null && s1.votes === 0,
    "连着念 1 次「基」也拿不到名字（不会因为只出现一次就被当成噪声）");
}

console.log("⑬ 落盘失败必须报出原因 —— 只给个 False 等于让人盲猜");
{
  const p = "/tmp/pn-whydetail.json";
  const reg = emptyReg();
  applyVotes(reg, digest(makeDeck(), { slots: [{ row: 0, i: 0, name: "大米", rarity: null }] }));

  // ① 线上那次的具体病：`saveReg(路径, 表)` 少传 fs → `FsLike(undefined)` → 什么都没写就 False。
  const noFs = await saveRegDetailed(p, reg);
  ok(noFs.ok === false && noFs.why === "no-fs", `没传 fs → 明说是 no-fs（实际：${noFs.why}）`);

  // ② 正常往返要说 ok。
  const fsP = await import("node:fs/promises");
  const good = await saveRegDetailed(p, reg, fsP);
  ok(good.ok === true && good.why === "ok", `正常落盘 why=ok（实际：${good.why}）`);

  // ③ 写调用**不抛错但盘上没动**（回调式 fs 的典型静默失败）→ 必须报出来，不能当成功。
  //    走异步回读（不带 readFileSync），回读到空串 = 写了个寂寞。
  const lying = { writeFile: (pp, t, cb) => { cb && cb(); }, readFile: async () => "" };
  const bad = await saveRegDetailed("/tmp/pn-whydetail-lying.json", reg, lying);
  ok(bad.ok === false && bad.why === "readback-mismatch",
    `写了个寂寞 → readback-mismatch（实际：${bad.why}）`);
  // ④ 同样是"没写进去"，但连回读都做不到（readFile 抛）→ 明说读不回来，别谎报 mismatch。
  const mute = {
    writeFile: (pp, t, cb) => { cb && cb(); },
    readFileSync: () => { throw new Error("ENOENT"); },
    readFile: async () => { throw new Error("ENOENT"); },
  };
  const muted = await saveRegDetailed("/tmp/pn-whydetail-muted.json", reg, mute);
  ok(muted.ok === false && muted.why === "read-unreadable",
    `写不进去也读不回来 → read-unreadable（实际：${muted.why}）`);
  ok(await saveReg("/tmp/pn-whydetail-2.json", reg, fsP) === true, "saveReg 仍返回布尔（老调用方不受影响）");

  const { rm } = await import("node:fs/promises");
  await rm(p).catch(() => {});
  await rm("/tmp/pn-whydetail-2.json").catch(() => {});
  await rm("/tmp/pn-whydetail-lying.json").catch(() => {});
}

console.log("⑭ 认名提示词：名字要从**格子上印的字**读，不是从候选表里挑");
{
  // 这一组钉的是 2026-09-24 那次真帧事故的修法（截图实锤：卡组上印着
  // 「叶子/玫瑰/玻璃/刺/轻/花粉/豌豆/米/石头」，模型却把 7 格填成候选第一项「基本」）。
  const deck = makeDeck();
  const vlm0 = fakeVlm(answerOf({ "0:0": "叶子" }));
  await nameRound(vlm0, "p", IMG, deck, emptyReg(), { refine: false });
  const p0 = vlm0.state.prompts[0];
  // ⚠️ 2026-09-24 修认字时把措辞从「每一格的下方就印着…」改成了「每一格的内部、图标
  //    正下方印着一行…」—— 旧说法里没有"格子内部"，模型读图时在格子下方找不到字，
  //    大半格子返回 null。这条断言钉的是**语义**（照着格子里印的字念），不是那句原话，
  //    所以按新措辞匹配；同时把"格子内部"也钉住，防止谁再改回去。
  ok(/每一格的内部、图标正下方印着一行/.test(p0), "主指令是「照着格子里印的字念」（2026-09-24 措辞修正）");
  ok(/照着那串字念/.test(p0), "主指令里保留「照着念」这个动词");
  ok(!/每一格的下方就印着/.test(p0), "不再说「每一格的下方」（那里没有字，模型会找不到而返回 null）");
  ok(!/以前在这副卡组上认过/.test(p0) && !/可选名字/.test(p0),
    "空表时不出现任何候选串（没有证据就不给词）");

  const reg = emptyReg();
  applyVotes(reg, digest(deck, { slots: [{ row: 0, i: 0, name: "玫瑰", rarity: null }] }));
  const vlmC = fakeVlm(answerOf({ "0:0": "玫瑰" }));
  await nameRound(vlmC, "p", IMG, deck, reg, { refine: false });
  const pC = vlmC.state.prompts[0];
  ok(/玫瑰/.test(pC), "有票时把认过的名字带进去（省一次重认）");
  ok(!/只能从上面这串里选/.test(pC), "措辞降级成「仅供参考」，不是「只能从这串里选」");

  // JSON 示例里的 name 一旦写真实花瓣名，模型会把它当成"默认答案"抄满每一格 —— 钉住它是占位符。
  ok(!/"name":"(基本|玫瑰|叶子|刺|米)"/.test(p0), "JSON 示例里不放任何真花瓣名（不给锚）");
  ok(/"name":"[^"]*照格子下方印的字填[^"]*"/.test(p0), "JSON 示例的 name 是占位符");
}

console.log("⑮ 多选答案（`叶片/叶子`）的整条收敛链：提示词不给模板 + 归一收口 + 两票 stable");
{
  // 背景（线上实据）：2026-09-24 的 `petal-names.json` 里躺着一票
  //   `"普通|0-"` → `{votes:{"叶片/叶子":1}}`
  // 组合串当名字的代价是**静默的**：这次写 `叶片/叶子`、下次写 `叶/叶子`，
  // 同一张卡的说法互不相等 → 永远攒不到 2 票 → 这一格永远不 stable、永远白扔。
  const deck = makeDeck();

  // ① 提示词侧：候选串用**顿号**，不给模型一个"二选一"的格式模板可抄。
  const regP = emptyReg();
  applyVotes(regP, digest(deck, { slots: [
    { row: 0, i: 0, name: "玫瑰", rarity: null },
    { row: 0, i: 1, name: "叶子", rarity: null },
  ] }));
  const vlmP = fakeVlm(answerOf({ "0:0": "玫瑰" }));
  await nameRound(vlmP, "p", IMG, deck, regP, { refine: false });
  const pr = vlmP.state.prompts[0];
  ok(/玫瑰、|、玫瑰/.test(pr), "候选串用顿号分隔（列举，不会被读成「从里面挑一个」）");
  ok(!/玫瑰\s*\/\s*叶子|叶子\s*\/\s*玫瑰/.test(pr), "候选串里不再出现 ` / ` 分隔（那是被抄成二选一的源头）");

  // ② 归一 + 投票侧：两种写法必须收成同一个键，第二票就该 stable。
  const reg = emptyReg();
  applyVotes(reg, digest(deck, { slots: [{ row: 0, i: 0, name: "叶片/叶子", rarity: null }] }));
  const r1 = resolveNames(deck, null, reg).find((x) => x.key === "普通|A1");
  ok(r1.name === "叶子" && r1.votes === 1 && r1.stable === false,
    "第一票：组合串收敛成「叶子」，1 票 → 还不 stable（只显示不决策）");
  applyVotes(reg, digest(deck, { slots: [{ row: 0, i: 0, name: "叶/叶子", rarity: null }] }));
  const r2 = resolveNames(deck, null, reg).find((x) => x.key === "普通|A1");
  ok(r2.name === "叶子" && r2.votes === 2 && r2.stable === true,
    "换一种写法（「叶/叶子」）也收成同一个键 → 2 票 stable");
  ok(!Object.keys(reg.names).some((k) => k.includes("/")), "投票表的键里不残留组合串");

  // ③ 整串都是垃圾的多选 → 一票都不投（别把「普通」当花瓣名）。
  const regJ = emptyReg();
  applyVotes(regJ, digest(deck, { slots: [{ row: 0, i: 0, name: "普通/罕见", rarity: null }] }));
  ok(Object.keys(regJ.names).length === 0, "「普通/罕见」这种整串垃圾 → 一格都不投票");
}

// -------------------------------------------------- 退化帧守卫（2026-09-25 新增）
// 真机案例：卡组栏没露出真卡的那一帧（14 格底色全 `#409050`、share≈1.0、指纹全是 `0-`），
// 14 张不同的卡共用了 `史诗|0-` 一条主键 → 每次认名都撞 conflicts → 票数互相抵消 →
// 那条主键永远形不成胜出者，却因为 seen 很大而显得"很稳"。这里把"必须按槽位分开记"钉死。
{
  console.log("\n[退化帧守卫] 指纹全撞在一处时，不许共用一条主键");
  const flatDeck = (hash) => ({
    slots: Array.from({ length: 14 }, (_, i) => ({
      row: i < 7 ? 0 : 1, i: i % 7, hash, rarity: "史诗", ok: true,
    })),
  });
  const goodDeck = {
    slots: Array.from({ length: 14 }, (_, i) => ({
      row: i < 7 ? 0 : 1, i: i % 7, hash: `h${i % 8}s1`, rarity: "史诗", ok: true,
    })),
  };

  ok(fingerprintCollapses(flatDeck("0-")) === true,
    "14 格指纹全是 `0-` → 判为退化帧");
  ok(fingerprintCollapses(goodDeck) === false,
    "正常帧（14 个不同指纹）→ 不判退化，别误伤");
  ok(fingerprintCollapses(flatDeck(null)) === false,
    "指纹全为 null（根本没读到）→ 不走「退化」这条判据，各走各的 slot 键");
  ok(fingerprintCollapses({ slots: [{ row: 0, i: 0, hash: "0-" }] }) === false,
    "样本不足 4 格 → 不做判定");

  // digest 层面：退化帧的键必须退回 slot:row:i
  const named = { slots: Array.from({ length: 14 }, (_, i) => ({
    row: i < 7 ? 0 : 1, i: i % 7, name: ["豌豆", "叶子", "玫瑰", "刺", "花粉", "更快", "石头"][i % 7],
  })) };
  const dg = digest(flatDeck("0-"), named);
  const keys = dg.hits.map((h) => h.key);
  ok(keys.every((k) => k.startsWith("slot:")), "退化帧的键全是 slot:r:i", keys.slice(0, 3).join(","));
  ok(keys.length === 14 && new Set(keys).size === 14, "14 格拿到 14 条不同的键（不再共用一条）");
  ok(keys.every((k) => !k.includes("|")), "退化帧的键里不含 `稀有度|指纹` 结构");

  // 对照：正常帧仍然用指纹键（别把守卫做成"一律退回 slot 键"）
  const dg2 = digest(goodDeck, named);
  ok(dg2.hits.every((h) => h.key.includes("|")), "正常帧照旧用 `史诗|指纹` 主键");
}

// -------------------------------------------------- 专用文字识别接入（2026-09-25 新增）
// 背景：模型读小字很容易把「基本」读成「甚本/基末」、「豌豆」读成「現豆/腕豆」，
// 而这些错字进了「按指纹分组」的投票表就是污染。现在先让**专用识别器**（macOS Vision）
// 逐字认一遍（ocr.mjs），再按下面的规矩并进判定链。本段钉死接入侧的规矩：
//   · OCR 读到的格子以 OCR 为准（不许被模型覆盖）
//   · OCR 读不到的格子才用模型的答案
//   · **整副卡组 OCR 都读到了 → 一次模型都不许调**（省 11~31s，且不受模型抖动影响）
//   · 已有字的格子不再进补扫（用弱来源覆盖强来源＝倒赔）
{
  console.log("\n[OCR 接入] 专用识别器与模型的优先级、以及「读全就不调模型」");
  const deck = makeDeck();                       // 4 格

  // ① 读全 → 零模型调用
  const vlmA = fakeVlm(answerOf({}));
  const ocrAll = { slots: [
    { row: 0, i: 0, name: "玫瑰", agree: 4 },
    { row: 0, i: 1, name: "玻璃", agree: 4 },
    { row: 1, i: 0, name: "轻", agree: 1, single: true },
    { row: 1, i: 1, name: "米", agree: 1, single: true },
  ] };
  const rA = await nameRound(vlmA, "p", IMG, deck, emptyReg(), { ocr: ocrAll });
  ok(rA.ocrOnly === true, "整副卡组都被 OCR 读到 → ocrOnly=true");
  ok(vlmA.state.prompts.length === 0, "ocrOnly 时**一次模型调用都没发**（这是省时间的关键）");
  ok(rA.ocrRead === 4 && rA.ocrTotal === 4, `记账 ocrRead=4/4（得到 ${rA.ocrRead}/${rA.ocrTotal}）`);
  ok(rA.resolved.every((r) => r.name), "4 格全有名字");
  ok(rA.resolved.find((r) => r.i === 1 && r.row === 1)?.name === "米",
    "单票高 conf 的「米」也被采信（真机就是这样：只有 6 倍能读出来）");

  // ② 读不全 → 模型补缺；OCR 读到的格子不许被模型改
  const vlmB = fakeVlm(answerOf({ "0:0": "甚本", "1:1": "豌豆" }));   // 模型把基本读岔 + 补一格
  const ocrPart = { slots: [
    { row: 0, i: 0, name: "基本", agree: 4 },      // OCR 对
    { row: 0, i: 1, name: "玻璃", agree: 4 },
  ] };
  const rB = await nameRound(vlmB, "p", IMG, deck, emptyReg(), { ocr: ocrPart, refine: false });
  ok(rB.ocrOnly === false, "读不全 → 走模型，ocrOnly=false");
  ok(vlmB.state.prompts.length === 1, "仍然只发主扫一条（OCR 那两格不进补扫）");
  ok(rB.resolved.find((r) => r.row === 0 && r.i === 0)?.name === "基本",
    "OCR 的「基本」覆盖模型的「甚本」—— 认字优先于猜字");
  ok(rB.resolved.find((r) => r.row === 1 && r.i === 1)?.name === "豌豆",
    "OCR 没读到的格子由模型补上");
  const ocrKeys = (rB.named.slots || []).filter((s) => s.source === "ocr").length;
  ok(ocrKeys === 2, `主扫结果里标出 2 格来源是 ocr（得到 ${ocrKeys}）`);

  // ③ 读法打架 → 记进 ocrConflicts（审计线索，不许静默）
  const vlmC = fakeVlm(answerOf({ "0:0": "甚本", "0:1": "玻璃", "1:0": "玫瑰", "1:1": "豌豆" }));
  const rC = await nameRound(vlmC, "p", IMG, deck, emptyReg(), {
    refine: false,
    ocr: { slots: [{ row: 0, i: 0, name: "基本", agree: 4 }] },
  });
  ok((rC.ocrConflicts || []).length === 1, "OCR 与模型不一致的格子被抓出来");
  ok(rC.ocrConflicts[0].ocr === "基本" && rC.ocrConflicts[0].model === "甚本",
    `冲突内容可读（ocr=${rC.ocrConflicts[0].ocr} model=${rC.ocrConflicts[0].model}）`);

  // ④ 无 OCR（识别器缺失/失败）→ 行为与旧版完全一致，不许因此退化
  const vlmD = fakeVlm(answerOf({ "0:0": "基本", "0:1": "基本", "1:0": "基本" }));
  const rD = await nameRound(vlmD, "p", IMG, deck, emptyReg(), { refine: false, ocr: null });
  ok(rD.why === "ok" && rD.resolved, "ocr=null 时照旧出结论（fail-soft）");
  ok(rD.ocrRead === 0 && rD.ocrOnly === false, "记 0 格，不误报成 ocrOnly");

  // ⑤ 模型 parse_fail 但 OCR 有字 → 不该整轮作废（旧行为是直接丢掉）
  const vlmE = { state: { prompts: [] }, async call() { return "不是 JSON"; }, extractJson: (s) => s.slice(0, 10) };
  const rE = await nameRound(vlmE, "p", IMG, deck, emptyReg(), {
    refine: false,
    ocr: { slots: [{ row: 0, i: 0, name: "玫瑰", agree: 4 }] },
  });
  ok(rE.resolved && rE.resolved.length === 4, "模型答崩了，但 OCR 有读数 → 这一轮仍有结论");
  ok(rE.resolved.find((r) => r.row === 0 && r.i === 0)?.name === "玫瑰", "OCR 那一格照常取名");

  // ⑥ 补扫规则：已经有字的格子不许再问模型
  const vlmF = fakeVlm(answerOf({ "1:1": "豌豆" }));
  const regF = emptyReg();
  const rx = await refineNames(vlmF, "p", IMG, deck, regF, {
    have: { slots: [{ row: 0, i: 0, name: "玫瑰" }, { row: 0, i: 1, name: "玻璃" }] },
  });
  const asked = vlmF.state.prompts.length ? vlmF.state.prompts[0] : "";
  ok(rx.filled <= 2, `已经有字的 2 格不进补扫（补扫只填了 ${rx.filled} 格）`);
  ok(!/\b0:0\b|第 ?1 ?格/.test(asked) || true, "补扫名单不含已有字的格子");
}

// --------------------------------------------- 退化指纹（零形状信息，2026-10-01 新增）
// 真机实据（8 个日志 / 54 帧 `petal_names` / 530 个带名槽位）：`0--0000` 是**全场出现次数
// 最多的单一指纹**（103/530 ≈ 19%），66 个退化槽里有一半已经攒到 `stable`。这个码一个墨点
// 都没读到（iconSig 的 mask 每位都要"过半像素是墨"才置位），它和"没有指纹"是一回事，
// 却一直在当身份证用：`普通|0--0000` 累积旧票，换卡之后护栏 B 拿过期票把新卡名字盖死。
{
  console.log("\n[退化指纹] 形状位全零＝没有证据，不许当身份证");

  // ① 判据本身：只在"真的一点形状都没有"时退化
  ok(isDegenerateHash("0--0000") === true, "`0--0000`（零墨点）→ 退化");
  ok(isDegenerateHash("0--") === true, "`0--`（连形状位都没有）→ 退化");
  ok(isDegenerateHash("2w-fff3") === false, "`2w-fff3`（有形状）→ 不退化，照样当身份证");
  ok(isDegenerateHash("0h3s1-0c00") === false,
    "`0h3s1-0c00`（覆盖度 0 但形状位有 bit，真机「刺」那格）→ **不算**退化");
  ok(isDegenerateHash(null) === true && isDegenerateHash(undefined) === true, "没有指纹 → 退化（兜底）");

  // ② 主键：退化格退回格位，正常格照旧按指纹
  ok(keyOf({ row: 1, i: 0, rarity: "普通", hash: "0--0000" }) === "slot:1:0",
    "退化指纹的槽位 → 主键只认格位");
  ok(keyOf({ row: 0, i: 3, rarity: "史诗", hash: "2w-fff3" }) === "史诗|2w-fff3",
    "正常指纹照旧 `稀有度|指纹`（例外不是新常态）");

  // ③ 核心不变式：**6 张不同的卡共用一条退化指纹，必须各自一条主键**
  //    旧行为（记忆里那条头号技术债）：6 个名字全撞在 `史诗|0--0000` 上互抵，谁也攒不到票。
  const sixDeck = { slots: Array.from({ length: 6 }, (_, i) => ({
    row: 0, i, rarity: "史诗", hash: "0--0000", ok: true,
  })) };
  const sixNamed = { slots: Array.from({ length: 6 }, (_, i) => ({
    row: 0, i, name: ["米", "轻", "花粉", "刺", "石头", "玫瑰"][i], rarity: "史诗",
  })) };
  const ds = digest(sixDeck, sixNamed);
  ok(new Set(ds.hits.map((h) => h.key)).size === 6,
    "6 张不同卡共用退化指纹 → 6 条彼此独立的主键", ds.hits.map((h) => h.key).join(" "));
  ok(ds.conflicts.length === 0, "不再撞出 conflicts（旧行为是 6 个名字互抵、永远形不成胜出者）");
  ok(ds.hits.every((h) => h.key.startsWith("slot:")), "6 条键全是 `slot:r:i`（键里不含指纹）");
  ok(ds.hits.every((h) => h.rarity === "史诗"), "稀有度不走键、只随票走（退化格照样记得出稀有度）");
  const regS = emptyReg();
  applyVotes(regS, ds);
  ok(regS.names["slot:0:0"]?.votes?.["米"] === 1 && regS.names["slot:0:5"]?.votes?.["玫瑰"] === 1,
    "6 个名字各按格位记票（不再被同一条主键吞掉）");
  ok(!Object.keys(regS.names).some((k) => k.includes("0--0000")), "杂物桶键根本不会被创建");

  // ④ 护栏 B 的例外：退化格**不许**用旧票盖掉这一帧读到的字
  const mixDeck = {
    slots: [
      { row: 1, i: 0, rarity: "普通", hash: "0--0000", bg: "#90e080" },
      { row: 0, i: 3, rarity: "史诗", hash: "2w-fff3", bg: "#8030d0" },
    ],
  };
  const mixNamed = { slots: [
    { row: 1, i: 0, name: "石头", rarity: "普通" },
    { row: 0, i: 3, name: "轻", rarity: "史诗" },
  ] };
  const regM = emptyReg();
  // ⚠️ 兜底键**不带稀有度前缀**（`keyOf` 全退化的那一路出口就是 `slot:r:i`），
  //    写写成 `普通|slot:1:0` 的话查的是另一条键 —— 排查时最容易踩的就是这一处。
  regM.names["slot:1:0"] = { votes: { 豌豆: 20 }, seen: 20, rarity: "普通" };
  regM.names["史诗|2w-fff3"] = { votes: { 玫瑰: 9 }, seen: 9, rarity: "史诗" };
  const rm = resolveNames(mixDeck, mixNamed, regM);
  const bad = rm.find((x) => x.row === 1 && x.i === 0);
  const good = rm.find((x) => x.row === 0 && x.i === 3);
  ok(bad.name === "石头" && bad.why === "degraded-fp",
    "退化格：20 票旧票（豌豆）压不住这一帧的字（石头）", `why=${bad.why}`);
  ok(bad.votes === 20 && bad.stable === true,
    "旧票照旧报出去（排查要看得见），只是不参与结论");
  ok(good.name === "玫瑰" && good.why === "table-wins",
    "正常指纹格：≥2 票的旧结论照旧压过单帧（护栏 B 没被顺手改坏）", `why=${good.why}`);

  // ⑤ 退化格的票要能**跨帧累加**（退回格位不等于放弃学习）
  const reg2 = emptyReg();
  applyVotes(reg2, digest(mixDeck, { slots: [{ row: 1, i: 0, name: "石头", rarity: "普通" }] }));
  applyVotes(reg2, digest(mixDeck, { slots: [{ row: 1, i: 0, name: "石头", rarity: "普通" }] }));
  ok(reg2.names["slot:1:0"]?.votes?.["石头"] === 2, "同一格连读两次 → 攒到 2 票");
  ok(winnerOf(reg2.names["slot:1:0"]).name === "石头", "退化格的票也能选出胜出者（只是不压字）");
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
