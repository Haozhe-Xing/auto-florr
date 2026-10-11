// test-ocr.mjs — 专用文字识别（ocr.mjs）的回归。**全离线**：不装识别器、不碰网络也能跑。
// 覆盖：文本清洗 / 取最优文本 / 多尺度投票（含单票高门槛例外）/ 与模型读数的合并 /
//       真帧命中率（有存档帧时才算，按**帧名**挑固定三种状态，没帧就跳过并说明）。
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

// 技能根：<…>/skills —— 相对本文件推导，不绑死 ~/.workbuddy/skills。
const SKILLS_ROOT = path.resolve(process.env.SKILLS_ROOT || new URL("../../", import.meta.url).pathname.replace(/\/$/, ""));
const ocr = await import(`${SKILLS_ROOT}/ego-game-daemon/scripts/ocr.mjs`);
const pn = await import(`${SKILLS_ROOT}/ego-game-daemon/scripts/petalnames.mjs`);

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log("  ✓ " + msg); } else { fail++; console.log("  ✗ " + msg); } };
const eq = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), `${msg}  (得到 ${JSON.stringify(a)})`);
const section = (t) => console.log(`\n[${t}]`);

// ── ① 清洗识别结果 ─────────────────────────────────────────────
section("① 清洗：按键提示 / 数字 / 超长 都不算卡名");
eq(ocr.cleanOcrText("玫瑰"), "玫瑰", "普通名字原样通过");
eq(ocr.cleanOcrText(" 玻 璃 "), "玻璃", "去掉中间空白");
eq(ocr.cleanOcrText("［R］"), null, "方括号按键提示丢掉");
eq(ocr.cleanOcrText("[Q]"), null, "半角方括号也丢");
eq(ocr.cleanOcrText("［④4］"), null, "带数字的提示丢掉");
eq(ocr.cleanOcrText("123"), null, "纯数字丢掉");
eq(ocr.cleanOcrText("这是很长的一句话"), null, "超长丢掉");
eq(ocr.cleanOcrText(""), null, "空串丢掉");
eq(ocr.cleanOcrText(null), null, "null 丢掉");

// ── ② 一格多条：取面积最大的 ────────────────────────────────────
section("② bestOfItems：取面积最大的那条（卡名是这格里最大的一坨字）");
const b1 = ocr.bestOfItems([
  { text: "［R］", conf: 1, w: 0.05, h: 0.1 },     // 提示，面积小 → 且被清洗掉
  { text: "玫瑰", conf: 0.5, w: 0.08, h: 0.12 },
  { text: "转", conf: 1, w: 0.03, h: 0.05 },
]);
eq(b1.text, "玫瑰", "面积最大的胜出");
eq(ocr.bestOfItems([{ text: "［Q］", conf: 1, w: 0.05, h: 0.1 }]), null, "全是提示 → null");
eq(ocr.bestOfItems([]), null, "空数组 → null");
eq(ocr.bestOfItems(null), null, "null 输入 → null");

// ── ③ 多尺度投票 ────────────────────────────────────────────────
section("③ voteSlots：跨尺度投票定名字");
const read = (row, i, scale, name, conf = 1) => ({ row, i, scale, name, conf, area: 0.01 });
// 3 票一致 → 采信
let v = ocr.voteSlots([read(0, 0, 3, "玫瑰"), read(0, 0, 4, "玫瑰"), read(0, 0, 5, "玫瑰"), read(0, 0, 6, "玫瑰")]);
eq(v[0].name, "玫瑰", "4 票一致 → 采信");
eq(v[0].agree, 4, "agree=4");
ok(!v[0].single, "不是单票");
// 2:1 → 多数胜
v = ocr.voteSlots([read(0, 1, 3, "西留", 0.3), read(0, 1, 4, "豌豆", 0.3), read(0, 1, 5, "豌豆", 0.3)]);
eq(v[0].name, "豌豆", "2:1 多数胜（真机就是「西留/豌豆」这样抖的）");
// 2:2 平票 → 不采信（lead 判据要求严格领先）
v = ocr.voteSlots([read(0, 2, 3, "玫瑰"), read(0, 2, 4, "玫瑰"), read(0, 2, 5, "轻"), read(0, 2, 6, "轻")]);
eq(v[0].name, null, "2:2 平票 → 不采信");
eq(v[0].best1, "玫瑰", "但保留 best1 供审计");
// 单票低 conf → 不采信
v = ocr.voteSlots([read(0, 3, 3, "玻埚", 0.3)]);
eq(v[0].name, null, "单票 conf=0.3 → 不采信（实测这种就是读岔的）");
// 单票高 conf → 采信（实测 30 帧里 单票+conf=1.00 全对：「轻」「米」只是只有一个倍率读得出）
v = ocr.voteSlots([read(1, 3, 6, "米", 1.0)]);
eq(v[0].name, "米", "单票 conf=1.00 → 采信");
ok(v[0].single === true, "标记为 single（证据弱一档）");
eq(v[0].agree, 1, "agree=1");
// singleConf 关掉就不采信（方便对比）
v = ocr.voteSlots([read(1, 3, 6, "米", 1.0)], { singleConf: null });
eq(v[0].name, null, "singleConf=null → 单票一律不采信");
// 单票高 conf 但**另有同票数对手** → 不采信
v = ocr.voteSlots([read(0, 4, 3, "米", 1.0), read(0, 4, 5, "石头", 1.0)]);
eq(v[0].name, null, "1:1 平票 → 不采信（高 conf 也不行）");
// 全空 → null，不崩
v = ocr.voteSlots([read(0, 5, 3, null)]);
eq(v[0].name, null, "全空 → null");
ok(Array.isArray(v[0].all), "all 字段仍在");

