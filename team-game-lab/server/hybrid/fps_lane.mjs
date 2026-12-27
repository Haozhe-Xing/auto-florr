// FPS lane（ego-browser 内运行）：入口 → 就绪门禁 → Lumine2 瞄准 → 宿主补齐射击/移动 → 下一帧
// 由 hybrid.py run 通过 stdin 喂给 ego-browser。零 LLM API token。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const ROOT = "__HOME__/.dsh/team-game/hybrid";
const L2 = "__HOME__/.dsh/team-game/lumine2";
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, ".fps-config.json"), "utf8"));
const { decodeAction, createExecutor } = await import("file://" + path.join(L2, "tools.mjs"));
const { makeStableGate } = await import("file://" + path.join(L2, "gate.mjs"));
const { planBlock, accumulatedDelta, flattenSlices } = await import("file://" + path.join(ROOT, "fps_logic.mjs"));
const { AIM: AIM_DEFAULT, selectAim } = await import("file://" + path.join(ROOT, "aim_logic.mjs"));

const RUN_ID = CFG.runId || "fps-" + new Date().toISOString().replace(/[-:.]/g, "").slice(0, 14);
const SHOT_DIR = path.join(ROOT, "runs", RUN_ID);
fs.mkdirSync(SHOT_DIR, { recursive: true });
const LOG = path.join(SHOT_DIR, "steps.jsonl");
const say = (o) => fs.appendFileSync(LOG, JSON.stringify(o) + "\n");
const md5 = (s) => crypto.createHash("md5").update(String(s || "")).digest("hex").slice(0, 12);

const task = await taskSpace("hybrid-fps");
const page = task.page("p1");
try { await page.dismissDialog(); } catch {}
const vp = await page.evaluate(() => ({ w: window.innerWidth, h: window.innerHeight }));
const ex = createExecutor(page, vp, { startX: Math.round(vp.w / 2), startY: Math.round(vp.h / 2) });
const CHUNK = Number(CFG.chunkMs || 33);
// createExecutor 只维护虚拟光标；真实鼠标若从未 move 过，down/up 会落在 (0,0)，
// canvas 收不到点击（本地测试页 SHOTS=0 就是这么来的）。先把真鼠标落到视口中心。
await page.mouse.move(Math.round(vp.w / 2), Math.round(vp.h / 2), { label: "hybrid:center" });

