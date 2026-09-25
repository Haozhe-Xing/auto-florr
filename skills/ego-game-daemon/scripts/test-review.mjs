// ego-game-daemon / test-review.mjs —— 「像素提议 + 模型复核」这一层的回归测试。
//
// 跑法：node test-review.mjs      （纯 Node，不需要浏览器、不需要真模型）
//
// 为什么这层必须有测试：它做的事是**让模型推翻像素结论**，而"推翻"这两个字天生危险 ——
// 一旦"模型没答出来"被当成"模型反对"，就会把本来正确的像素结论全部推翻掉。
// 所以下面钉死的重点是：**复核不到 ≠ 否**。

import { readFileSync, existsSync } from "node:fs";
import { decodePng } from "../../ego-browser-core/scripts/pixels.mjs";
import { voteReadings, reconcile, reviewTally, askCrop, readNumberByCrop, reviewPanelOpen, reviewNodeInvested, readWithVotes, reviewScreenKind, SCREEN_KINDS, pickFromChoice, chooseTalentNode } from "./review.mjs";

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}

/** 造一个假 VLM：按顺序回放 answers；元素是 Error 就抛（模拟超时/网关抽风）。 */
function mkVlm(answers) {
  const st = { calls: 0, prompts: [], b64Lens: [] };
  return {
    st,
    async call(provider, b64, prompt) {
      st.calls += 1;
      st.prompts.push(prompt);
      st.b64Lens.push(b64.length);
      const a = answers[Math.min(st.calls - 1, answers.length - 1)];
      if (a instanceof Error) throw a;
      return a;
    },
    extractJson: (t) => t,   // 被测代码自己 JSON.parse，这里原样交回
  };
}

// ---------------------------------------------------------------- ① 多数票
console.log("[1] voteReadings：单发读数会抖，多读几次取多数");
{
  check("两票一致 → 认（这是最常见的路径）", voteReadings([13, 13], { min: 2 }) === 13);
  check("两票不一致 → 不认（返回 null，调用方必须收手）", voteReadings([13, 10], { min: 2 }) === null);
  check("三票里有两票一致 → 认那一票", voteReadings([13, 10, 13], { min: 2 }) === 13);
  check("三票全不同 → 不认", voteReadings([13, 10, 12], { min: 2 }) === null);
  check("两两并列（13,13,10,10）→ 不认，有歧义就不猜", voteReadings([13, 13, 10, 10], { min: 2 }) === null);
  check("null / NaN 直接丢掉（= 没读到，**绝不能当 0**）",
    voteReadings([null, NaN, 13, 13], { min: 2 }) === 13 && voteReadings([null, NaN], { min: 2 }) === null);
  check("只有读数 0 也是有效值（0 不等于「读不到」）", voteReadings([0, 0], { min: 2 }) === 0);
  check("单发时行为与老代码一致（原样返回）—— 保证可以无痛替换",
    voteReadings([7], { min: 2 }) === 7 && voteReadings([null], { min: 2 }) === null);
  check("min 不会被读数个数卡住（读 1 次也能出结果）", voteReadings([5], { min: 3 }) === 5);
}

// ---------------------------------------------------------------- ② 冲突裁决 + KPI
console.log("\n[2] reconcile：像素与模型冲突时谁说了算（玩家口径：以模型为准）");
{
  const a = reconcile(false, true);
  check("冲突 → 以模型为准，并标出 overruled", a.value === true && a.source === "model-overruled-pixel" && a.overruled === true);
  const b = reconcile(true, false);
  check("反方向同理", b.value === false && b.overruled === true);
  const c = reconcile(false, null);
  check("**模型没答 → 退回像素**（复核不到 ≠ 模型反对，这是全层最重要的一条）",
    c.value === false && c.source === "pixel" && c.overruled === false);
  const d = reconcile(true, null);
  check("模型没答 + 像素为真 → 也照样用像素", d.value === true && d.source === "pixel");
  const e = reconcile(null, true);
  check("像素本来就没值（没判据/量不出）→ 用模型的，不算「推翻」", e.value === true && e.source === "model" && e.overruled === false);
  check("两边一致 → source=agree，不算推翻", reconcile(true, true).source === "agree" && reconcile(true, true).overruled === false);
  check("可以显式改成以像素为准（preferModel:false）",
    reconcile(false, true, { preferModel: false }).value === false);

  const t = reviewTally([
    { model: true, overruled: true }, { model: true, source: "agree" }, { model: null }, { model: false, overruled: true },
  ]);
  check("reviewTally 数得对：复核 3 次 / 推翻 2 次 / 一致 1 次 / 模型没答 1 次",
    t.reviews === 3 && t.overruled === 2 && t.agree === 1 && t.noAnswer === 1, JSON.stringify(t));
  check("**model:false 不能被当成「没答」**（false 是有效答案！）", reviewTally([{ model: false }]).reviews === 1);
}