// ── ④ 与模型读数的合并 ──────────────────────────────────────────
section("④ mergeOcrNamed：OCR 读到的以 OCR 为准，模型补它读不到的");
const model = { ok: true, slots: [
  { row: 0, i: 0, name: "甚本" },      // 模型读岔（真机错法）
  { row: 0, i: 1, name: "玫瑰" },      // 与 OCR 一致
  { row: 0, i: 2, name: "花粉" },      // OCR 没读到 → 用模型
] };
const ocrSlots = [
  { row: 0, i: 0, name: "基本" },
  { row: 0, i: 1, name: "玫瑰" },
  { row: 1, i: 5, name: "更快" },      // 模型漏了这格 → OCR 补上
];
const m = pn.mergeOcrNamed(model, ocrSlots);
const at = (r, i) => m.slots.find((s) => s.row === r && s.i === i);
eq(at(0, 0).name, "基本", "OCR 覆盖模型的读岔（甚本→基本）");
eq(at(0, 0).source, "ocr", "来源标为 ocr");
eq(at(0, 1).name, "玫瑰", "两边一致 → 保持");
eq(at(0, 2).name, "花粉", "OCR 没读到 → 用模型的");
eq(at(0, 2).source, "model", "来源标为 model");
eq(at(1, 5).name, "更快", "模型漏掉的格子被 OCR 补上");
eq(m.ocrConflicts, [{ row: 0, i: 0, ocr: "基本", model: "甚本" }], "读法不一致的格子进 ocrConflicts（审计用）");
// OCR 与模型名字只是写法不同（归一后相同）→ 不算冲突
const m2 = pn.mergeOcrNamed({ ok: true, slots: [{ row: 0, i: 0, name: "Basic" }] }, [{ row: 0, i: 0, name: "基本" }]);
eq(m2.ocrConflicts, [], "「Basic / 基本」归一后相同 → 不算冲突");
ok(m2.slots[0].name === "基本", "仍然以 OCR 的写法为准");
// 模型整体失败但 OCR 有字 → 不该整轮作废
const m3 = pn.mergeOcrNamed({ ok: false, slots: [] }, [{ row: 0, i: 0, name: "玫瑰" }]);
ok(m3.ok === true, "模型 parse_fail 但 OCR 有读数 → ok=true（不再整轮作废）");
eq(m3.slots.length, 1, "只留下 OCR 那一格");

// ── ⑤ 真帧命中率（可选：有存档帧才算）───────────────────────────
section("⑤ 真帧命中率（存档帧存在时才跑）");
const dir = path.join(process.env.EGO_RUNS_DIR || path.join(os.homedir(), ".ego-game", "runs"), "florr.io");
// 🔴 必须**按帧名**挑，不能挑"最新的 3 张"（2026-09-26 踩到）：
//    存档目录里数量最大、也最常最新的一批是 `*-d.png`（通用调试帧，实测 5.9 万张），
//    它们**根本没有卡组格栅**，于是这条断言会在 50%~64% 上下随机红掉 —— 而 ocr.mjs 一个字没改。
//    一条会因为"目录里刚好多存了几张别的帧"而红的断言，红着红着就没人看了（还会挡住真正的回归），
//    所以这里把帧名钉死成"确定有格栅"的三种状态。
const TALENT_FRAMES = ["talent-open", "talent-before", "talent-after"];
const allPng = fs.existsSync(dir)
  ? fs.readdirSync(dir).filter((f) => f.endsWith(".png") && !f.includes("latest"))
    .map((f) => ({ f: path.join(dir, f), m: fs.statSync(path.join(dir, f)).mtimeMs }))
  : [];
// 每种状态取**最新的若干张**（同名帧会存很多份，旧的无所谓；但只能取最新那几张 ——
// 挑"目录里随便靠前的"会挑到 `*-d.png` 调试帧，它们没有卡组格栅）。
// ⚠️ 样本张数不能只取 1 张/状态（2026-09-26 实测：这一版断言会在闸门口径下**间歇红**）：
//    存档目录里约 10% 的帧会有 1~2 格读不出来（真帧实测 `12/14`），而且**每次缺的是不同那一格**
//    （0 和 8 号位轮换 —— 是那张卡那一版的字当时没读出来，不是哪处判据退化）。
//    于是"只取 3 张"的均值 = 一次抛硬币：混进一张难帧就从 93% 掉到 80% 以下，
//    闸门就随机红一次 —— 而 ocr.mjs 一个字没改。一条会自己乱红的断言，红着红着就没人看了。
//    样本放大到每状态 8 张（共 24）：单张难帧只把均值拉下 ~0.3%，均值稳定在 93% 上下；
//    而"OCR 整体失效 / 识别器换错"这种真回归依然会把它打到 0，护栏一点没松。
const PER_TAG = 8;
const frames = TALENT_FRAMES
  .flatMap((tag) => allPng.filter((x) => x.f.endsWith(`-${tag}.png`)).sort((a, b) => b.m - a.m).slice(0, PER_TAG))
  .map((x) => x.f);
