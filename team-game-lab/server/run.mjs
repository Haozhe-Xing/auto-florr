// 三层团队驱动：观测 → [决策员] → [操控员] → 执行 →（teamv 时校验动作是否落地）→ 记账
// 由 ego-browser 执行：ego-browser nodejs < run.mjs
// 配置从 ~/.dsh/team-game/run.json 读（ego-browser 不继承 shell env）
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const ROOT = "__HOME__/.dsh/team-game";
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, "run.json"), "utf8"));
const GW = await import("file://" + path.join(ROOT, "lib/gw.mjs"));
const OBS = await import("file://" + path.join(ROOT, "lib/obs.mjs"));
const G = await import("file://" + path.join(ROOT, "games", CFG.game + ".mjs"));

const MODE = CFG.mode ?? "team";
const VERIFY = MODE === "teamv" && !!G.verify;   // 闭环：只有回合制且适配器声明可校验时才开
const STEPS = Number(CFG.steps ?? 20);
const MAX_MS = Number(CFG.maxMs ?? 600000);
const strategy = (() => {
  if (MODE === "solo" || MODE === "random" || CFG.nostrat) return "";
  try { return fs.readFileSync(path.join(ROOT, "strategy", CFG.game + ".md"), "utf8").slice(0, 2400); } catch { return ""; }
})();

const t0 = Date.now();
const stamp = new Date().toISOString().replace(/[-:.]/g, "").slice(0, 14); // 精确到秒，避免同分钟覆盖
const VARIANT = CFG.variant ? "-" + CFG.variant : "";
const runId = `${CFG.game}-${MODE}${VARIANT}-${stamp}`;
fs.mkdirSync(path.join(ROOT, "runs"), { recursive: true });
const logPath = path.join(ROOT, "runs", runId + ".jsonl");
const recs = [];
const say = (o) => { fs.appendFileSync(logPath, JSON.stringify(o) + "\n"); recs.push(o); };

const md5 = (s) => crypto.createHash("md5").update(s || "").digest("hex");

const task = await taskSpace("team-game");
const page = task.page("p1");
const prep = (await G.prepare(page)) || {};

const HIST = [];
function histText(n = 4) {
  return HIST.slice(-n).map((h) => `第${h.i}步 ${h.action}${h.bad ? "（无效）" : ""}`).join("；") || "（还没有动作）";
}

async function decider(obs, warn) {
  const sys = [
    `你是「决策员」，正在玩 ${G.id}。`,
    strategy ? `\n【攻略手册】\n${strategy}\n` : "\n（没有攻略手册，靠你自己的常识判断）\n",
    `\n${G.intentHelp}`,
    "\n【输出约定·优先于手册】坐标一律 0-1000 归一化：(0,0)=画面左上，(1000,1000)=右下。",
    "不要执行手册里的 dpr / 截图像素 / 视口偏移换算，直接把目标在画面中的相对位置乘以 1000。",
    "\n只输出一个 JSON 对象，不要解释、不要 markdown 代码块。",
  ].join("");
  const user = [
    GW.textPart(`${obs.text}\n最近动作：${histText()}${warn ? "\n⚠️ " + warn : ""}`),
    obs.img ? GW.imgPart(obs.img) : null,
  ].filter(Boolean);
  const r = await GW.chat({ messages: [{ role: "system", content: sys }, { role: "user", content: user }], max_tokens: 220 });
  return { obj: GW.parseJSON(r.text), raw: r.text.trim().slice(0, 200), ms: r.ms };
}

async function operator(obs, intent, hint) {
  const sys = `你是「操控员」。决策员给出的意图如下，你要把它落成具体输入。\n${G.actionHelp}\n坐标一律 0-1000 归一化，不要做 dpr / 像素换算。\n只输出一个 JSON 对象，不要解释。`;
  const user = [
    GW.textPart("意图：" + JSON.stringify(intent) + (hint ? "\n⚠️ " + hint : "")),
    obs.img && CFG.game === "aim" ? GW.imgPart(obs.img) : null,
  ].filter(Boolean);
  const r = await GW.chat({ messages: [{ role: "system", content: sys }, { role: "user", content: user }], max_tokens: 80 });
  return { obj: GW.parseJSON(r.text), raw: r.text.trim().slice(0, 120), ms: r.ms };
}

async function solo(obs) {
  const sys = [
    `你是玩家，正在玩 ${G.id}。`,
    `\n${CFG.game === "aim" ? G.intentHelp : G.actionHelp.replace("输入是一个方向", "你直接给出动作")}`,
    "\n只输出一个 JSON 对象，不要解释、不要 markdown 代码块。",
  ].join("");
  const user = [GW.textPart(obs.text + "\n最近动作：" + histText()), obs.img ? GW.imgPart(obs.img) : null].filter(Boolean);
  const r = await GW.chat({ messages: [{ role: "system", content: sys }, { role: "user", content: user }], max_tokens: 120 });
  return { obj: GW.parseJSON(r.text), raw: r.text.trim().slice(0, 160), ms: r.ms };
}

