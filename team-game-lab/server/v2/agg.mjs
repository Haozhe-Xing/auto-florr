// 汇总 runs/*.summary.json → 表格（按游戏×模式，取该组合最新一条）
import fs from "node:fs";
import path from "node:path";

const ROOT = "__HOME__/.dsh/team-game/v2/runs";
const files = fs.readdirSync(ROOT).filter((f) => f.endsWith(".summary.json"));
const rows = files.map((f) => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, f), "utf8")); } catch { return null; } }).filter(Boolean);

const latest = new Map();
for (const r of rows) {
  const k = `${r.game}|${r.mode}`;
  const prev = latest.get(k);
  if (!prev || String(r.runId) > String(prev.runId)) latest.set(k, r);
}
const games = [...new Set([...latest.values()].map((r) => r.game))];
const order = ["random", "solo", "team"];

const fmt = (v, d = 0) => (v === null || v === undefined ? "—" : (typeof v === "number" ? (Number.isInteger(v) ? String(v) : v.toFixed(d)) : String(v)));
const out = [];
out.push("| 游戏 | 机制 | 模式 | 步数 | 得分 | 有效动作率 | 平均步耗时 | 备注 |");
out.push("|---|---|---|---|---|---|---|---|");
for (const g of games) {
  for (const m of order) {
    const r = latest.get(`${g}|${m}`);
    if (!r) continue;
    const note = [r.stopped, r.scoreLabel ? `分数=${r.scoreLabel}` : "", r.invalidCount ? `无效${r.invalidCount}` : ""].filter(Boolean).join(" / ");
    out.push(`| ${g} | ${r.genre}·${r.channel} | ${m} | ${r.steps} | ${fmt(r.score)} | ${r.validRate === null ? "—" : fmt(r.validRate, 2)} | ${fmt(r.avgStepMs)}ms | ${note} |`);
  }
}
fs.writeFileSync(path.join(ROOT, "..", "RESULT-v2.md"), "# v2 对照结果\n\n" + out.join("\n") + "\n");
console.log(out.join("\n"));