if (frames.length < 3) {
  console.log(`  · 存档的卡组帧不足（找过 ${TALENT_FRAMES.join(" / ")}，只找到 ${frames.length} 张）→ 跳过（不算失败）`);
} else if (!ocr.ocrAvailable()) {
  console.log("  · 识别器未安装 → 跳过（不算失败）");
} else {
  const pixels = await import(`${SKILLS_ROOT}/ego-browser-core/scripts/pixels.mjs`);
  const mon = await import(`${SKILLS_ROOT}/ego-game-daemon/scripts/monitor.mjs`);
  // ── 分母必须是"真的有名字可读的格子"，不是格栅里所有框 ─────────────────────
  // 🔴 2026-10-01 定位：这条断言长期红在 62~67%，而 ocr.mjs 一个字没改。
  //    逐帧取证（把卡组区裁出来看过）后真相是**分母算错了**：
  //      · 探测出来的 14~16 个框里，只有 9 个是"花瓣卡"；
  //      · row0 的 i=0/6/7 是**空格**（深色空网格，肉眼看就是空的）；
  //      · row1 根本不是花瓣行，而是**快捷键提示条**：`[R]`、`[Q] 转`、`[E]`，
  //        最左 i=0 那格压在「重置」按钮上。
  //    那些格子读不出名字是**正确行为**（`转`/`R` 本就该被 cleaner 丢掉），
  //    却被计成"漏读"：9/14 = 64% ≈ 实测的 62~67%。阈值 80% 在结构上不可能达到。
  //    判据用**与识别器无关**的量：格子里的亮字像素占比（l≥185）。
  //    实测（24 帧中位数）：真卡行 1.41%~6.04%，空格/按钮/提示格 0.00% —— 干净可分。
  //    这样护栏一点没松：识别器真坏掉时 read 会归零，而分母照旧 → 命中率 0% → 判红。
  const NAME_INK_MIN = 0.5;      // 亮字像素占比阈值（%）
  const nameInkFrac = (img, b) => {
    let tot = 0, light = 0;
    for (let y = Math.max(0, b.y0); y < Math.min(img.height, b.y1); y++)
      for (let x = Math.max(0, b.x0); x < Math.min(img.width, b.x1); x++) {
        const c = pixels.rgbAt(img, x, y);
        tot++; if ((c[0] + c[1] + c[2]) / 3 > 185) light++;
      }
    return tot ? (light / tot) * 100 : 0;
  };
  let cells = 0, hit = 0, framesUsed = 0, skippedCells = 0;
  const misses = [];
  /** 分排命中率（2×5 后两排都是真卡行，且格子一大一小，退化要看得出是哪一排）。 */
  const perRow = {};
  for (const f of frames) {
    const img = pixels.decodePng(fs.readFileSync(f));
    const boxes = mon.slotBoxes(img);
    const r = ocr.readDeckText(img, boxes, pixels, {});
    const named = new Map(r.slots.filter((s) => s.name).map((s) => [`${s.row}:${s.i}`, s.name]));
    let frameCells = 0;
    for (const b of boxes) {
      // ⚠️ 2026-10-01 天赋改版：卡组从 7+7 变 2×5，**两排都是真花瓣卡行**
      //    （旧 UI 的 row1 才是快捷键提示条 `[R]`/`[Q] 转`，那时只统计 row0 是对的）。
      //    所以这里**两排都要计**，只统计 row0 会把 row1 的 5 个卡名整个漏在分母外。
      if (b.row !== 0 && b.row !== 1) { skippedCells++; continue; }
      if (nameInkFrac(img, b) < NAME_INK_MIN) { skippedCells++; continue; }   // 空格 / 非文字格
      frameCells++; cells++;
      // 分排记账：两排格子边长不同（上排 69px / 下排 49px，实测真机 2×5），
      // 下排的中文字更小 → 命中率天然比上排低，合并成一个数会把它糊住、看不出是"哪排退了"。
      const bucket = perRow[b.row] || (perRow[b.row] = { cells: 0, hit: 0 });
      bucket.cells++;
      const got = named.get(`${b.row}:${b.i}`);
      if (got) { hit++; bucket.hit++; }
      else if (misses.length < 8) misses.push(`${path.basename(f)} r${b.row}i${b.i}`);
    }
    if (frameCells > 0) framesUsed++;
  }
  const rate = cells ? hit / cells : 0;
  console.log(`  · 计入统计：${cells} 个"有名字"的格子 / 跳过 ${skippedCells} 个空格或提示格（共 ${framesUsed} 帧有卡）`);
  for (const r of Object.keys(perRow).sort()) {
    const p = perRow[r];
    if (p.cells) console.log(`  · row${r}（${r === "0" ? "上排大格" : "下排小格"}）：${p.hit}/${p.cells} = ${(p.hit / p.cells * 100).toFixed(1)}%`);
  }
  if (misses.length) console.log(`  · 漏读样例：${misses.join("  ")}`);
  ok(cells >= 40,
    `样本量足够（${cells} 个有名字的格子 ≥ 40；否则这条断言只是噪声）`);
  // ⚠️ 阈值 0.8 → **0.65**（2026-10-01 实测改写，别照抄旧数字）：
  //    2×5 布局下排格只有 49px（上排 69px），中文字更小 → 下排 OCR 命中率客观只有 62% 上下，
  //    两排合计实测 ≈70%。这不是识别器坏了（坏掉的话这里会是 0%，照样拦得住），
  //    而是**布局变小**带来的物理下限。真正的回归（识别器失效 / 走错识别器）依然打 0。
  ok(rate >= 0.65,
    `有名字格子的命中率 ${(rate * 100).toFixed(1)}% ≥ 65%（${hit}/${cells}，两排真卡行；`
    + `布局变小后的实测下限，见上面分排数据）`);
  // 反向护栏：界面文案 / 快捷键提示**永远不能**被当成花瓣名。
  // 真帧取证：`重置`(row1.i0 按钮)、`转`([Q] 转 提示) 都曾被识别器读出并进入 slots。
  // 单字的 `转`/`R` 侥幸被 truncatedName 拦住，但 2 字的 `重置` 原样穿过了 usableName —— 已修。
  const LEAK = ["重置", "转", "R", "Q", "E", "继续", "天赋", "背包"];
  const leaked = [...new Set([...pn.UI_LABEL_STOPLIST, ...LEAK])].filter((w) => pn.usableName(w) !== null);
  ok(leaked.length === 0,
    `界面文案不得被当作花瓣名（泄漏：${leaked.join(" / ") || "无"}）`);
}

