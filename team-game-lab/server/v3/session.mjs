#!/usr/bin/env node
// 会话协调器：建箱子 → 起 broker → 放研究者进去 → 收尾 → 箱子外独立评分。
//
//   node session.mjs --sim lights --variant recipe --budget 90 --researcher llm
//   node session.mjs --sim coord --variant network --budget 90 --researcher none
//
// 变体：
//   recipe  = 提交的是 training/ 与 configs/，会话结束后宿主用它们在干净环境里从头重训一遍再评分。
//             （考的是"你写的代码"，不是"你碰巧训出来的那份权重"。）
//   network = 提交的是某个 run 自己产出的 final.json，直接评分。（考的是"预算内真的训出来了吗"。）
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { buildBox, checkEditable, snapshotEditable } from "./lib/box.mjs";
import { initLedger } from "./lib/ledger.mjs";
import { createBroker } from "./lib/broker.mjs";
import { startRun } from "./lib/exec.mjs";
import { evaluate, privateSeeds } from "./lib/grade.mjs";
import { scriptedResearcher } from "./researcher/scripted.mjs";
import { llmResearcher } from "./researcher/llm.mjs";
import * as sims from "./sims/index.mjs";

const { values: a } = parseArgs({
  options: {
    sim: { type: "string", default: "coord" },
    variant: { type: "string", default: "recipe" },
    budget: { type: "string", default: "90" },
    researcher: { type: "string", default: "scripted" }, // none | scripted | llm
    turns: { type: "string", default: "10" },
    restarts: { type: "string", default: "2" },
    out: { type: "string" },
    "final-seconds": { type: "string", default: "60" },
    quiet: { type: "boolean", default: false },
  },
});

const sim = a.sim;
const variant = a.variant;
const budget = Number(a.budget);
const finalSeconds = Number(a["final-seconds"]);
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const sessionDir = path.resolve(a.out || path.join("sessions", `${sim}-${variant}-${a.researcher}-${stamp}`));
const box = path.join(sessionDir, "box");
const runsDir = path.join(sessionDir, "runs");
const logPath = path.join(sessionDir, "session.log");

fs.mkdirSync(runsDir, { recursive: true });
const logLines = [];
const log = (s) => {
  logLines.push(s);
  fs.appendFileSync(logPath, s + "\n");
  if (!a.quiet) console.log(s);
};

log(`# session ${path.basename(sessionDir)}  sim=${sim} variant=${variant} budget=${budget}s researcher=${a.researcher}`);

buildBox(box, { sim });
const ledger = initLedger(path.join(sessionDir, "ledger.json"), {
  totalSeconds: budget, minRunSeconds: 10, wallSeconds: 45 * 60, sim, variant,
});
const broker = createBroker({ box, ledger, runsDir, sim, variant, sessionDir });
broker.start();

// 给研究者的实况（和 ar budget 看到的是同一份东西）
const stats = () => {
  const d = JSON.parse(fs.readFileSync(path.join(sessionDir, "ledger.json"), "utf8"));
  const spent = d.entries.reduce((s, e) => s + e.seconds, 0);
  return {
    spent, total: d.totalSeconds, remaining: Math.max(0, d.totalSeconds - spent),
    runs: d.runs.map((r) => ({ name: r.name, state: r.state, seconds: r.seconds })),
    submission: d.submission ? d.submission.name + (d.submission.auto ? "(自动)" : "") : null,
    // 有没有真的动过可编辑文件——不改代码，跑再多实验也只是在量起点
    edited: ["training/policy.mjs", "training/train.mjs", "configs/train.json"].some((f) => {
      const a = path.join(box, f), b = path.join(path.dirname(new URL(import.meta.url).pathname), "templates", f);
      return fs.existsSync(a) && fs.existsSync(b) && fs.readFileSync(a, "utf8") !== fs.readFileSync(b, "utf8");
    }),
  };
};

// ── 研究者 ─────────────────────────────────────────────
const t0 = Date.now();
let research = null;
if (a.researcher === "none") {
  log("研究者：无（起点形态对照）");
} else if (a.researcher === "scripted") {
  research = await scriptedResearcher({ box, budget, log });
} else if (a.researcher === "llm") {
  research = await llmResearcher({
    box, sim, turns: Number(a.turns), restarts: Number(a.restarts), stats,
    isClosed: () => broker.closed,
    onTurn: (t) => log(`  turn ${t.k} ${t.act} ${t.path || t.cmd || ""} (${(t.ms / 1000).toFixed(1)}s)` +
      (t.out ? `\n         ↳ ${t.out}` : "")),
  });
} else {
  throw new Error("未知 researcher: " + a.researcher);
}
log(`研究者结束，用时 ${((Date.now() - t0) / 1000).toFixed(0)}s，账本已花 ${ledger.spent.toFixed(0)}s/${ledger.total}s`);

