#!/usr/bin/env node
// 把一个会话里所有打包好的 run 都拿到私有种子上重评一遍。
// 用途：报告"提交物得分"和"这个会话里最好的东西到底多好"——两个数常常不一样。
//   node tools/regrade.mjs /tmp/v3s/final-harvest
import fs from "node:fs";
import path from "node:path";
import { evaluate } from "../lib/grade.mjs";

const dir = process.argv[2];
if (!dir) { console.error("用法: node tools/regrade.mjs <sessionDir>"); process.exit(1); }
const ledger = JSON.parse(fs.readFileSync(path.join(dir, "ledger.json"), "utf8"));
const rows = [];
for (const r of ledger.runs) {
  const fin = path.join(r.dir, "final.json");
  if (!fs.existsSync(fin)) { rows.push({ name: r.name, state: r.state, score: null }); continue; }
  const ev = await evaluate({ srcDir: path.join(r.dir, "src"), finalPath: fin, sim: ledger.sim });
  rows.push({ name: r.name, seconds: r.seconds, cfg: r.config, score: ev.mean, ci: ev.ci10_90, tax: ev.taxonomy });
}
rows.sort((a, b) => (b.score ?? -1) - (a.score ?? -1));
console.log(`# ${path.basename(dir)}  sim=${ledger.sim}  提交=${ledger.submission?.name ?? "无"}${ledger.submission?.auto ? "(自动)" : ""}`);
for (const r of rows) {
  console.log(`  ${String(r.name).padEnd(12)} ${String(r.seconds ?? "-").padStart(4)}s ${String(r.cfg ?? "").padEnd(12)} ${r.score === null ? "无产物" : r.score.toFixed(1).padStart(6) + "  [" + r.ci.join(",") + "]"}`);
}
const best = rows.find((r) => r.score !== null);
if (best) console.log(`  最好：${best.name} = ${best.score}`);