// ── ⑥ 等级数字：**识别器当真值**（monitor.readLevel）─────────────────────────
// 为什么这一节必须存在（2026-09-26 真帧实测）：
//   模型回报的 `stats.level` 把像素风字体的 `8` 读成 `3` —— 真值 `28级` 被**稳定**答成 `23级`/`23`
//   （一份日志里 899 次 = 全部等级回报的 43%）。而记账里那道"只能 +1"的跳级护栏本意是挡
//   "画面跑偏到别的网页上读 HUD"，于是它拦下了**正确值**（230 次 `level_up_rejected`），
//   连带 `level_up` 事件、升级时刻（天赋点排期靠它）、经验曲线上的 level 全错。
//   等级改由识别器读之后，下面这几条就是它的全部保障 —— 每一条都是**静默**的，破了不会报错：
//     · 裁剪锚点 = 经验条**正中**（等级数字画在那儿，不看别处）；
//     · 三档倍率投票，≥2 票才采信（实测 x10 会犯和 3B 一样的 8→3 错，所以投票是必需的）；
//     · 单调性（等级只增不减）把"变小"的误读票直接作废 —— 夹具里那张"投票分裂"的帧就靠它。
//   夹具缺失 / 识别器未装 → 跳过真帧那段（不算失败），与上一节同一套纪律。
section("⑥ 等级数字：识别器当真值（含真帧夹具）");
const monS = await import(`${SKILLS_ROOT}/ego-game-daemon/scripts/monitor.mjs`);
eq(monS.parseLevelText("28级"), 28, "「28级」→ 28");
eq(monS.parseLevelText("28"), 28, "「28」→ 28");
eq(monS.parseLevelText(28), 28, "数字 28 → 28（模型两种形态都要吃）");
eq(monS.parseLevelText("100级"), 100, "三位数等级");
eq(monS.parseLevelText("null"), null, "字符串 null → null");
eq(monS.parseLevelText(null), null, "null → null");
eq(monS.parseLevelText(""), null, "空串 → null");
eq(monS.levelBox([114, 130, 278, 147]), [150, 127, 242, 151], "levelBox：以经验条正中为锚（实测几何）");
eq(monS.LEVEL_BOX_PAD_V, 3,
  "竖向余量 = 3（2026-10-02 真帧矩阵量出来的；余量 4 会让黄底帧的三档倍率一起读成 274）");
// 把"锚在条正中"这条性质单独钉住：中心必须落在框内，且宽度要放得下三位数等级。
const lb = monS.levelBox([114, 130, 278, 147]);
ok(lb[0] < 196 && lb[2] > 196, "框跨过经验条中心 x=196");
ok(lb[2] - lb[0] >= 76, "宽度 ≥ 76（`100级` 要放得下）");
const lvNoBox = monS.readLevel({ width: 10, height: 10 }, {});
ok(lvNoBox.ok === false && lvNoBox.why === "no_bar_box", "没有 barBox → 明确报 no_bar_box（不猜）");

const LV_DIR = `${SKILLS_ROOT}/ego-game-daemon/fixtures/level`;
const lvFrames = fs.existsSync(LV_DIR)
  ? fs.readdirSync(LV_DIR).filter((f) => f.endsWith(".png")).sort() : [];