// ---------------------------------------------------------------- ③ 真图裁剪（不调真模型，但走真像素）
console.log("\n[3] askCrop：真的裁剪+放大出去了吗（用真面板截图验）");
{
  const fx = new URL("../fixtures/talents/panel-florr-2026-09-19.png", import.meta.url);
  if (!existsSync(fx)) {
    console.log("  - 跳过：fixtures/talents/panel-florr-2026-09-19.png 不在");
  } else {
    const img = decodePng(readFileSync(fx));
    const box = [95, 185, 325, 245];          // 天赋点数框
    const v1 = mkVlm(['{"n": 13}']);
    const n = await readNumberByCrop(v1, { model: "m" }, img, box, { scale: 4 });
    check("读到数字并解析成 number", n === 13, String(n));
    check("真的发出去了一张裁剪图（b64 非空）", v1.st.b64Lens[0] > 1000, String(v1.st.b64Lens[0]));

    const vA = mkVlm(['{"n": 1}']);
    const vB = mkVlm(['{"n": 1}']);
    await readNumberByCrop(vA, { model: "m" }, img, box, { scale: 1 });
    await readNumberByCrop(vB, { model: "m" }, img, box, { scale: 4 });
    // 只断言「更大」，不卡倍数：PNG 是有损压缩，像素面积 ×16 不等于字节数 ×16
    //（实测 5868 → 9852，1.68×）。真正要防的退化是「scale 被忽略」——那时两边相等。
    check("放大倍数真的生效（scale=4 的图比 scale=1 大）—— 整屏丢过去问是不行的",
      vB.st.b64Lens[0] > vA.st.b64Lens[0], `${vA.st.b64Lens[0]} → ${vB.st.b64Lens[0]}`);

    const vBad = mkVlm(['我看不清']);   // 非 JSON
    check("模型回的不是 JSON → null（不是 0、不是 NaN）",
      await readNumberByCrop(vBad, { model: "m" }, img, box) === null);
    const vNull = mkVlm(['{"n": null}']);
    check("模型明说看不出 → null", await readNumberByCrop(vNull, { model: "m" }, img, box) === null);
    const vThrow = mkVlm([new Error("timeout")]);
    check("模型抛异常（超时/网关抽风）→ null，不冒泡", await readNumberByCrop(vThrow, { model: "m" }, img, box) === null);
    check("没有 vlm / 没有 provider / 没有图 / 没有框 → 一律 null（不猜）",
      await askCrop(null, { model: "m" }, img, box, "x") === null
      && await askCrop(v1, null, img, box, "x") === null
      && await askCrop(v1, { model: "m" }, null, box, "x") === null
      && await askCrop(v1, { model: "m" }, img, null, "x") === null);
  }
}

// ---------------------------------------------------------------- ④ 领域封装：面板开没开
console.log("\n[4] reviewPanelOpen：海水骗过像素判据的那次事故，靠它兜");
{
  const fakeImg = { width: 100, height: 100, bpp: 3, data: Buffer.alloc(100 * 100 * 3, 200) };
  const box = [10, 10, 90, 90];

  const vOpen = mkVlm(['{"open": true}']);
  const r1 = await reviewPanelOpen(vOpen, { model: "m" }, fakeImg, box, { pixelOpen: false, label: "背包/卡组面板" });
  check("像素说没开、模型说开着 → **以模型为准**（保住那批真格子，不再得出「无需改动」）",
    r1.open === true && r1.overruled === true && r1.source === "model-overruled-pixel", JSON.stringify(r1));
  check("提示词里点明了要区分「面板」和「海面/草地/怪物」",
    /海面|草地|怪物/.test(vOpen.st.prompts[0]) || /面板边框/.test(vOpen.st.prompts[0]));

  const vClosed = mkVlm(['{"open": false}']);
  const r2 = await reviewPanelOpen(vClosed, { model: "m" }, fakeImg, box, { pixelOpen: true });
  check("反方向冲突 → 也以模型为准（丢弃假格子）", r2.open === false && r2.overruled === true);

  const vJunk = mkVlm(['{"open": "maybe"}']);   // 不是布尔
  const r3 = await reviewPanelOpen(vJunk, { model: "m" }, fakeImg, box, { pixelOpen: false });
  check("模型答了个非布尔 → 当「没答」，退回像素结论", r3.open === false && r3.overruled === false && r3.model === null);

  const r4 = await reviewPanelOpen(mkVlm(['{"open": true}']), { model: "m" }, fakeImg, null, { pixelOpen: false });
  check("没有面板框（没配判据的游戏）→ 不花这次调用，直接返回像素结论", r4.open === false && r4.model === null);
}

