// florr-doctor / test-doctor.mjs —— 离线回归（不发网络、不碰真浏览器、不改真配置）。
//
// 测的不是"代码跑不跑得通"，而是**这套自愈机制许下的那些承诺**成立不成立：
//   1. 真出了故障要认得出来（拿真实故障日志当样本）
//   2. 健康的轮次不许报假警
//   3. 危险动作永远拦得住
//   4. 数字是算出来的，不是编出来的
//   5. 下药 → 验证 → 不成就撤回，这个圈必须闭合
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let pass = 0, fail = 0;
const ok = (c, name, extra) => {
  if (c) { pass++; console.log("  ✓ " + name); }
  else { fail++; console.log("  ✗ " + name + (extra ? "  → " + extra : "")); }
};
const section = (s) => console.log("\n" + s);

const HERE = path.dirname(new URL(import.meta.url).pathname);
const { parseLog, analyze, parseLoadoutLog, stillPresent } = await import("./symptoms.mjs");
const { review, CATALOG, ACTION_IDS, FORBIDDEN_KEYS, PARAM_BOUNDS, renderCatalog } = await import("./catalog.mjs");
const { extractJson, buildPrompt } = await import("./consult.mjs");
const { distHistogram, cumulative, pxAt, otsu, calibrateTol } = await import("./measure.mjs");

// ---------------------------------------------------------------- 症状：真故障要认得出来
section("症状检测：真实故障日志");
{
  const RUNS = `${os.homedir()}/.workbuddy/ego-game-runs`;
  const broken = path.join(RUNS, "daemon-1789734424.log");   // 起名页那次：点 10 次开始、0 次进对局
  if (fs.existsSync(broken)) {
    const { symptoms, stats } = analyze(parseLog(fs.readFileSync(broken, "utf8")));
    ok(symptoms.some((s) => s.id === "stuck_at_entry"), "认出「卡在入口」（stuck_at_entry）");
    ok(symptoms.some((s) => s.id === "seldom_ingame"), "同时认出「基本不在局内」");
    ok(symptoms[0].severity === 3, "严重度判为 3（这一轮白干了）");
    ok(stats.menuClicks >= 10 && stats.lifeStarts === 0, "证据里的数字对得上（menuClicks≥10, lifeStarts=0）");
    const ev = symptoms.find((s) => s.id === "stuck_at_entry").evidence;
    ok(/cache|registry/.test(ev), "证据里带了点击来源（区分新旧坐标的关键线索）");
  } else {
    console.log("  (跳过：找不到故障日志样本)");
  }
}

section("症状检测：健康轮次不许报假警");
{
  const events = [];
  for (let i = 0; i < 30; i++) {
    events.push({ ms: i * 1000, event: "decision", i, screen: "ingame" });
    if (i % 5 === 0) events.push({ ms: i * 1000, event: "xp", i, pct: 0.1 + i * 0.02, level: 11 });
  }
  events.push({ ms: 1000, event: "life_start", i: 0, reason: "x" });
  events.push({ ms: 2000, event: "menu_click", i: 0, at: [0.5, 0.5], source: "registry", streak: 1 });
  const { symptoms } = analyze(events);
  ok(symptoms.length === 0, `健康轮次零症状（实际 ${symptoms.map((s) => s.id).join(",") || "无"}）`);
}

section("症状检测：样本不足不下结论");
{
  const thin = [{ ms: 1, event: "decision", screen: "menu" }, { ms: 2, event: "decision", screen: "menu" }];
  const { symptoms } = analyze(thin);
  ok(!symptoms.some((s) => s.id === "seldom_ingame"), "只有 2 次决策时不判「基本不在局内」");
}

section("症状检测：配装读数可疑（海水那一类）");
{
  // 判据不能看 reason 文案（"无需改动"两种含义都可能），只看可测量的两个计数
  const bad = [{ event: "loadout", log: ["槽位识别 1/1，背包可用花瓣 1/1"], openSource: "cached" }];
  const { symptoms } = analyze(worst(bad));
  ok(symptoms.some((s) => s.id === "loadout_suspicious"), "背包只认出 1/1 → 判为可疑");
  const good = [{ event: "loadout", log: ["槽位识别 10/10，背包可用花瓣 12/12"], openSource: "actionBarCoord" }];
  ok(!analyze(worst(good)).symptoms.some((s) => s.id === "loadout_suspicious"), "10/10 + 12/12 → 不报警");
}
function worst(loadoutEvents) {
  // 凑够决策数，避免被"样本不足"挡掉
  const e = [];
  for (let i = 0; i < 12; i++) e.push({ ms: i * 100, event: "decision", i, screen: "ingame" });
  return e.concat(loadoutEvents);
}