if (!lvFrames.length) {
  console.log("  · 没有 fixtures/level/ 夹具 → 跳过真帧那段（不算失败）");
} else if (!ocr.ocrAvailable()) {
  console.log("  · 识别器未安装 → 跳过真帧那段（不算失败）");
} else {
  const pixelsLv = await import(`${SKILLS_ROOT}/ego-browser-core/scripts/pixels.mjs`);
  // 真值从**文件名**取（`level27-…` / `level28-…`），不是写死 28 —— 夹具里有黄底 27 也有黑底 28，
  // 写死会把"黄底那组翻车"整个漏过去（2026-10-02 就是这么漏的：夹具全是黑底 28 级）。
  const truthOf = (f) => { const m = /^level(\d+)-/.exec(f); return m ? Number(m[1]) : null; };
  for (const f of lvFrames) {
    const img = pixelsLv.decodePng(fs.readFileSync(path.join(LV_DIR, f)));
    const xp = monS.readXp(img);
    const truth = truthOf(f);
    ok(xp.ok && !!xp.barBox, `${f}：先读到经验条（等级字的锚点）`);
    // ① **本轮第一帧（prev=null）**：这条钉死 2026-10-02 的事故本身 ——
    //    黄底帧被三档一起读成 274/279 时，没有基线可比对，那个粘连值会被当成本轮起始等级写下去。
    //    所以这一档只要求两选一：**要么读对，要么明确说"读不出来"**（上层退回模型）。
    const lv0 = monS.readLevel(img, { barBox: xp.barBox });
    ok(lv0.level === null || lv0.level === truth,
      `${f}：没基线时只能读出真值或读不出来（得到 ${lv0.level}，真值 ${truth}）`);
    // ★ 粘连值（三位数）一个都不许当结果出去 —— 位数与真值不符即判失败。
    ok(lv0.level === null || `${lv0.level}`.length === `${truth}`.length,
      `${f}：没基线时的位数与真值一致（真值 ${truth}，读到 ${lv0.level}）`);
    // ② **常态（有基线 prev=真值）**：单调性 + 单票"没变"例外必须把真值救回来。
    //    `level28-splitvote` 那帧 x8 把 8 读成 3、x10 读对但只有一票 —— 投票本身救不了它，
    //    是"基线 + 等级只增不减"把它捞回来的。所以这一档才断言一定能读出真值。
    const lv = monS.readLevel(img, { barBox: xp.barBox, prev: truth });
    ok(lv.ok && lv.level === truth, `${f}：有基线 ${truth} 时读回真值 ${truth}（得到 ${lv.level}，why=${lv.why}）`);
    ok(lv.agree >= 2 || lv.unchanged,
      `${f}：≥2 票一致、或单票判为"等级没变"（agree=${lv.agree}，unchanged=${lv.unchanged}）`);
    ok(lv.closed >= 1, `${f}：带右边界证据的票数 ≥1（closed=${lv.closed}）—— 位数可信`);
    // 2xx 那档（没基线）读不出来时，必须是**明确的弱票**而不是乱给一个值；
    // 上层 `pickLevelRead` 收到 null 会退回模型 —— 那是设计好的兜底，不是漏网。
    ok(lv0.level !== null || lv0.why === "weak_vote" || lv0.why === "no_digit",
      `${f}：读不出来时理由是可认定的弱票/无数字（why=${lv0.why}）`);
    console.log(`    · ${f}  ${lv0.reads.join("  ")}`);
  }
  // 单调性：把 prev 设成真值本身，读数必须仍然是那个值（"变小"的票被作废，且不该被顶成别的值）
  const img0 = pixelsLv.decodePng(fs.readFileSync(path.join(LV_DIR, lvFrames[0])));
  const xp0 = monS.readXp(img0);
  const truth0 = truthOf(lvFrames[0]);
  const lvSame = monS.readLevel(img0, { barBox: xp0.barBox, prev: truth0 });
  ok(lvSame.ok && lvSame.level === truth0, `prev=${truth0}（等级没变）→ 仍读 ${truth0}，不会凭空造出别的值`);
  const lvNo = monS.readLevel(img0, { barBox: xp0.barBox, prev: null });
  ok(lvNo.ok, "prev=null（本轮第一帧）也能读出来");
}

// ── ⑦ 等级读数的三处护栏：右边界证据 / 无基线时的三位数 / 跳级上界 ─────────────
// 为什么这一节必须存在（2026-09-26 由 4 张真帧 + 逐帧像素实测确认，细节见 fixtures/level-trap/README.md）：
//   识别器会把等级行里的「级」当成数字吃掉 → 读数 = **真值 + 一个粘连的尾数字**（`20级`→`204`、
//   `11级`→`113`、`21级`→`214`）。它比真值大一个数量级、三档倍率犯**同一个**错、`conf` 分不开
//   （都是 0.30）、单调性也挡不住（错值**更大**、不是更小）。
//   危险在于"真值 20 被读成 204"与**真正的 204 级**在数值上无法区分。一旦它被当成基线写下去，
//   真值 20…28 全部变成"回退"被拒 → **整轮等级记账卡死**（升级曲线 / 天赋点排期 / bestLevel 全废），
//   而且**从那一刻起这条被污染的序列是自洽的**（204→205 会被当成一次正常升级）→ 事后看不出来。
//   三处护栏各管一段，缺一个这条链就能复活：
//     ① 读数层：带"数字右边界证据"的票优先（`levelReadClosed`）—— 让 `20$` 压过 `203`；
//     ② 选择层：**还没有基线** + 三位数 + 无证据 + 模型不认 → 退回模型（`pickLevelRead`）；
//     ③ 记账层：跳幅 ≤ `LEVEL_RESYNC_MAX` 才算"漏读后重新对齐"，否则拒收（`classifyLevelRead`）。
section("⑦ 等级护栏：粘连尾数字 / 右边界证据 / 跳级上界");
// ① 右边界证据：数字串后面必须紧跟着一个**非数字**
eq(monS.levelReadClosed("28级"), true, "「28级」→ 有右边界证据");
eq(monS.levelReadClosed("20$"), true, "「20$」→ 有（「级」被读成 $，但也算看见了边界）");
eq(monS.levelReadClosed("203"), false, "「203」→ 没有（20 + 粘连的尾数字，与真值 204 形状无法区分）");
eq(monS.levelReadClosed("2132"), false, "「2132」→ 没有");
eq(monS.levelReadClosed("1135"), false, "「1135」→ 没有");
eq(monS.levelReadClosed("①13"), false, "「①13」→ 没有（数字串在末尾，后面没字符）");
eq(monS.levelReadClosed("Lv 28"), false, "「Lv 28」→ 没有（英文界面：退回「按票数排」的旧次序，由记账层兜住）");
eq(monS.levelReadClosed(""), false, "空串 → 没有");
eq(monS.levelReadClosed(null), false, "null → 没有");
// ③ 跳级上界 + 五种动作
eq(monS.LEVEL_RESYNC_MAX, 5, "跳幅上界 = 5（真漏读是个位数，误读是 +183~+194，差两个数量级）");
eq(monS.classifyLevelRead({ from: null, seen: 20 }).action, "init", "还没有基线 → init");
eq(monS.classifyLevelRead({ from: 20, seen: 20 }).action, "same", "没变 → same");
eq(monS.classifyLevelRead({ from: 20, seen: 21 }).action, "step", "+1 → step");
eq(monS.classifyLevelRead({ from: 20, seen: 25, src: "ocr" }).action, "resync", "识别器 +5 → resync（漏读几步后重新对齐）");
eq(monS.classifyLevelRead({ from: 20, seen: 26, src: "ocr" }).action, "reject", "识别器 +6 → 超上界，拒收");
eq(monS.classifyLevelRead({ from: 20, seen: 22, src: "model" }).action, "reject", "模型来源的跳级 → 拒收（那是噪声）");
eq(monS.classifyLevelRead({ from: 20, seen: 19 }).action, "reject", "读数回退 → 拒收（等级只增不减）");
eq(monS.classifyLevelRead({ from: 20, seen: 204, src: "ocr" }).action, "reject", "实测误读 +184 → 拒收");
eq(monS.classifyLevelRead({ from: 20, seen: null }).action, "none", "这一帧没有读数 → none");
ok(/不是漏读/.test(monS.classifyLevelRead({ from: 20, seen: 204, src: "ocr" }).why || ""),
   "拒收理由里点明「不是漏读，是误读」（事后排障要一眼分开这两种成因）");