// ---------------------------------------------------------------- ⑤ 领域封装：节点是否已投资
console.log("\n[5] reviewNodeInvested：天赋那格点过没有（按错=撤销玩家的天赋）");
{
  const node = { cx: 100, cy: 100, w: 64, h: 64 };
  const vInv = mkVlm(['{"invested": true}']);
  const r1 = await reviewNodeInvested(vInv, { model: "m" }, { width: 200, height: 200, bpp: 3, data: Buffer.alloc(200 * 200 * 3, 150) }, node, { pixelInvested: null });
  check("像素量不出、模型说已投资 → invested=true（这一格绝不能按）", r1.invested === true && r1.source === "model");
  // 2026-09-21 四次修订（**三档**最终版，依据"整帧逐候选"量的 chroma + **帧对差分**实测）：
  //   · **中性灰 [108,108,108]，chroma 恒为 0** = **锁定**（按了什么都不发生，944 次实测）；
  //   · **暗彩色**（暗绿 [116,143,108]=35 / 暗蓝紫 [96,96,137]=41 / 暗橄榄 [147,142,104]=43 …）
  //     = **已解锁、还没投资 = 最该按的那一档**（实测带 35~52）；
  //   · **亮彩色**（亮绿 [142,233,112]=121）= **已投资**，按下去只会撤销（实测带 ≥121）。
  // 决定性证据：`1789869373693-talent-open` → `1789869377145-talent-after`，节点 (417,566)
  // 由 [142,233,112](121) 变 [116,143,108](35)，同事件点数 15→18→20 **上涨** ⇒ 发亮 = 已投资。
  // ⚠️ 前三版都错：先是"鲜艳=未投资"（样本被面板红底(113)/花朵图形(142) 污染）；
  //    再改成两档"灰=未投资可点"，又把**锁定**当成了**未投资** → 只按灰节点、一点没花出去。
  //    而 reviewNodeInvested 的 `reconcile` 是**模型可推翻像素**（preferModel），
  //    所以提示词写偏 = 模型把像素的正确结论也带偏。
  // ⚠️ 也不要以"有没有数字徽章"为准：面板里**每个节点都挂着红字数字**，它不区分状态。
  // ⚠️ 只断言"提到中性灰"不够（两档版也这么说）——必须同时钉住「暗彩色 = 最该按」这一档。
  check("提示词里的方向是**三档**：中性灰=锁定 / 暗彩色=最该按 / 亮彩色=已投资别按（写偏就会推翻像素结论）",
    /中性灰/.test(vInv.st.prompts[0]) && /锁定/.test(vInv.st.prompts[0])
    && /暗彩色/.test(vInv.st.prompts[0]) && /最该按/.test(vInv.st.prompts[0])
    && /亮彩色/.test(vInv.st.prompts[0]) && /已经投资过/.test(vInv.st.prompts[0]));
  check("明确警告**别只看角上有没有数字**（实测三种节点的角上都挂着数字）",
    /别只看/.test(vInv.st.prompts[0]) && /数字/.test(vInv.st.prompts[0]));
  const r2 = await reviewNodeInvested(mkVlm(['{"invested": false}']), { model: "m" }, { width: 200, height: 200, bpp: 3, data: Buffer.alloc(200 * 200 * 3, 150) }, node, { pixelInvested: null });
  check("模型说还没投资 → false（可以按）", r2.invested === false);
  const r3 = await reviewNodeInvested(mkVlm([new Error("boom")]), { model: "m" }, { width: 200, height: 200, bpp: 3, data: Buffer.alloc(200 * 200 * 3, 150) }, node, { pixelInvested: null });
  check("模型挂掉 → invested=null（调用方必须退回原行为，而不是把节点判成「已投资」而永远不点）",
    r3.invested === null && r3.model === null && r3.source === "pixel");
}

