// Lumine2 直接驱动真实网页游戏：截图 -> 本地 MLX 推理 -> 键鼠动作 -> 下一帧
// 用法：ego-browser nodejs < drive.mjs
// 配置：drive.json；零 LLM API token（本地 9B 权重）。
import fs from "node:fs";
import path from "node:path";

const ROOT = "__HOME__/.dsh/team-game/lumine2";
// ego-browser 的 nodejs 从 stdin eval 脚本，import.meta.url 是 [eval]，相对 import 会炸；
// 必须走绝对路径动态 import（v2/run.mjs 同款）。
const { decodeAction, createExecutor } = await import("file://" + path.join(ROOT, "tools.mjs"));
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, "drive.json"), "utf8"));
const RUN_ID = CFG.runId || "run-" + Date.now();
const SHOT_DIR = path.join(ROOT, "runs", RUN_ID);
fs.mkdirSync(SHOT_DIR, { recursive: true });
const LOG = path.join(SHOT_DIR, "steps.jsonl");
const say = (o) => fs.appendFileSync(LOG, JSON.stringify(o) + "\n");

const task = await taskSpace("lumine2-drive");
const page = task.page("p1");
try { await page.dismissDialog(); } catch {}

const vp = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
const ex = createExecutor(page, vp);

async function ask(payload) {
  const r = await fetch("http://127.0.0.1:" + (CFG.port || 8899) + "/act", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return await r.json();
}

let assistStep = 0;
async function execute(a, thought) {
  const calls = decodeAction(a);
  const results = await ex.apply(calls);
  // 宿主补齐：模型说"要点击"却没给 LB 时，按配置的绝对落点补一次 click_at（模型+代码投票）。
  let assist = null;
  const ha = CFG.hostAssist;
  if (ha && ha.enabled && !calls.some((c) => c.tool === "mouse_button") &&
      /点击|按钮|开始|游玩|进入|play|click|login/i.test(String(thought || ""))) {
    const pts = ha.points || [];
    if (pts.length) {
      const pt = pts[assistStep++ % pts.length];
      if (Array.isArray(pt) && pt.length === 2) {
        await ex.call({ tool: "click_at", x: vp.w * pt[0], y: vp.h * pt[1],
                        label: "host-assist" });
        assist = pt;
      }
    }
  }
  return { calls, results, assist };
}

const history = [], frames = [], rows = [];
await page.goto(CFG.url, { waitUntil: "domcontentloaded", timeout: 60000 });
await page.waitForTimeout(Number(CFG.warmupMs || 2000));
say({ event: "start", url: CFG.url, instruction: CFG.instruction, viewport: vp, runId: RUN_ID });

// 网页菜单入口不是 Lumine2 的强项（它输出相对位移，网页按钮需要绝对落点）。
// 这里用 DOM 文本先点进入口，再把连续帧交给 Lumine2 做游戏内操控。
const preclicks = CFG.preclickSteps || (CFG.preclick ? [CFG.preclick] : []);
for (const pc of preclicks) {
  const t = String(pc.text || "");
  let clicked = false;
  // 只用真实指针点击：canvas 游戏对 el.click() 无反应，必须走 /mouse/click 事件通道。
  if (Array.isArray(pc.xy)) {
    await page.mouse.click(Math.round(vp.w * pc.xy[0]),
                           Math.round(vp.h * pc.xy[1]),
                           { label: "preclick:" + t });
    clicked = true;
  }
  await page.waitForTimeout(Number(pc.waitMs || 5000));
  say({ event: "preclick", text: t, clicked, waitMs: pc.waitMs || 5000 });
}

let stopped = "steps";
for (let i = 0; i < Number(CFG.steps || 8); i++) {
  const shot = path.join(SHOT_DIR, "frame-" + String(i).padStart(2, "0") + ".png");
  try {
    await page.screenshot({ path: shot });
  } catch (e) {
    say({ event: "shotPathErr", step: i, err: String(e).slice(0, 300) });
  }
  if (!fs.existsSync(shot)) {
    try {
      const raw = await page.screenshot({ raw: true });
      fs.writeFileSync(shot, Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), "base64"));
    } catch (e) {
      say({ event: "shotB64Err", step: i, err: String(e).slice(0, 300) });
    }
  }
  if (!fs.existsSync(shot)) { say({ step: i, error: "screenshot failed" }); stopped = "screenshot"; break; }
  frames.push(shot);
  // 滑动窗口：帧与历史动作必须一一错位对应（frames[k] 对应 history[k-1]）。
  // 之前只裁 history 不裁 frames，导致服务端用伪造的空动作补历史，模型自回归地一直空。
  while (frames.length > Number(CFG.historyFrames || 4)) {
    frames.shift();
    if (history.length) history.shift();
  }
  const t0 = Date.now();
  let r;
  try {
    r = await ask({ frames: frames.slice(), instruction: CFG.instruction,
                    history: history.slice(), maxTokens: Number(CFG.maxTokens || 96),
                    mode: CFG.mode || "Adaptive Thinking" });
  } catch (e) {
    say({ step: i, error: "server: " + String(e).slice(0, 200) });
    stopped = "server"; break;
  }
  if (!r || !r.ok) {
    say({ step: i, error: (r && r.error) || "unknown server error", serverMs: Date.now() - t0 });
    stopped = "infer"; break;
  }
  const row = {
    step: i, serverSec: r.inferSec, wallSec: (Date.now() - t0) / 1000,
    frames: r.frames, raw: String(r.raw || "").slice(0, 400),
    parseError: r.parseError || null, action: r.action || null,
  };
  try {
    const text = await page.evaluate(() => (document.body.innerText || "").slice(0, 900));
    row.pageText = text.replace(/\s+/g, " ").slice(0, 300);
  } catch {}
  if (r.action) {
    try {
      const er = await execute(r.action, r.action.thought);
      row.toolCalls = er.calls;
      row.toolResults = er.results.map((x) => ({ tool: x.call.tool, ok: x.ok }));
      row.hostAssist = er.assist;
    } catch (e) {
      row.execError = String(e).slice(0, 200);
    }
  }
  history.push(String(r.raw || ""));
  while (history.length > frames.length) history.shift();
  rows.push(row); say(row);
  console.log("step " + i + " parse=" + (r.action ? "OK" : "FAIL") +
              " keys=" + JSON.stringify((r.action && r.action.keys_33ms) || []) +
              " mouse=" + JSON.stringify((r.action && r.action.mouse) || {}) +
              " t=" + r.inferSec + "s");
}