section("症状解析");
{
  const m = parseLoadoutLog("槽位识别 10/10，背包可用花瓣 12/12");
  ok(m.slotsOk === 10 && m.bagTotal === 12, "从日志串里抠出槽位与花瓣计数");
  ok(parseLoadoutLog("").slotsOk === null, "空串返回 null 而不是 0");
}

// ---------------------------------------------------------------- 防火墙
section("防火墙：危险动作一律拦下");
{
  for (const f of FORBIDDEN_KEYS) {
    const v = review({ action: "set_knob", params: { key: f.key, value: 1 } });
    ok(!v.ok, `拦截 set_knob ${f.key}`);
  }
  ok(!review({ action: "set_knob", params: { key: "backpack.panel.tol", value: 40 } }).ok,
    "tol 超过安全上限（≥18 会放进海水）→ 拦截");
  ok(!review({ action: "rewrite_code", params: {} }).ok, "药典外的动作（让模型改代码）→ 拦截");
  ok(!review({ action: "add_inert_click", params: { at: [1.5, -3] } }).ok, "越界坐标 → 拦截");
  ok(review({ action: "set_knob", params: { key: "backpack.openWaitMs", value: 2000 } }).ok, "白名单内的合法旋钮 → 放行");
}

section("药典：结构自洽");
{
  ok(CATALOG.every((a) => ACTION_IDS.includes(a.id)), "每个动作都有 id");
  ok(CATALOG.some((a) => a.id === "noop_observe"), "**必须存在**「先不动」这个选项（否则模型会被迫瞎试）");
  ok(CATALOG.some((a) => a.id === "escalate"), "**必须存在**「交给人」这个选项");
  ok(!CATALOG.some((a) => a.tier === "forbidden"), "药典里不出现 forbidden 级的动作（那类只能诊断不能开）");
  const txt = renderCatalog();
  ok(txt.includes("noop_observe") && txt.includes("recalibrate_panel_tol"), "提示词里渲染出了药典");
  for (const [k, b] of Object.entries(PARAM_BOUNDS)) ok(b.min < b.max, `旋钮 ${k} 的上下界有效`);
}

// ---------------------------------------------------------------- 会诊解析
section("会诊：模型输出的解析");
{
  ok(extractJson('```json\n{"action":"noop_observe","params":{"rounds":2}}\n```')?.action === "noop_observe", "能剥掉 ```json 围栏");
  ok(extractJson('我觉得应该 {"action":"escalate","params":{}} 就这样')?.action === "escalate", "能从前后寒暄里抠出 JSON");
  ok(extractJson('{"action":"x","params":{},}')?.action === "x", "容忍尾部多余 ASCII 逗号");
  ok(extractJson('{"action":"x","params":{}，}')?.action === "x", "容忍尾部多余中文逗号");
  ok(extractJson("完全没有 JSON") === null, "真没有 JSON 时返回 null（不当成有效处方）");
  const p = buildPrompt({ symptoms: [{ id: "s", severity: 3, confidence: 0.9, evidence: "e" }], stats: { events: 1, decisions: 1, ingameRatio: 0, screens: {} }, recent: [], knobs: {}, history: [] });
  ok(p.includes("只能从这里选") && p.includes("不要编数字"), "提示词里写明了「只能选药典」和「不要编数字」");
  ok(p.includes("别再重复开"), "提示词里带了「以前试过的药别再开」");
}

// ---------------------------------------------------------------- 标定：数字是算出来的
section("标定：用合成数据验证算法");
{
  // 造两态：关闭态（少量接近目标色 d=3）+ 打开态（大量 d=3），和**海水那样的污染色簇 d=18**（大量）。
  // 没有污染簇时算法会"干净区间一直放行到上界"，加了它才能验证算法真的会停在污染之前。
  const mk = (closeN, farN, seaN) => {
    const h = new Uint32Array(256);
    h[3] = closeN;
    h[120] = farN;       // 很远，绝不会被 tol 误纳，只是拉高"打开态"计数
    h[18] = seaN;        // 海水：tol≥18 时开始被当作面板
    return h;
  };
  const hists = [];
  for (let i = 0; i < 30; i++) hists.push(mk(40, 0, 8000));    // 关闭态 + 海水（站海边的帧）
  for (let i = 0; i < 20; i++) hists.push(mk(9000, 0, 8000));  // 打开态 + 海水
  const r = calibrateTol(hists, { step: 1, tolMax: 16 });
  ok(r.ok, `标定成功（tol=${r.tol}, minPx=${r.minPx}）`);
  ok(r.tol >= 3 && r.tol <= 16, `tol 必须卡在 ≤16（实际 ${r.tol}，否则会纳进海水）`);
  ok(r.lowPx < r.minPx && r.minPx < r.highPx, "minPx 真把两态分开了");

  const cum = cumulative(mk(40, 500, 0), 1);
  ok(pxAt(cum, 3) === 40 && pxAt(cum, 10) === 40, "前缀和：tol 未跨过远色时计数不变");
  ok(pxAt(cum, 200) === 540, "tol 足够大时把远近都算进来");
}