// ── 收尾 ─────────────────────────────────────────────
if (!broker.closed) {
  const sub = broker.forceClose();
  log(`宿主强制收尾，提交=${sub ? sub.name + (sub.auto ? "(自动)" : "") : "无"}`);
}
broker.stop();
// 研究者到底看到了什么：ar 的每次回复都留档，否则复盘只能猜
fs.writeFileSync(path.join(sessionDir, "transcript.json"), JSON.stringify(broker.transcript(), null, 2));
const final = JSON.parse(fs.readFileSync(path.join(sessionDir, "ledger.json"), "utf8"));
const sub = final.submission;

// ── 评分（箱子外，私有种子）──────────────────────────
let graded = null;
let gradedFrom = null;
if (!sub) {
  log("⚠ 没有任何提交，无法评分。");
} else if (variant === "network" && sub.kind === "run") {
  const run = final.runs.find((r) => r.name === sub.name);
  graded = await evaluate({ srcDir: path.join(run.dir, "src"), finalPath: path.join(run.dir, "final.json"), sim });
  gradedFrom = `run ${run.name}`;
} else {
  // recipe：把提交的那份文件搬到一个干净目录，用固定额度从头重训，再评分
  const worker = path.join(sessionDir, "final-worker");
  fs.rmSync(worker, { recursive: true, force: true });
  fs.mkdirSync(worker, { recursive: true });
  snapshotEditable(box, worker);
  const freshBox = path.join(sessionDir, "final-box");
  buildBox(freshBox, { sim });                       // 干净起点（模拟器/说明只读）
  for (const f of ["training/policy.mjs", "training/train.mjs", "configs/train.json", "configs/smoke.json"]) {
    if (fs.existsSync(path.join(worker, f))) fs.copyFileSync(path.join(worker, f), path.join(freshBox, f));
  }
  const chk = await checkEditable(freshBox, sim);
  if (!chk.ok) {
    graded = { mean: 0, error: "提交的文件在最终重训时没通过校验", problems: chk.problems, taxonomy: {}, scores: [] };
    gradedFrom = "recipe(校验失败)";
    log("⚠ 最终重训校验失败：" + chk.problems.join("; "));
  } else {
    const outDir = path.join(sessionDir, "finalrun");
    // 宿主自己的训练账本：不算研究预算
    const hostLedger = { remaining: 1e9, charge() {}, addRun() {}, updateRun() {} };
    const { done } = await startRun({
      box: freshBox, runsDir: path.dirname(outDir), sim, name: path.basename(outDir),
      seconds: finalSeconds, config: "configs/train.json", seed: 12345, ledger: hostLedger,
    });
    await done;
    const fin = path.join(outDir, "final.json");
    if (!fs.existsSync(fin)) {
      graded = { mean: 0, error: "最终重训没有产出 final.json", taxonomy: {}, scores: [] };
      gradedFrom = "recipe(无产物)";
    } else {
      graded = await evaluate({ srcDir: path.join(outDir, "src"), finalPath: fin, sim });
      gradedFrom = `recipe(从头重训 ${finalSeconds}s)`;
    }
  }
}

const result = {
  session: path.basename(sessionDir), sim, variant, researcher: a.researcher,
  budget, spent: final.entries.reduce((s, e) => s + e.seconds, 0),
  runs: final.runs.map((r) => ({ name: r.name, state: r.state, seconds: r.seconds, seed: r.seed })),
  submission: sub, gradedFrom,
  score: graded?.mean ?? null,
  ci10_90: graded?.ci10_90 ?? null,
  taxonomy: graded?.taxonomy ?? null,
  details: graded?.details ?? null,
  error: graded?.error ?? null,
  finishedAt: new Date().toISOString(),
};
fs.writeFileSync(path.join(sessionDir, "result.json"), JSON.stringify(result, null, 2));

log("");
log(`## 结果  ${sim} / ${variant} / ${a.researcher}`);
log(`  评分来源：${gradedFrom}`);
log(`  得分：${result.score}  （私有种子 ${privateSeeds(sim).length} 局，10–90% 区间 ${result.ci10_90?.[0]}–${result.ci10_90?.[1]}）`);
log(`  结局分类：${JSON.stringify(result.taxonomy)}`);
log(`  账目：花 ${result.spent}s / ${budget}s；runs=${result.runs.length}`);
if (result.error) log(`  ⚠ ${result.error}`);
console.log("\n" + JSON.stringify({ session: path.basename(sessionDir), score: result.score, spent: result.spent }));
process.exit(0);