await page.screenshot({ path: path.join(SHOT_DIR, "final.png") }).catch(() => {});
const finalText = await page.evaluate(() => (document.body.innerText || "").slice(0, 1200)).catch(() => "");
const summary = {
  runId: RUN_ID, url: CFG.url, instruction: CFG.instruction, stopped,
  steps: rows.length,
  parseOk: rows.filter(r => r.action).length,
  parseFail: rows.filter(r => r.parseError).length,
  withClick: rows.filter(r => r.action && (r.action.keys_33ms || []).some(s => (s || []).some(k => /^(LB|RB|MB)$/.test(k)))).length,
  withKey: rows.filter(r => r.action && (r.action.keys_33ms || []).some(s => (s || []).some(k => !/^(LB|RB|MB)$/.test(k)))).length,
  toolCalls: rows.reduce((n, r) => n + (r.toolCalls || []).length, 0),
  toolFailures: rows.reduce((n, r) => n + (r.toolResults || []).filter(t => !t.ok).length, 0),
  hostAssists: rows.filter(r => r.hostAssist).length,
  avgInferSec: rows.length ? +(rows.reduce((a, b) => a + (b.serverSec || 0), 0) / rows.length).toFixed(2) : 0,
  finalText: finalText.replace(/\s+/g, " ").slice(0, 500),
};
fs.writeFileSync(path.join(SHOT_DIR, "summary.json"), JSON.stringify(summary, null, 2));
say({ event: "summary", ...summary });
console.log("SUMMARY", JSON.stringify(summary, null, 2));
