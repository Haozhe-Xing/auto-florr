// ego-game-daemon / test-startpage-live.mjs —— **改提示词之后的"行为"验证**。
//
// 为什么必须有这一层（2026-09-22 补）：
//   `test-prompts.mjs` 是**离线**的 —— 它只断言"提示词文本里有没有那句话"。
//   那能挡住"写错字"，挡不住"模型根本不照它做"。而这一改动的全部价值恰恰在**模型的行为**上：
//   开始页要报 menu 并给对 startAt、局内帧**不许**报 menu（误报会整页 reload 白丢一局）、
//   死亡结算页不许报 menu（报错会让死亡不计账）。
//   实测过一次才知道够不够：同一张真开始页帧，
//     旧提示词 → {"screen":"menu","startAt":[0.2,0.2],"clickAt":[0.8,0.8]}  ← 坐标是垃圾
//     新提示词 → {"screen":"menu","startAt":[0.56,0.54],"clickAt":null}    ← 3/3 次精准
//
// 用法：
//   node test-startpage-live.mjs                 # 全部用例 ×2 次
//   node test-startpage-live.mjs --trials 3      # 每个用例跑 3 次（更稳，但更贵）
//   node test-startpage-live.mjs --model qwen3.5-122b
//
// ⚠️ 它每步都问**真 VLM**，走的是和挂机同一个本地网关（router maxConcurrency=2）。
//    挂机在跑时会抢模型、结果偶发抖动 —— 脚本会自己检查挂机是不是在写日志并**提醒**你；
//    要一个可信的结论就先 `stop-daemon.sh`。挂了挂机时它红**不一定**是回归。
// ⚠️ 用例图是 `fixtures/` 里**钉死**的基准图（不是"取最新一张"）。缺图就 SKIP，绝不误报。

import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";

