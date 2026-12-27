// Lumine2 工作流驱动（ego-browser 内运行）：配置 -> 入口 -> 就绪门禁 -> 模型循环 -> 汇总
// 用法（宿主侧）：python3 workflow.py drive <config.json>
// 本文件由 workflow.py 通过 stdin 喂给 ego-browser，不直接执行。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const ROOT = "__HOME__/.dsh/team-game/lumine2";
// ego-browser 的 nodejs 运行时不透传自定义环境变量（LUMINE2_CONFIG 实测丢失），
// 改成 CLI 写入固定活动配置文件；env 仅作为本机直跑时的兜底。
const CFG_PATH = process.env.LUMINE2_CONFIG || path.join(ROOT, ".active-config.json");
const CFG = JSON.parse(fs.readFileSync(CFG_PATH, "utf8"));
const RUN_ID = CFG.runId || "run-" + new Date().toISOString().replace(/[-:.]/g, "").slice(0, 14);
const SHOT_DIR = path.join(ROOT, "runs", RUN_ID);
fs.mkdirSync(SHOT_DIR, { recursive: true });
const LOG = path.join(SHOT_DIR, "steps.jsonl");
const say = (o) => fs.appendFileSync(LOG, JSON.stringify(o) + "\n");
const md5 = (s) => crypto.createHash("md5").update(String(s)).digest("hex").slice(0, 12);

const { decodeAction, createExecutor } = await import("file://" + path.join(ROOT, "tools.mjs"));
const { makeStableGate } = await import("file://" + path.join(ROOT, "gate.mjs"));

const task = await taskSpace("lumine2-workflow");
const page = task.page("p1");
try { await page.dismissDialog(); } catch {}
const vp = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
const ex = createExecutor(page, vp);