// ---------------------------------------------------------------- ⑥ 带投票的读数
console.log("\n[6] readWithVotes：把单发读数升级成多次读投票");
{
  let seq = [13, 13];
  const r1 = await readWithVotes(async () => seq.shift() ?? null, { count: 2, min: 2 });
  check("两读一致 → 出结果", r1 === 13);
  let seq2 = [13, 10];
  const r2 = await readWithVotes(async () => seq2.shift() ?? null, { count: 2, min: 2 });
  check("两读不一致 → null（宁可收手，也不拿一个可能是错的数字去裁决）", r2 === null);
  let seq3 = [13, 10, 13];
  const r3 = await readWithVotes(async () => seq3.shift() ?? null, { count: 3, min: 2 });
  check("读三次、两票一致 → 取多数", r3 === 13);
  let n = 0;
  await readWithVotes(async () => { n += 1; return 1; }, { count: 3, min: 2 });
  check("count 真的读满 3 次", n === 3, String(n));
}

// ---------------------------------------------------------------- ⑦ 源码级：接线必须真的接上
console.log("\n[7] 接线自检：这层到底接进天赋/装备了没有");
{
  const tsrc = readFileSync(new URL("./talents.mjs", import.meta.url), "utf8");
  const lsrc = readFileSync(new URL("./loadout.mjs", import.meta.url), "utf8");

  check("talents.mjs 引入了复核层", /from "\.\/review\.mjs"/.test(tsrc));
  check("开局点数读数**多读投票**（votes，默认 2）", /votes: T\.pointsVotes \?\? 2/.test(tsrc));
  check("按压前：像素量不出状态时问模型（reviewNodeInvested）—— 判据是 state==null（三档里的「不作判断」）",
    /beforeFill\.state == null && out\.modelReviews < revBudget/.test(tsrc));
  check("按压后：像素见证说不准时问模型（pix == null → 复核）", /if \(pix == null && out\.modelReviews < \(T\.maxReviews \?\? 4\)\)/.test(tsrc));
  check("复核有**预算封顶**（不能变成每步都问）", /T\.maxReviews \?\? 4/.test(tsrc));
  check("复核的账会进 reason（复核 N 次 / 推翻像素 M 次）",
    /模型复核 \$\{out\.modelReviews\} 次（推翻像素结论 \$\{out\.modelOverruled\} 次）/.test(tsrc));
  check("out 里初始化了 modelReviews / modelOverruled", /modelReviews: 0, modelOverruled: 0/.test(tsrc));
  check("readBackpack：面板判据与格子检测冲突时**先问模型再丢弃**", /模型复核说「\$\{rv\.model == null/.test(tsrc));
  check("readBackpack 把复核账带了出去（modelReviews / reviewLog）", /modelReviews, modelOverruled, reviewLog/.test(tsrc));

  check("loadout.mjs 把复核账写进自己的日志", /bp\.reviewLog\?\.length/.test(lsrc));
  check("loadout.mjs：认不出的槽位换大框高倍**再让模型认一次**", /换大框高倍\*\*再让模型认一次\*\*/.test(lsrc));
  check("这次补认有预算（idRetryCap，默认 3）", /idRetryCap \?\? L\.idRetryCap \?\? 3/.test(lsrc));
  check("loadout 的 out 里也有复核账，并进 reason", /modelReviews: 0, modelOverruled: 0/.test(lsrc) && /模型复核 \$\{out\.modelReviews\} 次（推翻像素/.test(lsrc));
}

// ---------------------------------------------------------------- ⑧ 诊断：让模型看一眼整帧
console.log("\n[8] reviewScreenKind：整帧诊断（**只记证据，不参与分支**）");
{
  // 故意用一张"噪声图"而不是纯色：纯色 PNG 压得太小，没法用它证明"整帧真的发出去了"
  const raw = Buffer.alloc(320 * 180 * 3);
  for (let k = 0; k < raw.length; k++) raw[k] = (k * 37 + ((k / 3) | 0)) % 256;
  const fullImg = { width: 320, height: 180, bpp: 3, data: raw };

  const vGame = mkVlm(['{"kind": "game"}']);
  const r1 = await reviewScreenKind(vGame, { model: "m" }, fullImg);
  check("游戏内 → kind=game", r1 && r1.kind === "game" && r1.source === "model");
  check("发出去的是**整帧**（不是切一小块）", /整屏/.test(vGame.st.prompts[0]) && vGame.st.b64Lens[0] > 1000,
    String(vGame.st.b64Lens[0]));
  check("提示词把 7 个类别都写清了（枚举，不是让模型自由发挥）",
    SCREEN_KINDS.every((k) => vGame.st.prompts[0].includes(k)));

  const rOff = await reviewScreenKind(mkVlm(['{"kind": "other"}']), { model: "m" }, fullImg);
  check("other = **跑偏到别的网页**那一类（自愈链最想知道的就是它）", rOff && rOff.kind === "other");

  check("模型明说看不出（kind=null）→ null（当「没答」处理，不能拿它当结论）",
    await reviewScreenKind(mkVlm(['{"kind": null}']), { model: "m" }, fullImg) === null);
  check("模型自由发挥了个没见过的类别 → null（宁可记 0，也不往日志灌假类别）",
    await reviewScreenKind(mkVlm(['{"kind": "banana"}']), { model: "m" }, fullImg) === null);
  check("回的不是 JSON → null", await reviewScreenKind(mkVlm(["我看不清"]), { model: "m" }, fullImg) === null);
  check("模型抛异常（超时/网关抽风）→ null，不冒泡",
    await reviewScreenKind(mkVlm([new Error("timeout")]), { model: "m" }, fullImg) === null);
  check("没 vlm / 没 provider / 没图 → 一律 null（不猜）",
    await reviewScreenKind(null, { model: "m" }, fullImg) === null
    && await reviewScreenKind(mkVlm(["{}"]), null, fullImg) === null
    && await reviewScreenKind(mkVlm(["{}"]), { model: "m" }, null) === null);
}

// ---------------------------------------------------------------- ⑨ 源码级：诊断接进 daemon，且**没改行为**
console.log("\n[9] 接线自检：自愈链上留证据了没有（并且没有偷偷变成「模型说了算」）");
{
  const dsrc = readFileSync(new URL("./daemon.mjs", import.meta.url), "utf8");

  check("daemon.mjs 引入了诊断层", /await import\("\.\/review\.mjs"\)/.test(dsrc));
  check("跑偏（url_drift）时留证据 —— 那一帧按定义就是不该看到的东西",
    /diagnoseFrame\("url_drift", i\)/.test(dsrc));
  check("整页重载（dead_restart）**前**留证据 —— 重载会作废这一轮，最需要当时的帧",
    /diagnoseFrame\("dead_restart", i, \{ img \}\)/.test(dsrc));
  check("等级跳级被拒（level_up_rejected，4 份日志里最多的一类）时留证据",
    /diagnoseFrame\("level_up_rejected", i, \{ img \}\)/.test(dsrc));
  check("证据写进事件日志（frame_diag）", /event: "frame_diag"/.test(dsrc));
  check("诊断有**预算封顶** + 最小间隔（不能退化成每步都问）",
    /diagBudget/.test(dsrc) && /diagMinGapMs/.test(dsrc) && /diagUsed >= diagBudget/.test(dsrc));
  check("可以整体关掉（diagBudget = 0）", /diagBudget <= 0/.test(dsrc));
  check("诊断自己失败不冒泡（frame_diag_error 兜住）", /frame_diag_error/.test(dsrc));
  // ★ 这层的**设计契约**：返回值不参与任何分支。这条写松了，它就悄悄变成了"模型说了算"，
  //   而"模型说了算"必须走复核层（那条路有 preferModel 语义和测试），不能从诊断层偷偷溜进来。
  check("返回值**不参与分支**（没有 if/三元/赋值 拿 diagnoseFrame 的结果做条件）",
    !/if\s*\(\s*await diagnoseFrame/.test(dsrc)
    && !/\?\s*await diagnoseFrame/.test(dsrc)
    && !/=\s*await diagnoseFrame/.test(dsrc));
  check("页面冻结（page_hung）时**故意不诊断** —— 那时模型也调不通，只会白等一个超时",
    !/diagnoseFrame\("page_hung"/.test(dsrc));
}

console.log("\n[?] chooseTalentNode / pickFromChoice：让模型挑「下一个该投资的天赋节点」");
{
  // 纯函数：序号 → 候选。1 基；越界/非整数/没给 → null（调用方必须退回纯代码排序，不能猜）。
  const cands = [{ cx: 10, cy: 20, id: "a" }, { cx: 30, cy: 40, id: "b" }, { cx: 50, cy: 60, id: "c" }];
  const g1 = pickFromChoice(cands, { pick: 2 });
  check("序号 2 → 第 2 个候选（1 基，不是 0 基）", g1.pick === cands[1] && g1.index === 1);
  check("序号 1 → 第 1 个候选", pickFromChoice(cands, { pick: 1 }).pick === cands[0]);
  check("越界序号（0 / 4）→ null，不猜", pickFromChoice(cands, { pick: 0 }).pick === null && pickFromChoice(cands, { pick: 4 }).pick === null);
  check("非整数序号（\"2\"/2.5）→ null", pickFromChoice(cands, { pick: "2" }).pick === null && pickFromChoice(cands, { pick: 2.5 }).pick === null);
  check("没给序号（null / 空对象）→ null 并给出原因", pickFromChoice(cands, { pick: null }).pick === null && !!pickFromChoice(cands, {}).why);
  check("候选为空 → 一律 null", pickFromChoice([], { pick: 1 }).pick === null);

  const fimg = { width: 400, height: 400, bpp: 3, data: Buffer.alloc(400 * 400 * 3, 150) };
  const provider = { model: "m" };
  const nodes = [{ cx: 100, cy: 100 }, { cx: 200, cy: 200 }, { cx: 300, cy: 300 }];

  // 正常：模型给有效序号 → 选中对应候选、source=model
  const rA = await chooseTalentNode(mkVlm(['{"pick": 3}']), provider, fimg, nodes, { goal: "保守求生" });
  check("模型挑第 3 个 → 命中第 3 个候选", rA.pick === nodes[2] && rA.index === 2 && rA.source === "model");

  // 失败软着陆：模型答不出 / 超时 / 越界 → 一律 pick:null（调用方退回纯代码排序）
  const rB = await chooseTalentNode(mkVlm(['{"pick": null}']), provider, fimg, nodes, {});
  check("模型答不出 → pick:null（调用方退回 fresh[0]，绝不空转）", rB.pick === null && !!rB.why);
  const rC = await chooseTalentNode(mkVlm([new Error("timeout")]), provider, fimg, nodes, {});
  check("模型超时（抛异常）→ pick:null，不冒泡", rC.pick === null);
  const rD = await chooseTalentNode(mkVlm(['{"pick": 9}']), provider, fimg, nodes, {});
  check("模型给越界序号 → pick:null", rD.pick === null && !!rD.why);

  // 输入不全 → 直接 null（不浪费一次调用）
  const vNone = mkVlm(['{"pick": 1}']);
  check("没有 VLM → 返回 null 且**不调用**模型", (await chooseTalentNode(null, provider, fimg, nodes, {})).pick === null && vNone.st.calls === 0);
  check("候选为空 → 返回 null", (await chooseTalentNode(mkVlm(['{"pick": 1}']), provider, fimg, [], {})).pick === null);

  // 培养目标要进 prompt（build-aware 的前提）
  const vGoal = mkVlm(['{"pick": 1}']);
  await chooseTalentNode(vGoal, provider, fimg, nodes, { goal: "正常刷怪，优先输出核心" });
  check("培养目标写进了 prompt", /正常刷怪，优先输出核心/.test(vGoal.st.prompts[0] || ""));
  check("prompt 里列出了每个候选的相对位置（供模型按位置对应）", /候选1/.test(vGoal.st.prompts[0] || "") && /%/.test(vGoal.st.prompts[0] || ""));

  // 源码契约：talents.mjs 里"选哪个节点"必须走 chooseTalentNode，且失败退回 fresh[0]
  const tsrc2 = readFileSync(new URL("./talents.mjs", import.meta.url), "utf8");
  check("talents.mjs 调用了 chooseTalentNode（决策交给模型）", /chooseTalentNode\(/.test(tsrc2));
  check("模型没选出时退回 fresh[0]（fail-soft，不空转）", /if\s*\(cp\.pick\)[\s\S]{0,120}?t\s*=\s*cp\.pick[\s\S]{0,400}?out\.modelPickFails\s*\+=\s*1/.test(tsrc2));
  check("挑节点有**预算封顶**（不能退化成每步都问）", /pickBudget/.test(tsrc2) && /out\.modelPicks\s*<\s*pickBudget/.test(tsrc2));
  check("模型只在**已过滤的安全候选**里挑（fresh.slice，不是全量节点）", /fresh\.slice\(\s*0\s*,\s*8\s*\)/.test(tsrc2));
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