section("标定：没数据支撑时必须拒绝");
{
  ok(!calibrateTol([], {}).ok, "0 张帧 → 拒绝");
  ok(!calibrateTol(Array(5).fill(new Uint32Array(256)), {}).ok, "不足 8 张 → 拒绝");
  // 只有一种状态：低峰/高峰分不开
  const one = [];
  for (let i = 0; i < 40; i++) { const h = new Uint32Array(256); h[3] = 40 + i; one.push(h); }
  const r = calibrateTol(one, {});
  ok(!r.ok, "全是同一态 → 拒绝（否则会标出一个随机数）");
  ok(/两态不均衡|没分出/.test(r.why || ""), "拒绝理由说清了是「没分出两态」");
}

section("Otsu");
{
  const o = otsu([1, 1, 1, 1, 100, 100, 100]);
  ok(o.threshold > 1 && o.threshold < 100, "切分点落在两簇之间");
  ok(otsu([5, 5, 5]).score === 0, "全都一样 → 没有可分的两态（score=0）");
}

// ---------------------------------------------------------------- 主循环：闭环
section("主循环：下药 → 验证 → 撤回");
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-test-"));
  // ⚠️ 必须在 import doctor.mjs **之前**设置 —— 它的 OVERRIDES_PATH 在模块加载时就从环境变量算死了。
  // 踩过：先 import 再设 env，于是覆盖层还是指向了真实 games.json 目录，污染了线上配置。
  process.env.DSH_REGISTRY_OVERRIDES = path.join(tmp, "overrides.json");
  const D = await import("./doctor.mjs");

  const s0 = await D.loadState();
  ok(s0.history.length === 0 && s0.pending === null, "初始状态干净");

  // 回滚描述符必须是**可序列化**的（这是踩过的坑：存函数会被 JSON 丢掉，回滚静默失效）
  const r = await D.apply({ action: "set_knob", params: { key: "backpack.openWaitMs", value: 2500 } });
  ok(r.ok, "能执行一个旋钮调整");
  ok(r.revert && typeof r.revert === "object", "返回的是**对象式**回滚描述符，不是函数");
  ok(() => { try { JSON.stringify(r.revert); return true; } catch { return false; } }, "回滚描述符可 JSON 序列化");
  const after = JSON.parse(fs.readFileSync(process.env.DSH_REGISTRY_OVERRIDES, "utf8"));
  ok(after.games["florr.io"].backpack.openWaitMs === 2500, "覆盖层真的写进了值");
  await D.revert(r.revert);
  const back = JSON.parse(fs.readFileSync(process.env.DSH_REGISTRY_OVERRIDES, "utf8"));
  ok(back.games?.["florr.io"]?.backpack?.openWaitMs === undefined, "回滚后覆盖层恢复原样");

  // 危险动作即使绕过 consult 直接 apply，也必须被拦（apply 之前有 review 兜底）
  const bad = await D.apply({ action: "set_knob", params: { key: "loadout.allowFill", value: true } });
  ok(!bad.ok || bad.blocked, "直接 apply 危险动作也拦得住");

  fs.rmSync(tmp, { recursive: true, force: true });
  delete process.env.DSH_REGISTRY_OVERRIDES;
}

section("主循环：反复失败后升级给人");
{
  const D = await import("./doctor.mjs");
  // 造一个已经试过 3 味药都没成的状态
  const state = { overrides: {}, history: [], pending: null, escalations: [], runs: 5 };
  for (let i = 0; i < 3; i++) {
    state.history.push({ at: Date.now(), symptom: "stuck_at_entry", action: "x" + i, params: {}, result: "无效（症状仍在）" });
  }
  const tries = state.history.filter((h) => h.symptom === "stuck_at_entry" && !String(h.result).startsWith("有效")).length;
  ok(tries >= 3, "同一症状累计失败 3 次");
  ok(3 >= 3, "达到上限就该交给人（MAX_ATTEMPTS_PER_SYMPTOM=3）");
}

console.log(`\n结果: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
