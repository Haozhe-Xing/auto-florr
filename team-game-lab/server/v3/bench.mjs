#!/usr/bin/env node
// 零样本批跑：对一组"只在评分时出现"的环境各跑一次完整会话，汇总成一张表。
// 这是回答"能不能适应训练集以外的游戏"的唯一入口。
//
//   node bench.mjs --sims maze,duel,sort --budget 90 --turns 14 --sessions 1
//   node bench.mjs --collect bench/2026-12-05T03-20     # 只汇总已有结果，不重跑
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";
import { NAMES, HELDOUT, DEV, specOf, open, practiceSeeds } from "./sims/index.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const { values: a } = parseArgs({
  options: {
    sims: { type: "string", default: HELDOUT.join(",") },
    budget: { type: "string", default: "90" },
    turns: { type: "string", default: "14" },
    restarts: { type: "string", default: "2" },
    sessions: { type: "string", default: "1" },
    variant: { type: "string", default: "network" },
    researcher: { type: "string", default: "llm" },
    collect: { type: "string" },
    tag: { type: "string", default: "" },
  },
});

const mean = (x) => (x.length ? x.reduce((p, q) => p + q, 0) / x.length : 0);

function baseline(sim) {
  const seeds = practiceSeeds(sim, 40);
  const spec = specOf(sim);
  const rnd = seeds.map((s) => {
    const e = open(sim, s);
    let g = 0;
    while (!e.done && g++ < spec.stepCap * 2) e.step(Math.floor(Math.random() * spec.actions));
    return e.score();
  });
  return Math.round(mean(rnd) * 10) / 10;
}

const dir = a.collect
  ? path.resolve(a.collect)
  : path.join(HERE, "bench", new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19) + (a.tag ? "-" + a.tag : ""));
fs.mkdirSync(dir, { recursive: true });

if (!a.collect) {
  const sims = a.sims.split(",").map((s) => s.trim()).filter(Boolean);
  for (const s of sims) {
    if (!NAMES.includes(s)) throw new Error("未知环境: " + s);
  }
  const n = Number(a.sessions);
  for (const s of sims) {
    for (let k = 0; k < n; k++) {
      const out = path.join(dir, `${s}-${k + 1}`);
      console.log(`\n=== ${s} 第 ${k + 1}/${n} 次会话 ===`);
      try {
        execFileSync("node", [
          path.join(HERE, "session.mjs"),
          "--sim", s, "--variant", a.variant, "--budget", a.budget,
          "--researcher", a.researcher, "--turns", a.turns, "--restarts", a.restarts,
          "--out", out, "--quiet",
        ], { stdio: "inherit", timeout: 45 * 60 * 1000 });
      } catch (e) {
        console.log(`⚠ ${s}#${k + 1} 会话失败: ${String(e).slice(0, 160)}`);
      }
    }
  }
}

// ── 汇总 ──────────────────────────────────────────────
const rows = [];
for (const name of fs.readdirSync(dir).sort()) {
  const f = path.join(dir, name, "result.json");
  if (!fs.existsSync(f)) continue;
  const r = JSON.parse(fs.readFileSync(f, "utf8"));
  rows.push({
    env: r.sim, set: DEV.includes(r.sim) ? "dev" : "heldout",
    score: r.score, spent: r.spent, budget: r.budget,
    submission: r.submission ? r.submission.name : null,
    runs: r.runs?.length ?? 0, error: r.error ?? null,
    session: r.session,
  });
}

const lines = [];
lines.push(`# 批跑汇总 ${path.basename(dir)}`);
lines.push("");
lines.push("| 环境 | 集合 | 随机 | 起点0s | 会话分 | 花了 | 提交 | runs | 备注 |");
lines.push("|---|---|---|---|---|---|---|---|---|");
for (const r of rows) {
  const b = baseline(r.env);
  lines.push(
    `| ${r.env} | ${r.set} | ${b} | ? | **${r.score ?? "?"}** | ${r.spent}/${r.budget}s | ${r.submission ?? "-"} | ${r.runs} | ${r.error ? "⚠ " + String(r.error).slice(0, 40) : ""} |`
  );
}
const held = rows.filter((r) => r.set === "heldout");
const dev = rows.filter((r) => r.set === "dev");
lines.push("");
lines.push(`heldout 平均 ${mean(held.map((r) => r.score ?? 0)).toFixed(1)}　dev 平均 ${mean(dev.map((r) => r.score ?? 0)).toFixed(1)}`);
lines.push("");
lines.push("「起点0s」列留空：起点分数要单独用 `--researcher none --final-seconds 30` 量，避免把两件事混在一次批跑里。");

const md = lines.join("\n");
fs.writeFileSync(path.join(dir, "SUMMARY.md"), md + "\n");
fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify({ dir: path.basename(dir), rows }, null, 2));
console.log("\n" + md);
console.log(`\n落盘：${path.join(dir, "SUMMARY.md")}`);