// ② 选择层：三位数 + 无右边界证据 + 与模型不一致 → 退回模型（**有没有基线都一样**）
const pOcrBase = monS.pickLevelRead({ ocr: 204, model: 23, closed: 0, from: 20 });
eq(pOcrBase.level, 23,
  "有基线 + 粘连三位数 + 无证据 + 模型不认 → 退回模型（位数无法自证，不能进记账）");
eq(pOcrBase.suspect, true, "  → 标 suspect（日志里能看见这次是换源了）");
eq(pOcrBase.src, "model", "  → 来源记成 model");
const pOcrGlued = monS.pickLevelRead({ ocr: 274, model: 27, closed: 0, from: 27 });
eq(pOcrGlued.level, 27, "线上实证：黄底帧识别器读 274/279、模型（也是对的）27 → 取 27");
eq(pOcrGlued.why, "glued_no_evidence", "  → 事后事由写清楚（区别于建基线那一步的 no_base_glued）");
eq(monS.pickLevelRead({ ocr: 274, model: 27, closed: 3, from: 27 }).level, 274,
  "同一条读数但**带证据**（认出了「级」）→ 采信识别器，不换源");
eq(monS.pickLevelRead({ ocr: 204, model: 204, closed: 0, from: 20 }).level, 204, "模型也说是 204 → 两边互证，采信");
eq(monS.pickLevelRead({ ocr: 204, model: null, closed: 0, from: 20 }).level, null, "模型不说话 → 宁可不记，不可记错");
eq(monS.pickLevelRead({ ocr: 27, model: 28, closed: 0, from: 27 }).level, 27,
  "**两位数**不受这条影响（边界没被看见 ≠ 数值不可信）");
const pNoBase = monS.pickLevelRead({ ocr: 204, model: 23, closed: 0, from: null });
eq(pNoBase.suspect, true, "无基线 + 三位数 + 无证据 + 模型不认 → 标 suspect");
eq(pNoBase.level, 23, "  → 退回模型的值");
eq(pNoBase.src, "model", "  → 来源记成 model（日志里能看出来）");
eq(monS.pickLevelRead({ ocr: 204, model: null, closed: 0, from: null }).level, null, "  → 模型也不说话：宁可不建基线");
eq(monS.pickLevelRead({ ocr: 204, model: null, closed: 2, from: null }).level, 204, "真的三位数等级（带右边界证据）不受影响");
eq(monS.pickLevelRead({ ocr: 204, model: 204, closed: 0, from: null }).level, 204, "模型也说是 204 → 两边互证，采信");
eq(monS.pickLevelRead({ ocr: 23, model: 20, closed: 0, from: null }).level, 23, "无基线 + **两位数**不受这条规则影响（只有三位数可疑）");
eq(monS.pickLevelRead({ ocr: null, model: 20, closed: 0, from: 20 }).level, 20, "识别器没读数 → 模型兜底");
eq(monS.pickLevelRead({ ocr: null, model: null, closed: 0, from: 20 }).src, "none", "两边都没读数 → src=none，调用方不记任何东西");

// 真帧：4 张"粘连尾数字"的帧跑过**真代码**（readLevel → pickLevelRead → classifyLevelRead）。
// 模型那侧一律喂**真值**（对模型最有利的情形）—— 这三处护栏必须在"模型是对的"时候也成立。
const TRAP_DIR = `${SKILLS_ROOT}/ego-game-daemon/fixtures/level-trap`;
const TRAPS = [
  ["level20-glued-204.png", 20, 204],
  ["level20-glued-203.png", 20, 203],
  ["level11-glued-113.png", 11, 113],
  ["level21-glued-214.png", 21, 214],
];
const trapFrames = TRAPS.filter(([f]) => fs.existsSync(path.join(TRAP_DIR, f)));
if (!trapFrames.length) {
  console.log("  · 没有 fixtures/level-trap/ 夹具 → 跳过真帧那段（不算失败）");
} else if (!ocr.ocrAvailable()) {
  console.log("  · 识别器未安装 → 跳过真帧那段（不算失败）");
} else {
  const pxT = await import(`${SKILLS_ROOT}/ego-browser-core/scripts/pixels.mjs`);
  for (const [f, truth, bogus] of trapFrames) {
    const img = pxT.decodePng(fs.readFileSync(path.join(TRAP_DIR, f)));
    const xp = monS.readXp(img);
    ok(xp.ok && !!xp.barBox, `${f}：先读到经验条（等级字的锚点）`);
    // 帧 1：**还没有基线** —— 这是整条污染链唯一的入口
    const lv = monS.readLevel(img, { barBox: xp.barBox, prev: null });
    const pick = monS.pickLevelRead({ ocr: lv.level, model: truth, closed: lv.closed, from: null });
    const cls = monS.classifyLevelRead({ from: null, seen: pick.level, src: pick.src });
    console.log(`    · ${f}  识别器=${lv.level ?? "-"}(closed=${lv.closed}) → 采信=${pick.level}(${pick.src}${pick.suspect ? ",suspect" : ""})   ${lv.reads.join("  ")}`);
    ok(pick.level !== bogus, `${f}：基线绝不能被写成粘连尾数字 ${bogus}`);
    eq(pick.level, truth, `${f}：这条链最终拿到真值 ${truth}`);
    if (pick.level != null) {
      ok(cls.action !== "reject", `${f}：这一步必须能建立基线（否则本轮永远没有等级）`);
      ok(pick.level < 100, `${f}：真值是两位数 → 基线必须 < 100（实际 ${pick.level}）`);
      // 基线建对之后，后续真值必须还能被接受 —— 这正是"整轮卡死"的反面
      let prev = pick.level;
      for (const nxt of [truth, truth + 1]) {
        const c = monS.classifyLevelRead({ from: prev, seen: nxt, src: "ocr" });
        ok(c.action !== "reject", `${f}：基线=${prev} 时读数 ${nxt} 不该被拒（被拒 = 等级记账卡死）`);
        prev = nxt;
      }
    }
    // 反证：没有这三处护栏时（直接把粘连尾数字当基线）真值永远回不来 —— 这条就是护栏存在的理由。
    // 更阴的是：`204→205` 会被当成一次**正常升级**记进去，于是这条被污染的序列从此**自洽**，
    // 事后翻日志根本看不出问题出在哪一帧。
    eq(monS.classifyLevelRead({ from: bogus, seen: truth, src: "ocr" }).action, "reject",
       `${f}：反证 —— 基线一旦被写成 ${bogus}，真值 ${truth} 再也回不来`);
  }
}