const KEYS = { up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight" };
const DIRS = ["up", "down", "left", "right"];
const dirOfKey = (k) => DIRS.find((d) => KEYS[d] === k) || null;
const pickRand = (a) => a[Math.floor(Math.random() * a.length)];

/** 执行后回看：棋盘有没有变。null 表示无法判定（无图）。 */
async function stillSame(beforeImg) {
  await page.waitForTimeout(140);
  const after = await OBS.grabCanvas(page, 448).catch(() => "");
  if (!beforeImg || !after) return null;
  return md5(after) === md5(beforeImg);
}

let stopped = "steps";
let lastWarn = "";

for (let i = 0; i < STEPS; i++) {
  if (Date.now() - t0 > MAX_MS) { stopped = "maxMs"; break; }

  const obsStart = Date.now();
  const obs = await G.observe(page);
  const obsMs = Date.now() - obsStart;

  let intent = null, action = null, dMs = 0, oMs = 0, note = "", err = null;
  let acted = false, invalid = null, applied = { applied: true }, retries = 0, actMs = 0;

  try {
    if (MODE === "random") {
      action = CFG.game === "aim"
        ? { x: Math.random() * 1000, y: Math.random() * 1000 }
        : { move: pickRand(DIRS) };
    } else if (MODE === "solo") {
      const s = await solo(obs);
      dMs = s.ms;
      if (CFG.game === "aim") action = s.obj && { x: s.obj.x, y: s.obj.y };
      else action = s.obj && { move: s.obj.move, key: s.obj.key };
      if (!s.obj) note = "solo 解析失败:" + s.raw.slice(0, 80);
    } else {
      const d = await decider(obs, lastWarn);
      dMs = d.ms;
      intent = d.obj;
      lastWarn = "";
      if (!intent) {
        note = "决策解析失败:" + d.raw.slice(0, 80);
      } else {
        let hint = "";
        for (let attempt = 0; attempt < (VERIFY ? 3 : 1); attempt++) {
          const o = await operator(obs, intent, hint);
          oMs += o.ms;
          const a = CFG.game === "aim"
            ? (o.obj && { x: o.obj.x ?? intent.x, y: o.obj.y ?? intent.y })
            : (o.obj?.key ? { key: o.obj.key, move: dirOfKey(o.obj.key) || intent.move }
              : (intent.move ? { move: intent.move, key: KEYS[intent.move] } : null));
          if (!a) { note = "操控解析失败:" + o.raw.slice(0, 60); action = null; break; }
          action = a;
          if (!VERIFY) break;
          retries = attempt;
          const s0 = Date.now();
          applied = await G.act(page, action, { viewport: prep.viewport });
          actMs += Date.now() - s0;
          acted = true;
          invalid = await stillSame(obs.img);
          if (invalid !== true) break;
          hint = `你上一次把意图落成「${action.move ?? "?"}」，但棋盘没有任何变化，说明该方向被堵住了。请换一个方向。`;
          lastWarn = `上一步方向 ${action.move ?? ""} 无效（棋盘没变化），这次别再选它。`;
        }
      }
    }
  } catch (e) {
    err = String(e).slice(0, 200);
  }

  // 兜底：确保每步都有合法动作，否则这一步等于空转
  let fallback = false;
  const ok = action && (CFG.game === "aim" ? Number.isFinite(Number(action.x)) : !!(KEYS[action.move] || action.key));
  if (!ok) {
    fallback = true;
    action = CFG.game === "aim" ? { x: 500, y: 500 } : { move: pickRand(DIRS) };
  }
  if (CFG.game !== "aim" && !action.key) action.key = KEYS[action.move];

  if (!acted) {
    const s0 = Date.now();
    applied = await G.act(page, action, { viewport: prep.viewport });
    actMs += Date.now() - s0;
    if (VERIFY && !fallback) invalid = await stillSame(obs.img);
  }

  const sc = await G.score(page).catch(() => ({ primary: null }));
  say({
    i, t: new Date().toISOString(), mode: MODE, game: CFG.game,
    obsMs, dMs, oMs, actMs, totalMs: obsMs + dMs + oMs + actMs,
    intent: intent ? { move: intent.move, x: intent.x, y: intent.y, why: intent.why } : null,
    action, applied: applied.applied, note: applied.note, fallback, err,
    invalid, retries, score: sc.primary, over: !!sc.over,
  });
  HIST.push({ i, action: CFG.game === "aim" ? `点(${action.x},${action.y})` : action.move, bad: invalid === true });

  if (sc.over || G.done(obs.meta)) { stopped = "over"; break; }
}

const final = await G.score(page).catch(() => ({ primary: null }));
const avg = (a) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : 0);
const dList = recs.filter((r) => r.dMs > 0).map((r) => r.dMs);
const oList = recs.filter((r) => r.oMs > 0).map((r) => r.oMs);

const summary = {
  runId, game: CFG.game, mode: MODE, variant: CFG.variant ?? null, steps: recs.length, stopped,
  wallSec: Math.round((Date.now() - t0) / 1000),
  finalScore: final.primary, unit: final.unit ?? "",
  deciderAvgMs: avg(dList), operatorAvgMs: avg(oList),
  avgStepMs: avg(recs.map((r) => r.totalMs)),
  fallbackRate: recs.length ? +(recs.filter((r) => r.fallback).length / recs.length).toFixed(3) : 0,
  invalidRate: recs.length ? +(recs.filter((r) => r.invalid === true).length / recs.length).toFixed(3) : 0,
  retries: recs.reduce((a, r) => a + (r.retries || 0), 0),
  errorCount: recs.filter((r) => r.err).length,
};
fs.writeFileSync(path.join(ROOT, "runs", runId + ".summary.json"), JSON.stringify(summary, null, 1));
console.log(JSON.stringify(summary, null, 1));