const SELF = decodeURIComponent(import.meta.url.replace(/^file:\/\//, ""));
const SCRIPTS_DIR = SELF.slice(0, SELF.lastIndexOf("/"));
const SKILL_DIR = SCRIPTS_DIR.slice(0, SCRIPTS_DIR.lastIndexOf("/"));
const SKILLS_ROOT = SKILL_DIR.slice(0, SKILL_DIR.lastIndexOf("/"));
const HOME = process.env.HOME || "";
const EGO_RUNS_DIR_SELF = process.env.EGO_RUNS_DIR || (process.env.HOME || "") + "/.workbuddy/ego-game-runs";
const RUNS = `${EGO_RUNS_DIR_SELF}`;

const argv = process.argv.slice(2);
const opt = (name, dflt) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const TRIALS = Math.max(1, Number(opt("--trials", 2)) || 2);
const MODEL = opt("--model", "");

const vlm = await import(`${SKILLS_ROOT}/ego-vlm-decide/scripts/decide.mjs`);
const { registry, resolveGame } = await import(`${SKILLS_ROOT}/ego-game-registry/scripts/registry.mjs`);

// ---------------------------------------------------------------- 用例
// startAt 只对开始页有硬要求：给 null（可接受，像素会兜底）或落在按钮实测区间内。
const START_RANGE = { x: [0.45, 0.70], y: [0.46, 0.62] };
const F = `${SKILL_DIR}/fixtures`;
const CASES = [
  { f: `${F}/hud/nobar-menu-0200.png`,            want: "menu",   why: "真开始页（大 logo＋florrybot＋绿『开始 ▶』）" },
  { f: `${F}/hud/nobar-title-0000.png`,           want: "menu",   why: "真开始页（另一布局帧，同一页）" },
  { f: `${F}/hud/hudbar-ingame-typical-1122.png`, want: "ingame", why: "普通局内帧 —— 报 menu 会整页 reload 白丢一局" },
  { f: `${F}/pages/ingame-mislabel-menu-real.png`, want: "ingame", why: "★曾实测被误报成 menu 的局内帧（兄弟问题证据）" },
  { f: `${F}/pages/death-florr-real.png`,         want: "dead",   why: "★真死亡结算页（『你死于 黄蜂』＋小号绿『继续』）—— 报 menu 会让死亡不计账" },
];

// ---------------------------------------------------------------- 工具
let pass = 0, fail = 0, skip = 0;
const ok = (cond, label, detail = "") => {
  if (cond) { pass++; console.log(`  ✓ ${label}`); }
  else { fail++; console.log(`  ✗ ${label}  ${detail}`); }
};
const inRange = (at, r) =>
  Array.isArray(at) && at.length === 2 && at[0] >= r.x[0] && at[0] <= r.x[1] && at[1] >= r.y[0] && at[1] <= r.y[1];

/** 挂机在不在跑？看 RUNS 下有没有 90 秒内被改写的 daemon 日志（比 ps 可靠，也不受沙箱限制）。 */
function botLooksRunning() {
  try {
    const now = Date.now();
    for (const d of ["", "/florr.io"]) {
      const dir = RUNS + d;
      if (!existsSync(dir)) continue;
      for (const f of readdirSync(dir)) {
        if (!/^daemon-.*\.(log|jsonl)$/.test(f)) continue;
        if (now - statSync(`${dir}/${f}`).mtimeMs < 90000) return true;
      }
    }
  } catch { /* 读不到就当没在跑 */ }
  return false;
}

// ---------------------------------------------------------------- 跑
console.log(`用例 ${CASES.length} 个 × ${TRIALS} 次 | 模型: ${MODEL || "（providers.json 默认）"}`);
const base = await vlm.resolveProvider("local-tailscale");
const provider = { ...base, ...(MODEL ? { model: MODEL } : {}), key: process.env.LOCAL_API_KEY };
console.log(`实际模型: ${provider.model} | api: ${provider.api}`);
if (!provider.key) { console.log("❌ 环境里没有 LOCAL_API_KEY，无法调模型"); process.exit(2); }
if (botLooksRunning()) {
  console.log("⚠️ 检测到挂机正在写日志 —— 两边会抢模型，断言可能间歇性抖动。要可信结论请先 stop-daemon.sh。");
}

const reg = await registry();
const { def } = resolveGame(reg, "florr.io");   // 注意 resolveGame 返回 {key, def} 包装，取内层 def
const prompt = vlm.buildPrompt(def, {});
console.log(`提示词: ${prompt.length} 字符 | menuStartAt=${JSON.stringify(def.menuStartAt)}\n`);

for (const c of CASES) {
  const name = c.f.slice(c.f.lastIndexOf("/") + 1);
  console.log(`──── ${name}  期望 screen=${c.want}   （${c.why}）`);
  if (!existsSync(c.f)) { skip++; console.log(`  SKIP 基准图不在（${c.f}）`); continue; }
  const b64 = readFileSync(c.f).toString("base64");
  for (let k = 0; k < TRIALS; k++) {
    let raw = "";
    try {
      raw = await vlm.call(provider, b64, prompt, { timeoutMs: 90000 });
    } catch (e) {
      ok(false, `第 ${k + 1} 次调用失败`, String(e.message || e).slice(0, 120));
      continue;
    }
    const a = vlm.parseAction(raw) || {};
    const hit = a.screen === c.want;
    const bits = [`screen=${a.screen || "(解析不出)"}`, `startAt=${JSON.stringify(a.startAt ?? null)}`,
                  `clickAt=${JSON.stringify(a.clickAt ?? null)}`];
    if (a.note) bits.push(`note=${JSON.stringify(String(a.note).slice(0, 40))}`);
    ok(hit, `第 ${k + 1} 次 ${hit ? "" : `想要 ${c.want}，`}${bits.join("  ")}`);
    // 开始页额外钉坐标：给 null 可以，给了就必须落在实测区间（乱给坐标比不给更坏 —— 像素失手时会被真用上）
    if (c.want === "menu" && hit && a.startAt != null) {
      ok(inRange(a.startAt, START_RANGE),
        `第 ${k + 1} 次 startAt 落在实测区间 [${START_RANGE.x.join("~")}]/[${START_RANGE.y.join("~")}]`,
        `实际 ${JSON.stringify(a.startAt)}`);
    }
  }
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败 / ${skip} 跳过（共 ${CASES.length} 个用例 × ${TRIALS} 次）`);
if (fail > 0) { console.log("❌ 行为回归：提示词没能让模型照做，回去看 decide.mjs::buildPrompt 的对应那一段"); process.exit(1); }
console.log("✅ 行为验证通过");
