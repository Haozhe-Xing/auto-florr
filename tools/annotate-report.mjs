// annotate-report.mjs —— 给标注结果出一份体检报告（跑一批就跑它一次，别靠翻日志）。
//
// 回答三个问题：
//   ① 这批数据够不够？（微调 200~500 对是上一轮评估出来的门槛；低于这个数只是"能跑通"）
//   ② 质量行不行？（IoU 分布；如果几乎全被 IoU 闸拒掉，说明真值口径和模型不是一个东西）
//   ③ 122B 有没有**系统偏向**？（各边平均偏移 —— 有偏向就说明提示词在教它画大/画小，
//      而这种偏向微调之后会消失，因为训练集里的目标帧是像素真值）
//
// 用法：
//   node tools/annotate-report.mjs [jsonl 路径]
//   node tools/annotate-report.mjs --export train.jsonl [jsonl 路径]   # 导出微调用文本对
import fs from "node:fs";

// ⚠️ 先摘掉 --export 及其参数再找输入路径：否则导出文件会被当成（还不存在的）输入文件。
const argv = process.argv.slice(2);
const exportTo = (() => { const i = argv.indexOf("--export"); const v = i >= 0 ? argv[i + 1] : null; return v || null; })();
const rest = argv.filter((a) => a !== "--export" && a !== exportTo);
const { SKILLS_DIR, RUNS_DIR } = await import("../lib/ego-paths.mjs");
const p = rest.find((a) => !a.startsWith("--")) || `${RUNS_DIR}/deck-annotations.jsonl`;
if (!fs.existsSync(p)) { console.log(`没有 ${p}`); process.exit(1); }
const rows = fs.readFileSync(p, "utf8").split("\n").filter((l) => l.trim())
  .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

const kept = rows.filter((r) => r.keep);
const skip = rows.filter((r) => !r.keep);
const byWhy = {};
for (const r of skip) byWhy[r.why] = (byWhy[r.why] || 0) + 1;

const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * p))] : NaN; };
const n = kept.length;
const ious = kept.map((r) => r.iou);
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : NaN);

console.log(`文件 ${p}`);
console.log(`总记录 ${rows.length}   进训练集 ${n}   未收 ${skip.length}  ${JSON.stringify(byWhy)}`);
if (n) {
  console.log(`IoU：min ${q(ious, 0).toFixed(2)}  p25 ${q(ious, 0.25).toFixed(2)}  ` +
    `中位 ${q(ious, 0.5).toFixed(2)}  p75 ${q(ious, 0.75).toFixed(2)}  p90 ${q(ious, 0.9).toFixed(2)}`);
  console.log(`IoU < 0.5 的（真被闸拒的）${kept.filter((r) => r.iou < 0.5).length} 条`);
}
if (n && kept[0].box) {
  const d = { 左: [], 上: [], 右: [], 下: [] };
  for (const r of kept) { const [b, t] = [r.box, r.truth]; d.左.push(b[0] - t[0]); d.上.push(b[1] - t[1]); d.右.push(b[2] - t[2]); d.下.push(b[3] - t[3]); }
  const W = 1910;   // florr 视口宽（框是归一化的，换算成像素才看得出量级）
  console.log(`各边平均偏移（模型 − 真值，正=画大了）：` +
    Object.entries(d).map(([k, v]) => `${k} ${mean(v) >= 0 ? "+" : ""}${mean(v).toFixed(4)}(≈${(mean(v) * W).toFixed(0)}px)`).join("  "));
}
// 时间跨度：数据集跨了**帧自己的**多少天（拿 `at`（标注时间）算会得出 1 天这个假结论；
//   跨天少 = 帧全挤在一小段时间里，UI 一换代这批标注会集体失效）
const days = new Set(kept.map((r) => String(r.frame_at || "").slice(0, 10)).filter(Boolean));
console.log(`帧的时间跨度 ${days.size} 天：${[...days].sort().join(" → ")}`);
console.log(n < 200 ? `⚠️ 数量还不到 200，够跑通但不够稳` : `✓ 数量够（${n} 对）`);

// 导出微调用文本对：输入侧是**全程不变的** buildLayoutPrompt([deck])，输出侧是 122B 原话，
// 标签用真值（truth）—— 因为要教小模型的是真值长什么样，不是 122B 的口癖。
if (exportTo) {
  const rows = kept.filter((r) => r.completion && r.truth);
  // 早批的记录没有 `prompt` 字段（那一行是后加的），用注册表现算一个 —— 提示词全程没变过，
  // 所以算出来的与当时喂进去的是同一份。
  let promptText = rows.find((r) => r.prompt)?.prompt || "";
  if (!promptText) {
    const S = SKILLS_DIR;
    const layout = await import(`${S}/ego-ui-locate/scripts/layout.mjs`);
    const { registry, resolveGame } = await import(`${S}/ego-game-registry/scripts/registry.mjs`);
    const { def } = resolveGame(await registry(), "florr.io");
    const spec = layout.regionSpecsFromDef(def).find((s) => s.name === (rows[0]?.spec || "deck"));
    if (spec) promptText = layout.buildLayoutPrompt([spec]);
  }
  const head = { $prompt: promptText, $note: "completion=模型原话, box=像素真值(归一化), image=帧文件名" };
  const lines = [JSON.stringify(head), ...rows.map((r) => JSON.stringify({
    image: r.frame, box: r.truth, completion: r.completion, iou: r.iou, frame_at: r.frame_at || null,
  }))];
  fs.writeFileSync(exportTo, lines.join("\n") + "\n");
  console.log(`导出 ${rows.length} 条 -> ${exportTo}`);
}
