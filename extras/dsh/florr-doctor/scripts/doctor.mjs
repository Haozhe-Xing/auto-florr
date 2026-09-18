#!/usr/bin/env node
// florr-doctor / doctor.mjs —— 值班医生的主循环：发现 → 会诊 → 下药 → 验证 → 记住。
//
// 整个设计的灵魂在**验证和回滚**这两步上：
//   一个会自己改配置的机器人，最危险的时刻不是它改错，而是**它不知道自己改错了**，
//   于是把错误配置当成新常态，下一轮继续在错误上加码。
// 所以每一味药都必须走完"下药 → 观察 N 轮 → 症状消失吗 → 没消失就撤回并记为没用"这一圈。
//
// 另一个关键是**记住失败的药**：history 会连同结果一起喂回模型，
// 明确写"这些试过了没成，别再来" —— 否则模型每一轮都会重新自信地开同一味药。

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { analyze, parseLog } from "./symptoms.mjs";
import { consult, fallbackPrescription } from "./consult.mjs";
import { review, action, FORBIDDEN_KEYS } from "./catalog.mjs";

// 防火墙的**最后一道**：apply 是最底层，任何调用方都可能直接调它。
// 会诊层 review() 已经拦过一道，但"能一路传到 apply"的入口不止会诊一个
// （将来可能有人加定时自愈、或手动触发）。所以 apply 自己也必须拒绝危险键，
// 不能假设"上游肯定审过了"。纵深防御：宁可多拦一次，不能漏一次。
function firewallReject(prescription) {
  if (prescription.action !== "set_knob") return null;
  const key = String(prescription.params?.key || "");
  const hit = FORBIDDEN_KEYS.find((f) => f.key === key || key.startsWith(f.key + "."));
  return hit ? `禁止修改 ${hit.key}：${hit.why}` : null;
}
import { distHistogram, calibrateTol } from "./measure.mjs";

export const HOME = process.env.HOME || "/Users/claw";
export const RUNS_DIR = `${HOME}/.workbuddy/ego-game-runs`;
// 覆盖层路径必须尊重环境变量 —— 否则测试没法把状态隔离到临时目录，
// 而且会和 registry.mjs 的约定（它也读这个变量）不一致。
export const OVERRIDES_PATH =
  process.env.DSH_REGISTRY_OVERRIDES || `${HOME}/.workbuddy/skills/ego-game-registry/overrides.json`;
export const UI_CACHE_PATH = `${RUNS_DIR}/ui-cache.json`;
export const SKILL_DIR = path.dirname(path.dirname(new URL(import.meta.url).pathname));
// 运行时产物（状态/报告/日志）放到 skill 源码树之外，避免污染源仓库镜像。
export const RUN_DIR = `${HOME}/.dsh/run/florr-doctor`;
export const STATE_PATH = `${RUN_DIR}/state.json`;
export const REPORT_PATH = `${RUN_DIR}/NEEDS-HUMAN.md`;
export const LOG_PATH = `${RUN_DIR}/doctor.log.jsonl`;

const MAX_ATTEMPTS_PER_SYMPTOM = 3;   // 同一个症状最多试 3 味药，再不行就交给人
const VERIFY_ROUNDS = 2;              // 下药后观察几轮再判成败

// ---------------------------------------------------------------- 状态

async function readJson(p, fallback) {
  try { return JSON.parse(await fsp.readFile(p, "utf8")); } catch { return fallback; }
}
async function writeJson(p, v) {
  await fsp.mkdir(path.dirname(p), { recursive: true });
  await fsp.writeFile(p, JSON.stringify(v, null, 2) + "\n");
}

export async function loadState() {
  const s = await readJson(STATE_PATH, null);
  return s || { overrides: {}, history: [], pending: null, escalations: [], runs: 0 };
}
export async function saveState(s) { await writeJson(STATE_PATH, s); }

async function log(obj) {
  try {
    await fsp.mkdir(RUN_DIR, { recursive: true });
    await fsp.appendFile(LOG_PATH, JSON.stringify({ ts: Date.now(), ...obj }) + "\n");
  } catch { /* 日志写不动别影响主流程 */ }
}