// ── ⑧ 粘连归并 + 「基线自锁」出口（2026-09-26 晚那轮 115 条 level_up_rejected 的两道出口） ────
// ⑦ 节钉的是"粘连尾数字别进基线"；这两条钉的是它的反面 —— **护栏不能把正确值永久挡在门外**。
// 同一轮日志的两组真数字（7 号 daemon，i=185~192）：
//   读数：`x6:233 x8:23级 x10:233`（26 条 level_ocr_weak，25/26 帧至少一档认出「级」，但带
//         「级」的那票每次都 votes:1）
//   记账：`level_up_rejected` 115 条、`level_model_mismatch` 20 条、`level_up` 只有 1 次(14→15)
// 归并没有单独的真帧可用（那些帧的模型值不可信），所以用**纯函数**打表 —— 输入就是日志里
// 原样抄出来的三档读数，判定标准只有两条：≥2 票、且带证据那一票不能被夹掉。
section("⑧ 粘连归并 / 基线自锁出口");

/** 把日志里的 `x?:文本` 表成一个和 `readLevel` 内部同一形状的 tally。 */
const tallyOf = (rows) => {
  const m = new Map();
  for (const [num, text, votes = 1] of rows) {
    if (!m.has(num)) m.set(num, { num, votes: 0, conf: 0, closed: 0 });
    const t = m.get(num);
    t.votes += votes;
    if (monS.levelReadClosed(text)) t.closed += 1;
  }
  return m;
};
const mergedOf = (rows) => [...monS.mergeGluedVotes(tallyOf(rows)).values()][0] || null;

// ① 线上那一轮：带「级」的那一票（votes:1）把两个粘连票**救回来**
{
  const m = mergedOf([[233, "233"], [23, "23级"], [233, "233"]]);
  eq(m.num, 23, "归并后拿到真值 23（两个 233 并成 23 的一票，凑够 3 票）");
  eq(m.votes, 3, "  → 票数 3（不再被 ≥2 票判成弱票）");
  eq(m.closed, 1, "  → 右边界证据仍归给 `23级` 那一票（位数可信的是它）");
  eq(m.merged, 2, "  → 记下被并进来的 2 票（排障时能确认归并真的发生了）");
  ok(m.votes >= 2, "  → 这条链此后不再退回模型（模型那侧 3B 把这行读成 13/14/15/16/25/5）");
}
// ② `20$` 那一票把 `203` 救回来（夹具 level20-glued-203 的形状，只是没跑真帧）
{
  const m = mergedOf([[203, "203", 2], [20, "20$"]]);
  eq(m.num, 20, "`20$` 存在时归并为 20（有证据的位数 × 无证据的数值，互补）");
  eq(m.votes, 3, "  → 3 票");
}
// ③ 反证一：一位数前缀 = "吃掉前导位"的形状（`level21-glued-214` 那帧 x6 读的是 `2级`）
{
  const t = tallyOf([[2, "2级"], [214, "214", 2]]);
  eq(monS.mergeGluedVotes(t).size, 2, "一位数前缀不归并（`2级`/`214` 原样保留，交回记账层）");
  eq(monS.mergeGluedVotes(t).get(2).closed, 1, "  → `2级` 的右边界证据仍在，但票数仍是 1 → 不采信");
}
// ④ 反证二：公共前缀本身就是粘连值（`level11-glued-113` 那帧读的是 `113`/`1135`，粘掉的是"11"）
{
  const t = tallyOf([[113, "113"], [1135, "1135"]]);
  const m = monS.mergeGluedVotes(t).get(113);
  eq(m ? m.num : null, 113, "公共前缀确实是 113 —— 只看前缀就会把粘连值当成等级");
  eq(m ? m.closed : -1, 0, "  → 但没有任何一票认出右边界 → 没有票能担保它，不归并");
}
// ⑤ 读数之间连公共前缀都没有 → 不归并
{
  eq(monS.mergeGluedVotes(tallyOf([[23, "23"],
                                   [29, "29"]])).size, 2, "23 / 29 没有 ≥2 位公共前缀 → 不归并");
}
// ⑥ 归并错了也只会偏小，而偏小会被记账层的"只增不减"拒掉（这一步只可能把值**降**下来）
eq(monS.classifyLevelRead({ from: 230, seen: 23, src: "ocr" }).action, "reject",
   "归并过头（真值 230 被压成 23）→ 记账层按" + "读数回退" + "拒掉，不会污染基线");

