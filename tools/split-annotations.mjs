// split-annotations.mjs —— 把标注数据集按「帧的真实时间」切成 train / val。
//
// 为什么按时间切、不随机切：区域分类这一层要教小模型的是「卡组栏在哪」，而游戏 UI 会换代。
// 随机切会把同一时期的帧同时塞进 train 和 val → val 看着漂亮、其实只是背住了那时期的样子，
// 换 UI 照样失效。按 frame_at（帧自己的 mtime，不是标注时间 at）排序、取最早的一部分当 train、
// 最新的一部分当 val，val 才算「没见过的未来帧」的体检。
//
// 纪律（和 annotate-deck.mjs 一致）：只收 keep:true 的记录；target 用**像素真值**，
// 不是 122B 的口癖（completion 仅供参考，训练目标应是真值）。
//
// 用法：
//   node tools/split-annotations.mjs                         # 默认切 deck-annotations.jsonl
//   node tools/split-annotations.mjs --val-ratio 0.15
//   node tools/split-annotations.mjs --src x.jsonl --out-dir /tmp/split
//
// 输出：<out-dir>/train.jsonl、<out-dir>/val.jsonl（每行一条 kept 记录，额外带 target 字段）。
//       这两个文件能被 annotate-report.mjs 直接读（它按 keep:true 过滤）。
import fs from "node:fs";
import path from "node:path";

const HOME = process.env.HOME || "";
const SRC = process.argv.includes("--src")
  ? process.argv[process.argv.indexOf("--src") + 1]
  : `${HOME}/.workbuddy/ego-game-runs/deck-annotations.jsonl`;
const OUT_DIR = (() => {
  const i = process.argv.indexOf("--out-dir");
  return i >= 0 ? process.argv[i + 1] : path.dirname(SRC);
})();
const VAL_RATIO = (() => {
  const i = process.argv.indexOf("--val-ratio");
  const v = i >= 0 ? Number(process.argv[i + 1]) : 0.15;
  return Math.min(0.5, Math.max(0.02, v));
})();

if (!fs.existsSync(SRC)) { console.log(`没有 ${SRC}`); process.exit(1); }

const RUNS = `${process.env.HOME}/.workbuddy/ego-game-runs`;
const FRAME_DIR = `${RUNS}/florr.io`;

const rows = fs.readFileSync(SRC, "utf8").split("\n").filter((l) => l.trim())
  .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const kept = rows.filter((r) => r.keep === true);
console.log(`总 ${rows.length} 条，keep:true ${kept.length} 条`);

// 取帧真实时间：优先用记录里的 frame_at；早期那批（从线上 ui_layout 还原的 32 对）没有这个字段，
// 就回退到帧文件自己的 mtime —— 这正是 annotate-deck.mjs 当年写 frame_at 的来源，值一致。
// 都拿不到的（帧文件已被清掉）排到最后，不丢、但不参与时间切分。
let recovered = 0;
const frameAtOf = (r) => {
  if (r.frame_at) return r.frame_at;
  try {
    const p = path.join(FRAME_DIR, r.frame);
    if (fs.existsSync(p)) { recovered++; return new Date(fs.statSync(p).mtimeMs).toISOString(); }
  } catch { /* 忽略 */ }
  return null;
};
// 每条记录只解析一次（否则 recovered 会按调用次数重复计数）；sort/打印都复用 _fa。
for (const r of kept) r._fa = frameAtOf(r);
const ts = (r) => { const f = r._fa; return f ? Date.parse(f) : Number.POSITIVE_INFINITY; };
kept.sort((a, b) => ts(a) - ts(b));

const cut = Math.floor((1 - VAL_RATIO) * kept.length);
const train = kept.slice(0, cut);
const val = kept.slice(cut);
const d10 = (r) => (r && r._fa ? r._fa.slice(0, 10) : "?");
console.log(`时间切分（val-ratio=${VAL_RATIO}）：train ${train.length} / val ${val.length}  ` +
  `(cut 在帧 ${d10(kept[cut - 1])} ↔ ${d10(kept[cut])})`);

// target：像素真值框，写成模型该吐的结构化输出（与 buildLayoutPrompt 期望的形状一致）。
// 训练时 assistant 端就学这个，而不是 122B 的 completion 口癖。
const mkTarget = (r) => {
  const b = Array.isArray(r.truth) ? r.truth : (Array.isArray(r.box) ? r.box : null);
  if (!b || b.length !== 4) return null;
  return { regions: [{ name: r.spec || "deck", box: b.map((v) => +v.toFixed(4)) }] };
};

const write = (file, subset) => {
  const lines = subset.map((r) => {
    const out = { ...r };
    const t = mkTarget(r);
    if (t) out.target = t;
    return JSON.stringify(out);
  });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join("\n") + "\n");
};

const trainPath = path.join(OUT_DIR, "train.jsonl");
const valPath = path.join(OUT_DIR, "val.jsonl");
write(trainPath, train);
write(valPath, val);

const iouStats = (sub) => {
  const a = sub.map((r) => r.iou).filter((x) => typeof x === "number").sort((x, y) => x - y);
  const q = (p) => a.length ? a[Math.min(a.length - 1, Math.floor(a.length * p))].toFixed(2) : "-";
  return a.length ? `IoU 中位 ${q(0.5)} / p90 ${q(0.9)} (n=${a.length})` : "(无 iou)";
};
console.log(`train -> ${trainPath}   ${iouStats(train)}`);
console.log(`val   -> ${valPath}   ${iouStats(val)}`);
console.log(`val 帧时间范围：${val[0]?._fa?.slice(0, 10)} → ${val[val.length - 1]?._fa?.slice(0, 10)}  （其中 ${recovered} 条由帧文件 mtime 回退）`);
console.log("完成。可分别对两份跑：node tools/annotate-report.mjs <文件> 体检。");