// ---------------------------------------------------------------- 找日志

export function latestLog(dir = RUNS_DIR) {
  if (!fs.existsSync(dir)) return null;
  const files = fs.readdirSync(dir)
    .filter((f) => /^daemon-\d+\.log$/.test(f))
    .map((f) => ({ f, p: path.join(dir, f), m: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m);
  return files.length ? files[0].p : null;
}

/** 抓几张代表帧给模型看（最近的对局帧 + 最近的背包帧）。 */
export function pickEvidenceFrames(dir, n = 2) {
  const d = path.join(dir, "florr.io");
  if (!fs.existsSync(d)) return [];
  const pngs = fs.readdirSync(d).filter((f) => f.endsWith(".png"));
  const tag = (f) => f.replace(/\.png$/, "").split("-").pop().replace(/\d+$/, "");
  const byTag = (t) => pngs.filter((f) => tag(f) === t).sort().slice(-3).map((f) => path.join(d, f));
  const out = [...byTag("backpack").slice(0, 1), ...byTag("d").slice(0, n - 1)];
  return out.slice(0, n);
}

// ---------------------------------------------------------------- 执行动作

/** 把覆盖层写盘。overrides 是整个 {games:{...}} 形状的 delta。 */
async function applyOverrides(patch) {
  const cur = await readJson(OVERRIDES_PATH, {});
  const merged = deepMerge(cur, patch);
  await writeJson(OVERRIDES_PATH, merged);
  return merged;
}

function deepMerge(base, over) {
  const out = { ...(base || {}) };
  for (const [k, v] of Object.entries(over || {})) {
    if (v === null) { delete out[k]; continue; }
    const b = out[k];
    out[k] = b && typeof b === "object" && !Array.isArray(b) && v && typeof v === "object" && !Array.isArray(v)
      ? deepMerge(b, v) : v;
  }
  return out;
}

/**
 * 执行一味药。返回 { ok, effect, revert }
 *
 * ⚠️ revert 是**可 JSON 序列化的描述符**，不是函数。
 * 踩过的坑：最早写成返回 undo 函数，然后塞进 state.pending 存盘 ——
 * JSON.stringify 会把函数直接丢掉，等要回滚时 `typeof undo === "function"` 是 false，
 * **回滚静默失效**，错误配置就这么被永久留下了。状态里只能放数据，不能放行为。
 */
export async function apply(prescription, ctx = {}) {
  const { action: id, params = {} } = prescription;
  const a = action(id);
  if (!a) return { ok: false, why: `未知动作 ${id}` };

  const fw = firewallReject(prescription);
  if (fw) return { ok: false, blocked: true, why: fw };

  switch (id) {
    case "noop_observe":
      return { ok: true, effect: `观察 ${params.rounds ?? 2} 轮，不动`, revert: { kind: "none" } };

    case "invalidate_cache": {
      const p = UI_CACHE_PATH;
      let had = false, backup = null;
      try { backup = await fsp.readFile(p, "utf8"); had = true; } catch { /* 本来就没有 */ }
      if (params.what === "all") {
        if (had) await fsp.unlink(p).catch(() => {});
      } else if (had) {
        const j = JSON.parse(backup);
        // 缓存的形状不保证，保守做法：把名字里含目标的键删掉
        for (const k of Object.keys(j)) if (k.toLowerCase().includes(String(params.what).toLowerCase())) delete j[k];
        await writeJson(p, j);
      }
      return {
        ok: true,
        effect: `作废 UI 缓存（${params.what}）${had ? "" : "（本来就没有缓存文件）"}`,
        revert: had ? { kind: "file", path: p, content: backup } : { kind: "none" },
      };
    }

    case "recalibrate_panel_tol": {
      const m = await recalibrate(ctx);
      if (!m.ok) return { ok: false, why: m.why };
      const patch = { games: { "florr.io": { backpack: { panel: { tol: m.tol, minPx: m.minPx } } } } };
      const before = await readJson(OVERRIDES_PATH, {});
      await applyOverrides(patch);
      return {
        ok: true,
        effect: `面板判据重标定：tol=${m.tol}、minPx=${m.minPx}（${m.frames} 帧，关闭态 ${m.lowPx} ↔ 打开态 ${m.highPx}，差 ${m.ratio} 倍）`,
        measured: m,
        revert: { kind: "overrides", before },
      };
    }

    case "set_knob": {
      // "backpack.panel.tol" 这种点分路径 → 嵌套对象
      const patch = { games: { "florr.io": {} } };
      let cur = patch.games["florr.io"];
      const segs = String(params.key).split(".");
      for (let i = 0; i < segs.length - 1; i++) { cur[segs[i]] = cur[segs[i]] || {}; cur = cur[segs[i]]; }
      cur[segs[segs.length - 1]] = Number(params.value);
      const before = await readJson(OVERRIDES_PATH, {});
      await applyOverrides(patch);
      return {
        ok: true,
        effect: `${params.key} = ${params.value}`,
        revert: { kind: "overrides", before },
      };
    }

    case "add_inert_click": {
      const before = await readJson(OVERRIDES_PATH, {});
      const cur = (((before.games || {})["florr.io"] || {}).ui || {}).inertClicks || [];
      const next = [...cur, params.at];
      await applyOverrides({ games: { "florr.io": { ui: { inertClicks: next } } } });
      return {
        ok: true,
        effect: `标记 ${JSON.stringify(params.at)} 为点了没用（以后跳过）`,
        revert: { kind: "overrides", before },
      };
    }

    case "force_step": {
      const before = await readJson(OVERRIDES_PATH, {});
      const step = params.step;
      // ⚠️ 别假设 steps 在 entry[0]。实测 florr.io 的 entry[0] 是 `waitCanvas`（**没有** steps），
      //    带步骤序列的是 entry[1]（retry 包着 waitCanvas>click>wait>probe>loginIfAsked）。
      //    照着下标 0 插，会把一步插进一个根本不执行步骤的段里，白忙一场还以为自己修好了。
      //    正确做法：找**第一个真的带 steps 数组**的段。
      // ⚠️ 另一个坑：entry 是数组，覆盖层按"整体替换"合并（见 registry.mjs），
      //    所以必须读**生效后**的配置（源码+已有覆盖）再整段写回，否则会抹掉之前的修复。
      const reg = await effectiveDef();
      const curEntry = reg?.entry || [];
      const idx = curEntry.findIndex((e) => Array.isArray(e.steps));
      if (idx < 0) return { ok: false, why: "entry 里没有任何带 steps 的段，无从插入" };
      if ((curEntry[idx].steps || []).some((s) => s.type === step)) {
        // 已经有了 —— 这不是"修好了"，是"这味药早就吃过了"。必须如实报告，
        // 否则医生会把它记成有效，然后永远以为自己做过这件事。
        return {
          ok: true, noChange: true,
          effect: `「${step}」已经在 entry[${idx}] 的流程里了（没有新增）`,
          revert: { kind: "none" },
        };
      }
      const withStep = curEntry.map((e, i) =>
        i === idx ? { ...e, steps: [...e.steps, { type: step, label: `医生插入：${step}` }] } : e);
      await applyOverrides({ games: { "florr.io": { entry: withStep } } });
      return {
        ok: true,
        effect: `在 entry[${idx}] 的流程末尾插入一步「${step}」`,
        revert: { kind: "overrides", before },
      };
    }

    case "restart_round":
      return { ok: true, effect: "标记重开这一轮（由 autopilot 执行）", revert: { kind: "none" }, restart: true };

    case "escalate":
      return { ok: true, effect: `升级给人：${params.reason || prescription.diagnosis || "无说明"}`, revert: { kind: "none" }, escalate: true };

    default:
      return { ok: false, why: `动作 ${id} 还没实现` };
  }
}

/** 按描述符精确回滚。回滚失败必须**出声**（抛给调用方），不能静默吞掉 ——
 *  静默失败的回滚比没有回滚更危险：系统会以为已经还原，其实错误配置还在生效。 */
export async function revert(desc) {
  if (!desc || desc.kind === "none") return { ok: true, skipped: true };
  if (desc.kind === "overrides") {
    await writeJson(OVERRIDES_PATH, desc.before ?? {});
    return { ok: true };
  }
  if (desc.kind === "file") {
    if (desc.content == null) return { ok: true, skipped: true };
    await writeJson(desc.path, JSON.parse(desc.content));
    return { ok: true };
  }
  throw new Error(`未知的回滚描述符：${JSON.stringify(desc).slice(0, 120)}`);
}

/** 用真实帧重标定面板判据（tol/minPx）。数字是**算**出来的，不是模型给的。 */
export async function recalibrate(ctx = {}) {
  const dir = path.join(ctx.runsDir || RUNS_DIR, "florr.io");
  if (!fs.existsSync(dir)) return { ok: false, why: `没有帧目录 ${dir}` };
  const pngs = fs.readdirSync(dir).filter((f) => f.endsWith(".png")).sort();
  const frames = pngs.slice(-(ctx.maxFrames || 120)).map((f) => path.join(dir, f));
  if (frames.length < 8) return { ok: false, why: `帧太少（${frames.length} 张），至少 8 张才能标定` };
  const { decodePng } = await import(`${HOME}/.workbuddy/skills/ego-browser-core/scripts/pixels.mjs`);
  const reg = await readJson(`${HOME}/.workbuddy/skills/ego-game-registry/games.json`, { games: {} });
  const panel = (reg.games || {})["florr.io"]?.backpack?.panel || {};
  const color = panel.color || [96, 144, 208];
  const box = panel.box || null;
  const hists = [];
  for (const f of frames) {
    try { hists.push(distHistogram(decodePng(fs.readFileSync(f)), color, { box, step: 2 })); } catch { /* 坏帧跳过 */ }
  }
  // tolMax=16 是**硬上限**，不是扫出来的最优值：海水与面板蓝的逐通道差最大是 18，
  // 而某几帧恰好不靠海时，"低峰没被污染"的判据会把干净区间一路放行到 48 ——
  // 那等于用一个"这几帧里没出问题"的巧合，去赌以后永远不站到海边。宁可保守。
  return calibrateTol(hists, { step: 2, tolMax: 16 });
}

// ---------------------------------------------------------------- 一轮

/**
 * 跑一轮医生。
 * @param opts { logPath, dryRun, noConsult, verifyOnly }
 */
export async function runOnce(opts = {}) {
  const logPath = opts.logPath || latestLog();
  if (!logPath) return { ok: false, why: "没找到 daemon 日志" };
  const events = parseLog(await fsp.readFile(logPath, "utf8"));
  const { symptoms, stats } = analyze(events);
  const state = await loadState();
  state.runs = (state.runs || 0) + 1;
  const out = { logPath, symptoms: symptoms.map((s) => s.id), stats, actions: [] };

  // ---- 第一步：先结账 —— 上一次下的药，现在还灵吗？ ----
  if (state.pending) {
    const pend = state.pending;
    const gone = !symptoms.some((s) => s.id === pend.symptom);
    const roundsSeen = (pend.roundsSeen || 0) + 1;
    if (gone || roundsSeen >= (pend.verifyRounds || VERIFY_ROUNDS)) {
      const result = gone ? "有效（症状消失）" : "无效（症状仍在）";
      state.history.push({
        at: Date.now(), symptom: pend.symptom, action: pend.action,
        params: pend.params, result,
      });
      if (!gone) {
        try {
          await revert(pend.revert);
          out.actions.push({ type: "revert", action: pend.action, why: `${pend.action} 用后症状仍在，已撤回` });
        } catch (e) {
          // 回滚失败不能悄悄过去：写进升级单，让人来收拾
          out.actions.push({ type: "revert_failed", action: pend.action, why: String(e?.message || e) });
          await escalate(state, { id: pend.symptom, evidence: `回滚 ${pend.action} 失败` }, `回滚失败：${String(e?.message || e)}`);
        }
      } else {
        out.actions.push({ type: "keep", action: pend.action, why: `${pend.action} 用后症状消失，保留` });
      }
      state.pending = null;
    } else {
      pend.roundsSeen = roundsSeen;
      out.actions.push({ type: "observing", action: pend.action, roundsSeen });
    }
    await saveState(state);
    await log({ type: "verify", ...out.actions[out.actions.length - 1] });
    if (!opts.continueAfterVerify) return { ...out, phase: "verify" };
  }

  if (!symptoms.length) {
    out.actions.push({ type: "healthy", why: "没有检测到症状" });
    await saveState(state);
    return { ...out, phase: "idle" };
  }

  const top = symptoms[0];
  out.top = top;

  // ---- 升级判断 ----
  if (top.escalate) {
    await escalate(state, top, `症状 ${top.id} 属于代码缺陷/需人工判断：${top.evidence}`);
    out.actions.push({ type: "escalate", symptom: top.id });
    await saveState(state);
    return { ...out, phase: "escalated" };
  }
  const tries = state.history.filter((h) => h.symptom === top.id && !String(h.result).startsWith("有效")).length;
  if (tries >= MAX_ATTEMPTS_PER_SYMPTOM) {
    await escalate(state, top, `症状 ${top.id} 已经试过 ${tries} 味药都没成，交给人。`);
    out.actions.push({ type: "escalate", symptom: top.id, tries });
    await saveState(state);
    return { ...out, phase: "escalated" };
  }

  // ---- 会诊 ----
  const historyForSymptom = state.history.filter((h) => h.symptom === top.id);
  const consultCtx = {
    symptoms, stats,
    recent: events.slice(-14),
    knobs: await currentKnobs(),
    history: [...historyForSymptom, ...state.history.filter((h) => h.symptom !== top.id).slice(-4)],
    images: opts.noImages ? [] : pickEvidenceFrames(opts.runsDir || RUNS_DIR, 2),
  };

  let c;
  if (opts.noConsult) {
    c = fallbackPrescription("离线模式（noConsult），不做无根据的改动");
  } else {
    c = await consult(consultCtx, { dryRun: opts.dryRun });
  }
  out.consult = { ok: c.ok, rejected: c.rejected, diagnosis: c.prescription?.diagnosis, rationale: c.prescription?.rationale };

  if (!c.ok) {
    // 模型给了张被防火墙挡下的方子 → 记下来，但不动（诊断有价值，动作不许做）
    state.history.push({
      at: Date.now(), symptom: top.id, action: c.prescription?.action || "?",
      params: c.prescription?.params || {}, result: `被防火墙拒绝：${c.rejected || c.why}`,
    });
    await saveState(state);
    out.actions.push({ type: "blocked", why: c.rejected || c.why, diagnosis: c.prescription?.diagnosis });
    return { ...out, phase: "blocked" };
  }

  const rx = c.prescription;
  out.prescription = rx;
  const v = review(rx);
  if (!v.ok) {
    state.history.push({ at: Date.now(), symptom: top.id, action: rx.action, params: rx.params, result: `审方未通过：${v.why}` });
    await saveState(state);
    out.actions.push({ type: "blocked", why: v.why });
    return { ...out, phase: "blocked" };
  }

  if (opts.dryRun) {
    out.actions.push({ type: "dryRun", would: rx });
    await saveState(state);
    return { ...out, phase: "dryRun" };
  }

  // ---- 下药 ----
  const r = await apply(rx, { runsDir: opts.runsDir });
  if (!r.ok) {
    state.history.push({ at: Date.now(), symptom: top.id, action: rx.action, params: rx.params, result: `执行失败：${r.why}` });
    await saveState(state);
    out.actions.push({ type: "failed", action: rx.action, why: r.why });
    return { ...out, phase: "failed" };
  }

  out.actions.push({ type: "applied", action: rx.action, effect: r.effect, measured: r.measured || null });

  if (r.escalate) { await escalate(state, top, rx.params.reason || rx.diagnosis || "医生主动升级"); }
  state.pending = {
    symptom: top.id, action: rx.action, params: rx.params,
    at: Date.now(), roundsSeen: 0, verifyRounds: rx.action === "noop_observe" ? (rx.params.rounds || 2) : VERIFY_ROUNDS,
    effect: r.effect,
    revert: r.revert,          // 可序列化；回滚靠它，不用记函数
  };
  await saveState(state);
  await log({ type: "apply", symptom: top.id, action: rx.action, params: rx.params, effect: r.effect, diagnosis: rx.diagnosis });
  return { ...out, phase: "applied" };
}

/** 拿**生效后**的定义（源码 + 覆盖层），不是只看源码。
 *  看源码会导致医生重复开同一味药：它以为流程里没有 loginIfAsked，其实覆盖层里已经加了。 */
async function effectiveDef() {
  const { registry } = await import(`${HOME}/.workbuddy/skills/ego-game-registry/scripts/registry.mjs`);
  const reg = await registry();
  return (reg.games || {})["florr.io"] || {};
}

async function currentKnobs() {
  const g = await effectiveDef();
  const ov = await readJson(OVERRIDES_PATH, {});
  return {
    loadout_slots: g.loadout?.slots,
    loadout_allowFill: g.loadout?.allowFill,
    backpack_panel_tol: g.backpack?.panel?.tol,
    backpack_panel_minPx: g.backpack?.panel?.minPx,
    backpack_openWaitMs: g.backpack?.openWaitMs,
    entry_steps: (g.entry || []).map((e) => (e.steps || []).map((s) => s.type).join(">")).filter(Boolean),
    当前覆盖层: ov?.games?.["florr.io"] || {},
  };
}

async function escalate(state, symptom, reason) {
  state.escalations = state.escalations || [];
  state.escalations.push({ at: Date.now(), symptom: symptom?.id, reason, evidence: symptom?.evidence });
  const md = [
    "# 需要人来判断",
    "",
    `医生尽力了，下面这些它修不了 —— **不是故障报告，是请人接手的交接单**。`,
    "",
    ...(state.escalations || []).map((e, i) => [
      `## ${i + 1}. ${e.symptom}（${new Date(e.at).toLocaleString("zh-CN")}）`,
      "",
      `**为什么交出来**：${e.reason}`,
      "",
      `**证据**：${e.evidence || "-"}`,
      "",
    ].join("\n")),
    "",
    "---",
    "",
    "处理完请删掉本文件，并把 `state.json` 里对应的 history 清掉，否则医生会一直记着这笔账。",
  ].join("\n");
  await fsp.mkdir(path.dirname(REPORT_PATH), { recursive: true });
  await fsp.writeFile(REPORT_PATH, md);
}

// ---------------------------------------------------------------- CLI

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const cmd = args[0] || "once";
  const flag = (n) => args.includes(n);
  const val = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };

  if (cmd === "once" || cmd === "run") {
    const r = await runOnce({
      logPath: val("--log", null) || undefined,
      dryRun: flag("--dry"),
      noConsult: flag("--no-consult"),
      noImages: flag("--no-images"),
      continueAfterVerify: flag("--continue"),
    });
    console.log(JSON.stringify(r, null, 1));
  } else if (cmd === "status") {
    const s = await loadState();
    const ov = await readJson(OVERRIDES_PATH, {});
    console.log(JSON.stringify({
      runs: s.runs || 0,
      pending: s.pending ? { symptom: s.pending.symptom, action: s.pending.action, effect: s.pending.effect, roundsSeen: s.pending.roundsSeen } : null,
      history: (s.history || []).slice(-8),
      escalations: (s.escalations || []).length,
      overrides: ov?.games?.["florr.io"] || {},
      reportExists: fs.existsSync(REPORT_PATH),
    }, null, 1));
  } else if (cmd === "reset") {
    await saveState({ overrides: {}, history: [], pending: null, escalations: [], runs: 0 });
    if (fs.existsSync(OVERRIDES_PATH)) await fsp.writeFile(OVERRIDES_PATH, "{}\n");
    console.log("已清空医生状态与覆盖层");
  } else if (cmd === "probe") {
    const m = await recalibrate({});
    console.log(JSON.stringify(m, null, 1).slice(0, 1500));
  } else {
    console.log("用法: doctor.mjs [once|status|reset|probe] [--dry] [--no-consult] [--log <path>]");
  }
}