async function ask(payload) {
  const r = await fetch("http://127.0.0.1:" + (CFG.port || 8909) + "/act", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return r.json();
}

// ── 确定性瞄准（aim.mode=detect）：页面内读 canvas 像素，零 token、不碰 /act ──
// 采样暖色高亮像素点 → 纯函数聚类选最近敌人 → 小步位移。颜色阈值与 aim_logic 同源。
const _aimRaw = String(CFG.aim?.mode || CFG.aimMode || "model").toLowerCase();
const AIM_MODE = (_aimRaw === "deterministic" || _aimRaw === "detect") ? "detect" : _aimRaw;
const AIM_CFG = { ...AIM_DEFAULT, ...(CFG.aim || {}) };
async function detectAim() {
  // 采样在页面内完成，只把稀疏点坐标传回（避免整帧像素过桥）。准星邻域在此跳过。
  const pts = await page.evaluate((t) => {
    const cv = document.querySelector("canvas");
    if (!cv || !cv.width || !cv.height) return [];
    let data;
    try { data = cv.getContext("2d").getImageData(0, 0, cv.width, cv.height).data; }
    catch (e) { return []; }
    const W = cv.width, H = cv.height, out = [];
    const step = Math.max(2, Number(t.sampleStep) || 4);
    const yTop = Math.max(0, Number(t.topBand) || 0);
    const yBot = Math.min(H, Math.floor(H * (Number(t.bottomFrac) || 0.9)));
    const ex = Number(t.excludeRadius) || 52;
    for (let y = yTop; y < yBot; y += step) {
      for (let x = step; x < W - step; x += step) {
        const i = (y * W + x) * 4;
        const r = data[i], g = data[i + 1], b = data[i + 2];
        const bright = (r + g + b) / 3;
        if (r >= t.minR && g >= t.minG && b >= t.minB && bright >= t.minBright &&
            (r - g) >= -t.maxRGap && (g - b) >= -t.maxGBGap) {
          // 准星白点邻域跳过（用采样点近似准星：真实准星坐标由 ex 侧排除，这里先全收）
          out.push({ x, y });
        }
      }
    }
    return out;
  }, AIM_CFG).catch(() => []);

  const sel = selectAim(pts, ex.state.cursor, AIM_CFG);
  return { nPts: pts.length, nClusters: sel.clusters.length,
           target: sel.target, delta: sel.delta };
}

// ── 0. 导航 + 入口（沿用确定性真指针点击；模型从不出 LB，不能指望它点开始） ──
await page.goto(CFG.url, { waitUntil: "domcontentloaded", timeout: 60000 });
await page.waitForTimeout(Number(CFG.warmupMs || 2000));
say({ event: "start", url: CFG.url, viewport: vp, runId: RUN_ID,
      instruction: CFG.instruction, config: { blockRepeatMs: CFG.blockRepeatMs,
      aimScale: CFG.aimScale, autoFire: CFG.autoFire, autoMove: CFG.autoMove } });

for (const pc of (CFG.entry?.preclickSteps || CFG.preclickSteps || [])) {
  if (Array.isArray(pc.xy)) {
    await page.mouse.click(Math.round(vp.w * pc.xy[0]), Math.round(vp.h * pc.xy[1]),
                           { label: "entry:" + String(pc.text || "") });
  }
  await page.waitForTimeout(Number(pc.waitMs || 3000));
  say({ event: "entry-click", text: pc.text || "", xy: pc.xy || null });
}

// ── 1. 就绪门禁：加载屏/菜单绝不喂模型（8.9 的归因问题） ─────────────────────
const RG = CFG.entry?.ready || CFG.ready || {};
let ready = { ready: false, reason: "not-run" };
if (RG.enabled === false) {
  ready = { ready: true, reason: "disabled" };
} else {
  const gate = makeStableGate(RG);
  const deadline = Date.now() + Number(RG.timeoutMs || 120000);
  let prevHash = null, polls = 0, lastText = "";
  const reasons = {}, tReady = Date.now();
  while (Date.now() < deadline) {
    lastText = await page.evaluate(() => (document.body.innerText || "").slice(0, 800)).catch(() => "");
    const canvas = await page.evaluate(() =>
      Array.from(document.querySelectorAll("canvas")).filter((c) => c.width > 20 && c.height > 20).length).catch(() => 0);
    const raw = await page.screenshot({ raw: true }).catch(() => null);
    const hash = raw ? md5(raw) : null;
    const g = gate({ text: lastText, canvas, hash, prevHash });
    for (const r of String(g.reason).split("|")) reasons[r] = (reasons[r] || 0) + 1;
    prevHash = hash; polls++;
    if (g.ready) { ready = { ready: true, reason: g.reason, polls }; break; }
    await page.waitForTimeout(Number(RG.pollMs || 1200));
  }
  if (!ready.ready) ready = { ready: false, reason: "timeout", polls, reasons, lastText: lastText.slice(0, 160) };
  say({ event: "ready", ...ready, readySec: (Date.now() - tReady) / 1000 });
}

// ── 2. 对局内主循环 ─────────────────────────────────────────────────────────
const history = [], frames = [], rows = [];
let stopped = ready.ready ? "steps" : "not-ready";
let firing = false;

async function fireDown() {
  if (firing) return;
  // ego-browser 的 mouse.down/up 只接受 {button?,clickCount?}；label 是 move/click 才有的。
  await page.mouse.down();
  firing = true;
}
async function fireUp() {
  if (!firing) return;
  await page.mouse.up();
  firing = false;
}

if (ready.ready) {
  for (let i = 0; i < Number(CFG.steps || 8); i++) {
    const shot = path.join(SHOT_DIR, "frame-" + String(i).padStart(2, "0") + ".png");
    try { await page.screenshot({ path: shot }); } catch {}
    if (!fs.existsSync(shot)) {
      const raw = await page.screenshot({ raw: true }).catch(() => null);
      if (raw) fs.writeFileSync(shot, Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), "base64"));
    }
    if (!fs.existsSync(shot)) { say({ step: i, error: "screenshot failed" }); stopped = "screenshot"; break; }
    frames.push(shot);
    while (frames.length > Number(CFG.historyFrames || 4)) { frames.shift(); if (history.length) history.shift(); }

    const t0 = Date.now();
    let r, det = null;
    if (AIM_MODE === "detect") {
      // 确定性模式：不调用 /act。位移来自 canvas 像素检测，射击/移动仍是宿主补齐。
      det = await detectAim();
      r = { ok: true, inferSec: 0, frames: frames.length, raw: "<detect>",
            action: { mouse: { dx: det.delta.dx, dy: det.delta.dy, wheel: 0 }, keys_33ms: [] } };
      say({ event: "detect", step: i, nPts: det.nPts, nClusters: det.nClusters,
            target: det.target, delta: det.delta });
    } else {
      try {
        r = await ask({ frames: frames.slice(), instruction: CFG.instruction,
                        history: history.slice(), maxTokens: Number(CFG.maxTokens || 96),
                        mode: CFG.mode || "Adaptive Thinking" });
      } catch (e) { say({ step: i, error: "server:" + String(e).slice(0, 200) }); stopped = "server"; break; }
      if (!r || !r.ok) { say({ step: i, error: (r && r.error) || "server error" }); stopped = "infer"; break; }
    }

    const row = { step: i, aimMode: AIM_MODE, inferSec: r.inferSec, wallSec: (Date.now() - t0) / 1000,
                  frames: r.frames, raw: String(r.raw || "").slice(0, 500),
                  parseError: r.parseError || null, thought: r.action?.thought || null,
                  mouse: r.action?.mouse || null, det };
    history.push(String(r.raw || ""));

    if (!r.action) { row.error = "parse-failed"; rows.push(row); say(row); continue; }

    // 模型原生键（若有）白名单校验；非法直接记错，不让块执行半途炸掉。
    let calls = [], decodeErr = null;
    try { calls = decodeAction(r.action); } catch (e) { decodeErr = String(e).slice(0, 200); }
    row.decodeErr = decodeErr;
    row.modelCalls = calls.map((c) => c.tool);
    row.modelKeys = flattenSlices(r.action).map((x) => x.key);

    // 动作块重复：把 200ms 的模型输出铺到 blockRepeatMs，射击/移动由宿主补齐。
    const rounds = Math.max(1, Math.round(Number(CFG.blockRepeatMs || 3000) / CHUNK));
    const tBlock = Date.now();
    const host = { fire: 0, move: 0, aimCalls: 0, ownKeyCalls: 0, errors: 0 };
    await fireDown();          // FPS 默认持续按住左键；模型从不出 LB。
    for (let round = 0; round < rounds; round++) {
      let p;
      if (AIM_MODE === "detect") {
        // 每轮重新检测：基于真实光标位置小步逼近（敌人在动，闭环追踪），不乘 aimScale、不重复固定位移。
        const d = await detectAim();
        if (round === 0) row.detFirst = d;
        const base = planBlock(r.action, CFG, round, rounds);  // 只复用 fire/move 节拍
        p = { delta: d.delta, wheel: 0, ownKeys: [],
              fire: base.fire, move: base.move, moveMs: base.moveMs };
      } else {
        p = planBlock(r.action, CFG, round, rounds);
      }
      if (p.delta.dx || p.delta.dy) {
        const ok = await ex.call({ tool: "mouse_delta", dx: p.delta.dx, dy: p.delta.dy, slice: round });
        ok ? host.aimCalls++ : host.errors++;
      }
      if (p.wheel) await ex.call({ tool: "mouse_wheel", clicks: p.wheel, slice: round });
      for (const k of p.ownKeys) {
        const ok = await ex.call({ tool: /^(LB|RB|MB)$/.test(k) ? "mouse_button" : "key_tap",
                                   ...(/^(LB|RB|MB)$/.test(k) ? { button: k } : { key: k }), slice: round });
        ok ? host.ownKeyCalls++ : host.errors++;
      }
      if (p.move) {
        const key = p.move;
        try {
          await page.keyboard.down(key);
          await page.waitForTimeout(p.moveMs);
          await page.keyboard.up(key);
          host.move++;
        } catch { host.errors++; }
      }
      if (p.fire) { host.fire++; }   // 左键已按住；这里只记开火节拍，不重复 down/up。
      await page.waitForTimeout(CHUNK);
    }
    await fireUp();
    row.block = { rounds, elapsedMs: Date.now() - tBlock, host,
                  accumulated: accumulatedDelta(r.action, CFG, rounds) };
    row.pageText = (await page.evaluate(() => (document.body.innerText || "").slice(0, 600)))
      .replace(/\s+/g, " ").slice(0, 240);
    rows.push(row); say(row);
    console.log(`step ${i} infer=${row.inferSec}s aim=${row.mouse?.dx || 0},${row.mouse?.dy || 0} ` +
                `block=${row.block.elapsedMs}ms fire=${host.fire} move=${host.move} keys=${row.modelKeys.length}`);
  }
}
await fireUp().catch(() => {});
await page.screenshot({ path: path.join(SHOT_DIR, "final.png") }).catch(() => {});
const finalText = await page.evaluate(() => (document.body.innerText || "").slice(0, 800)).catch(() => "");
// 本地可控 FPS 页把 score/shots/hits/hp 暴露为顶层变量；读不到就留空，不影响真实站点。
const gameState = await page.evaluate(() => {
  try { return { score: typeof score !== "undefined" ? score : null,
                 shots: typeof shots !== "undefined" ? shots : null,
                 hits:  typeof hits  !== "undefined" ? hits  : null,
                 hp:    typeof hp    !== "undefined" ? hp    : null }; }
  catch { return {}; }
}).catch(() => ({}));
const summary = { runId: RUN_ID, url: CFG.url, aimMode: AIM_MODE, stopped, steps: rows.length,
  parseOk: rows.filter((x) => !x.parseError && !x.error).length,
  stepsWithMouse: rows.filter((x) => Number(x.mouse?.dx) || Number(x.mouse?.dy)).length,
  modelKeySteps: rows.filter((x) => x.modelKeys?.length).length,
  totalAimCalls: rows.reduce((a, x) => a + (x.block?.host.aimCalls || 0), 0),
  totalFire: rows.reduce((a, x) => a + (x.block?.host.fire || 0), 0),
  totalMove: rows.reduce((a, x) => a + (x.block?.host.move || 0), 0),
  gameState, finalText };
say({ event: "summary", ...summary });
console.log("SUMMARY " + JSON.stringify(summary));
