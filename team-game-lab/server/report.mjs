// 汇总 runs/*.summary.json + 逐条 jsonl → RESULT.md
import fs from "node:fs";
import path from "node:path";

const ROOT = "__HOME__/.dsh/team-game";
const R = path.join(ROOT, "runs");
const files = fs.readdirSync(R).filter((f) => f.endsWith(".summary.json"));
const sums = files.map((f) => JSON.parse(fs.readFileSync(path.join(R, f), "utf8")));

// 每个 run 附带 jsonl 的补充指标
for (const s of sums) {
  const jl = path.join(R, s.runId + ".jsonl");
  s.detail = [];
  if (fs.existsSync(jl)) {
    s.detail = fs.readFileSync(jl, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  }
  const scores = s.detail.map((r) => r.score).filter((x) => Number.isFinite(x));
  // 最后一次得分增长发生在第几步：越小说明越早卡死
  let lastGain = -1, prev = -1;
  scores.forEach((v, i) => { if (v > prev) { lastGain = i; prev = v; } });
  s.lastGainStep = lastGain;
  s.maxScore = scores.length ? Math.max(...scores) : null;
}

const gOrder = { "2048": 0, aim: 1, snake: 2 };
const mOrder = { random: 0, solo: 1, team: 2, teamv: 3 };
sums.sort((a, b) => (gOrder[a.game] - gOrder[b.game]) || (mOrder[a.mode] - mOrder[b.mode]) || (a.runId < b.runId ? -1 : 1));

const groups = new Map();
for (const s of sums) {
  const k = s.game + "|" + s.mode + (s.variant ? "·" + s.variant : "");
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push(s);
}

const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const r1 = (x) => Math.round(x * 10) / 10;

const lines = [];
lines.push("| 游戏 | 模式 | 局数 | 得分（各局） | 均分 | 步数 | 单步(ms) | 决策(ms) | 操控(ms) | 无效动作率 | 重试 | 兜底率 |");
lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|");
for (const [k, list] of groups) {
  const [game, mode] = k.split("|");
  const scores = list.map((x) => x.finalScore);
  lines.push([
    "|", game, "|", mode, "|", list.length, "|",
    scores.map((s) => (s == null ? "-" : s)).join(" / "), "|",
    r1(avg(scores.filter((x) => x != null))), "|",
    r1(avg(list.map((x) => x.steps))), "|",
    Math.round(avg(list.map((x) => x.avgStepMs))), "|",
    Math.round(avg(list.map((x) => x.deciderAvgMs))), "|",
    Math.round(avg(list.map((x) => x.operatorAvgMs))), "|",
    r1(avg(list.map((x) => x.invalidRate || 0))), "|",
    list.reduce((a, x) => a + (x.retries || 0), 0), "|",
    r1(avg(list.map((x) => x.fallbackRate))), "|",
  ].join(" "));
}

const md = [
  "# 三层团队玩网页游戏 · 对照结果",
  "",
  `生成时间 ${new Date().toISOString()}　局数 ${sums.length}`,
  "",
  ...lines,
  "",
  "## 每局明细",
  "",
  "| runId | 模式 | 步数 | 终分 | 卡死步(最后增长) | 墙钟(s) |",
  "|---|---|---|---|---|---|",
  ...sums.map((s) => `| ${s.runId} | ${s.mode} | ${s.steps} | ${s.finalScore ?? "-"} | ${s.lastGainStep} | ${s.wallSec} |`),
  "",
].join("\n");

fs.writeFileSync(path.join(ROOT, "RESULT.md"), md);
console.log(md);
