// test-ocr.mjs — 专用文字识别（ocr.mjs）的回归。**全离线**：不装识别器、不碰网络也能跑。
// 覆盖：文本清洗 / 取最优文本 / 多尺度投票（含单票高门槛例外）/ 与模型读数的合并 /
//       真帧命中率（有存档帧时才算，按**帧名**挑固定三种状态，没帧就跳过并说明）。
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const SKILLS_ROOT = path.resolve(process.env.SKILLS_ROOT || path.join(os.homedir(), ".workbuddy/skills"));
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
const dir = path.join(os.homedir(), ".workbuddy/ego-game-runs/florr.io");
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
// 每种状态各取**最新**的那一张（同名帧会存很多份，旧的没必要跑）
const frames = TALENT_FRAMES
  .map((tag) => allPng.filter((x) => x.f.endsWith(`-${tag}.png`)).sort((a, b) => b.m - a.m)[0]?.f)
  .filter(Boolean);
if (!frames.length) {
  console.log(`  · 没有存档的卡组帧（找过 ${TALENT_FRAMES.join(" / ")}）→ 跳过（不算失败）`);
} else if (!ocr.ocrAvailable()) {
  console.log("  · 识别器未安装 → 跳过（不算失败）");
} else {
  const pixels = await import(`${SKILLS_ROOT}/ego-browser-core/scripts/pixels.mjs`);
  const mon = await import(`${SKILLS_ROOT}/ego-game-daemon/scripts/monitor.mjs`);
  let reads = [];
  for (const f of frames) {
    const img = pixels.decodePng(fs.readFileSync(f));
    const r = ocr.readDeckText(img, mon.slotBoxes(img), pixels, {});
    reads.push(r.read / Math.max(1, r.total));
    console.log(`  · ${path.basename(f)}  ${r.read}/${r.total}`);
  }
  const avg = reads.reduce((a, b) => a + b, 0) / reads.length;
  ok(avg >= 0.8, `平均命中率 ${(avg * 100).toFixed(0)}% ≥ 80%（真机实测 13~14/14）`);
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
