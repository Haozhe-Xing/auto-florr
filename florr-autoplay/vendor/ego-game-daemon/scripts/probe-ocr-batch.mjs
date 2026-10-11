// probe-ocr-batch.mjs — 在多帧上统计 OCR 读卡名的稳定性（决定 minVotes 是否够用）。
// 用法: node probe-ocr-batch.mjs [--n 12] [--dir <帧目录>] [--scales 3,4,5,6]
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

// 技能根：<…>/skills —— 相对本文件推导，不绑死 ~/.workbuddy/skills。
const SKILLS_ROOT = process.env.SKILLS_ROOT || new URL("../../", import.meta.url).pathname.replace(/\/$/, "");
const pixels = await import(`${SKILLS_ROOT}/ego-browser-core/scripts/pixels.mjs`);
const monitor = await import(`${SKILLS_ROOT}/ego-game-daemon/scripts/monitor.mjs`);
const ocr = await import(`${SKILLS_ROOT}/ego-game-daemon/scripts/ocr.mjs`);

const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const n = Number(arg("--n", "12"));
const dir = arg("--dir", path.join(os.homedir(), ".ego-game/runs/florr.io"));
const scales = arg("--scales", ocr.SCALES.join(",")).split(",").map(Number).filter(Boolean);
const minVotes = Number(arg("--min-votes", "2"));

const all = fs.readdirSync(dir).filter((f) => f.endsWith(".png") && !f.includes("latest"))
  .map((f) => ({ f: path.join(dir, f), m: fs.statSync(path.join(dir, f)).mtimeMs }))
  .sort((a, b) => b.m - a.m).slice(0, n);

const perSlot = new Map();
let readSum = 0, totalSum = 0, weakHigh = 0;
for (const { f } of all) {
  let img;
  try { img = pixels.decodePng(fs.readFileSync(f)); } catch { continue; }
  const g = monitor.deckGeometry(img);
  if (!g || !g.rows || !g.rows.length) continue;
  const boxes = monitor.slotBoxes(img);
  const r = ocr.readDeckText(img, boxes, pixels, { scales, minVotes });
  readSum += r.read; totalSum += r.total;
  const line = [];
  for (const s of r.slots) {
    const k = `${s.row}:${s.i}`;
    if (!perSlot.has(k)) perSlot.set(k, { seen: 0, miss: 0, names: new Map(), singleHi: 0 });
    const e = perSlot.get(k);
    e.seen++;
    if (s.name) e.names.set(s.name, (e.names.get(s.name) || 0) + 1);
    else {
      e.miss++;
      if (s.best1) e.singleHi++;
    }
    line.push(s.name || "·");
  }
  console.log(`${path.basename(f)}  读 ${r.read}/${r.total}  [${line.join(" ")}]${r.weak.length ? "  单票: " + r.weak.join(",") : ""}`);
  if (r.weak.length) weakHigh++;
}

console.log(`\n=== 汇总（${all.length} 帧，平均读 ${(readSum / Math.max(1, all.length)).toFixed(1)}/${(totalSum / Math.max(1, all.length)).toFixed(1)}）`);
for (const k of [...perSlot.keys()].sort((a, b) => (Number(a.split(":")[0]) - Number(b.split(":")[0])) || (Number(a.split(":")[1]) - Number(b.split(":")[1])))) {
  const e = perSlot.get(k);
  const top = [...e.names.entries()].sort((a, b) => b[1] - a[1]);
  const uni = top.length === 1 ? "稳定" : `有 ${top.length} 种`;
  console.log(`${k}  命中 ${e.names.size ? top[0][1] : 0}/${e.seen}  ${uni}  ${top.map(([nm, c]) => `${nm}×${c}`).join(" ") || "全空"}`);
}
console.log(`\n# 出现「单票待定」的帧数: ${weakHigh}/${all.length}`);