async function ask(payload) {
  const r = await fetch("http://127.0.0.1:" + (CFG.port || 8909) + "/act", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return r.json();
}

// ── 0. 导航 + 入口动作（真实指针，canvas 页面 el.click() 无效） ─────────────
await page.goto(CFG.url, { waitUntil: "domcontentloaded", timeout: 60000 });
await page.waitForTimeout(Number(CFG.warmupMs || 2000));
say({ event: "start", url: CFG.url, instruction: CFG.instruction, viewport: vp, runId: RUN_ID });

for (const pc of CFG.preclickSteps || []) {
  if (Array.isArray(pc.xy)) {
    await page.mouse.click(Math.round(vp.w * pc.xy[0]), Math.round(vp.h * pc.xy[1]),
                           { label: "entry:" + String(pc.text || "") });
  }
  await page.waitForTimeout(Number(pc.waitMs || 3000));
  say({ event: "preclick", text: pc.text || "", xy: pc.xy || null });
}

// ── 1. 就绪门禁：必须先看到可玩画面，否则模型在加载屏出空动作无法归因 ──────
const RG = CFG.ready || {};
let ready = { ready: false, reason: "not-run" }, readySec = 0;
if (RG.enabled === false) {
  ready = { ready: true, reason: "disabled" };
  say({ event: "ready", ...ready });
} else {
  const gate = makeStableGate(RG);
  const deadline = Date.now() + Number(RG.timeoutMs || 120000);
  let prevHash = null, polls = 0;
  const reasons = {}, tReady = Date.now();
  while (Date.now() < deadline) {
    const text = await page.evaluate(() => (document.body.innerText || "").slice(0, 800)).catch(() => "");
    const canvas = await page.evaluate(() =>
      Array.from(document.querySelectorAll("canvas")).filter((c) => c.width > 20 && c.height > 20).length).catch(() => 0);
    const raw = await page.screenshot({ raw: true }).catch(() => null);
    const hash = raw ? md5(raw) : null;
    const g = gate({ text, canvas, hash, prevHash });
    for (const r of String(g.reason).split("|")) reasons[r] = (reasons[r] || 0) + 1;
    prevHash = hash; polls++;
    if (g.ready) { ready = { ready: true, reason: g.reason, polls }; break; }
    await page.waitForTimeout(Number(RG.pollMs || 1500));
  }
  readySec = (Date.now() - tReady) / 1000;
  if (!ready.ready) ready = { ready: false, reason: "timeout", polls, reasons, lastHash: prevHash,
                              lastText: text.slice(0, 120) };
  say({ event: "ready", ...ready, readySec });
}

// ── 2. 主循环：只有门禁通过才跑模型 ────────────────────────────────────────
const history = [], frames = [], rows = [];
let stopped = ready.ready ? "steps" : "not-ready";
if (ready.ready) {
  for (let i = 0; i < Number(CFG.steps || 8); i++) {
    const shot = path.join(SHOT_DIR, "frame-" + String(i).padStart(2, "0") + ".png");
    try { await page.screenshot({ path: shot }); } catch {}
    if (!fs.existsSync(shot)) {
      try {
        const raw = await page.screenshot({ raw: true });
        fs.writeFileSync(shot, Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), "base64"));
      } catch {}
    }
    if (!fs.existsSync(shot)) { say({ step: i, error: "screenshot failed" }); stopped = "screenshot"; break; }
    frames.push(shot);
    while (frames.length > Number(CFG.historyFrames || 4)) { frames.shift(); if (history.length) history.shift(); }

    const t0 = Date.now();
    let r;
    try {
      r = await ask({ frames: frames.slice(), instruction: CFG.instruction,
                      history: history.slice(), maxTokens: Number(CFG.maxTokens || 96),
                      mode: CFG.mode || "Adaptive Thinking" });
    } catch (e) { say({ step: i, error: "server: " + String(e).slice(0, 200) }); stopped = "server"; break; }
    if (!r || !r.ok) { say({ step: i, error: (r && r.error) || "server error" }); stopped = "infer"; break; }

    const row = { step: i, serverSec: r.inferSec, wallSec: (Date.now() - t0) / 1000,
                  frames: r.frames, raw: String(r.raw || "").slice(0, 400),
                  parseError: r.parseError || null, action: r.action || null };
    try {
      row.pageText = (await page.evaluate(() => (document.body.innerText || "").slice(0, 600)))
        .replace(/\s+/g, " ").slice(0, 240);
    } catch {}
    if (r.action) {
      try {
        const calls = decodeAction(r.action);
        const results = await ex.apply(calls);
        row.toolCalls = calls;
        row.toolResults = results.map((x) => ({ tool: x.call.tool, ok: x.ok }));
      } catch (e) { row.execError = String(e).slice(0, 200); }
    }
    history.push(String(r.raw || ""));
    while (history.length > frames.length) history.shift();
    rows.push(row); say(row);
    console.log("step " + i + " parse=" + (r.action ? "OK" : "FAIL") +
                " tools=" + (row.toolCalls || []).length + " t=" + r.inferSec + "s");
  }
}

await page.screenshot({ path: path.join(SHOT_DIR, "final.png") }).catch(() => {});
const finalText = await page.evaluate(() => (document.body.innerText || "").slice(0, 1200)).catch(() => "");
const summary = {
  runId: RUN_ID, url: CFG.url, instruction: CFG.instruction, stopped,
  ready: { ...ready, readySec }, steps: rows.length,
  parseOk: rows.filter((r) => r.action).length,
  parseFail: rows.filter((r) => r.parseError).length,
  toolCalls: rows.reduce((n, r) => n + (r.toolCalls || []).length, 0),
  toolFailures: rows.reduce((n, r) => n + (r.toolResults || []).filter((t) => !t.ok).length, 0),
  avgInferSec: rows.length ? +(rows.reduce((a, b) => a + (b.serverSec || 0), 0) / rows.length).toFixed(2) : 0,
  finalText: finalText.replace(/\s+/g, " ").slice(0, 400),
};
fs.writeFileSync(path.join(SHOT_DIR, "summary.json"), JSON.stringify(summary, null, 2));
say({ event: "summary", ...summary });
console.log("SUMMARY", JSON.stringify(summary, null, 2));