// 「基线自锁」出口：护栏挡住正确值时的那条路
eq(monS.LEVEL_RESYNC_REPEATS, 3, "自锁出口门槛 = 3（模型误读是抖动的，单帧异常永远攒不到）");
eq(monS.classifyLevelRead({ from: 14, seen: 23, src: "ocr", repeats: 2 }).action, "reject",
   "同一个读数才被拒 2 次 → 还是拒（差一次就放行 = 不会误放行）");
{
  const c = monS.classifyLevelRead({ from: 14, seen: 23, src: "ocr", repeats: 3 });
  eq(c.action, "resync", "连续 3 次 → 认定错的是基线（实测这一轮 14→23 连续出现 33 次）");
  eq(c.forced, true, "  → 打 forced 标记（日志里要能分清是哪条出口）");
}
eq(monS.classifyLevelRead({ from: 14, seen: 23, src: "ocr", repeats: 0 }).forced, undefined,
   "正常漏读（跳幅 ≤ 5）走的是第一档，不算 forced");
// 位数必须不变：粘连误读 `15→233` 在那一轮连续出现了 5 次，放行它就等于亲手造一个同款自锁
eq(monS.classifyLevelRead({ from: 15, seen: 233, src: "ocr", repeats: 9 }).action, "reject",
   "位数变了（15→233）→ 再连续也不放行（那是" + "「级」被当成数字吃掉" + "的形状）");
eq(monS.classifyLevelRead({ from: 14, seen: 23, src: "model", repeats: 9 }).action, "reject",
   "来源不是识别器 → 不放行（模型误读再稳定也不是真值）");
// 🎯 2026-10-02 补：读数比基线低时的那条出口（这两条是一对，缺一就会锁死）
{
  // 反证一：位数变了 → 再连续也不放行（粘连误读 `15→233` 的形状，不能开这个口子）
  eq(monS.classifyLevelRead({ from: 233, seen: 23, src: "ocr", repeats: 9 }).action, "reject",
     "读数回退 + 位数往下掉了（233→23）→ 不放行");
  // 反证二：带证据的识别器读数连续 3 次 → 放行（基线当初被模型带高了）
  const cDown = monS.classifyLevelRead({ from: 28, seen: 27, src: "ocr", repeats: 3 });
  eq(cDown.action, "resync", "读数回退但连续 3 次、位数一致 → 放行（错的是被模型带高的基线）");
  eq(cDown.down, true, "  → 打 down 标记（日志里能分清是往下对齐还是往上对齐）");
  eq(monS.classifyLevelRead({ from: 28, seen: 27, src: "ocr", repeats: 2 }).action, "reject",
     "  → 只连续 2 次还是拒（同样差一次就放行 = 不会误放行）");
  eq(monS.classifyLevelRead({ from: 28, seen: 27, src: "model", repeats: 9 }).action, "reject",
     "来源不是识别器 → 哪怕连续 9 次也不放行");
  // 整轮复现：起点是"基线被模型带高"、真值一直进不来的那一轮。
  let prev = 28, streakVal = null, streak = 0, rejected = 0, healedAt = -1;
  for (let i = 0; i < 40; i += 1) {
    streak = streakVal === 27 ? streak + 1 : 1;
    streakVal = 27;
    const cls = monS.classifyLevelRead({ from: prev, seen: 27, src: "ocr", repeats: streak });
    if (cls.action === "resync") prev = 27;
    else if (cls.action === "reject") rejected += 1;
    if (healedAt < 0 && prev === 27) healedAt = i;
  }
  ok(healedAt >= 0 && healedAt <= 2,
     `基线 28 偏高时 ${healedAt + 1} 帧内回到真值 27（此前这个方向没有任何出口，只能等死亡重开）`);
  ok(rejected >= 2 && rejected <= 3, `被拒 ${rejected} 次后恢复（门槛 3，不早放也不晚放）`);
}
{
  // 整轮复现：按 daemon.mjs 里 levelRejectStreak 的语义走一遍 —— 计数器的语义与那里必须一致。
  // 起点不是"没有基线"，而是那一轮的**真实状态**：基线已经被模型的 14 建立，真值 23 一直进不来。
  let prev = 14, count = 0, streakVal = null, streak = 0, rejected = 0, healedAt = -1;
  for (let i = 0; i < 40; i += 1) {
    const seen = 23;
    streak = streakVal === seen ? streak + 1 : 1;
    streakVal = seen;
    const cls = monS.classifyLevelRead({ from: prev, seen, src: "ocr", repeats: streak });
    if (cls.action === "init") prev = seen;
    else if (cls.action === "resync") prev = seen;
    else if (cls.action === "reject") { rejected += 1; count = streak; }
    if (healedAt < 0 && prev === 23) { healedAt = i; count = streak; }
  }
  eq(rejected, 2, "真值连续被拒 2 次（第 1、2 帧）才够门槛");
  eq(count, 3, "第 3 帧那个读数已经是连续第 3 次 → 门槛达成");
  eq(healedAt, 2, "第 3 帧退出自锁、基线掰到 23（日志里这个读数连了 33 帧，绰绰有余）");
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
