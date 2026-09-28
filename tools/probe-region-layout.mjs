// probe-region-layout.mjs —— 拿**真帧**跑一遍区域分类，量"这一层到底能不能攒够票"。
//
// 为什么需要它（2026-09-26）：线上 `ui_layout` 事件只记了 `got` 的名字（deck/hudXp），
// 于是"deck 连答对两次却一直 votes:0"查不动 —— 是两帧的框对不上，还是压根没投进去？
// 这个探针把模型**真答出来的框**打出来，与**真值框**（= 注册表兜底那段写死的常量）逐帧比，
// 并同时用「新判据（boxAgree）」和「旧判据（只卡 IoU）」各跑一遍投票。
//
// 用途：① 改提示词/改判据之前先跑它，别靠等线上下一轮；② 比较不同模型的定位能力（VLM_MODEL）。
//
// 用法：
//   node tools/probe-region-layout.mjs [截图...]              # 不给参数取最近 6 张 *-d*.png
//   VLM_MODEL=qwen3.5-122b VLM_TIMEOUT_MS=300000 node tools/probe-region-layout.mjs <帧…>
// 环境：LOCAL_API_KEY（必需）、VLM_API、VLM_MODEL、VLM_TIMEOUT_MS
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const HOME = process.env.HOME || "";
const { SKILLS_DIR, RUNS_DIR } = await import("../lib/ego-paths.mjs");
const S = SKILLS_DIR;
const layout = await import(`${S}/ego-ui-locate/scripts/layout.mjs`);
const pixels = await import(`${S}/ego-browser-core/scripts/pixels.mjs`);
const mon = await import(`${S}/ego-game-daemon/scripts/monitor.mjs`);
const vlm = await import(`${S}/ego-vlm-decide/scripts/decide.mjs`);
const { registry, resolveGame } = await import(`${S}/ego-game-registry/scripts/registry.mjs`);

const key = process.env.LOCAL_API_KEY;
if (!key) { console.log("需要 LOCAL_API_KEY（daemon.sh 从 .zshrc 拿的那个）"); process.exit(1); }
const timeoutMs = Number(process.env.VLM_TIMEOUT_MS) > 0 ? Number(process.env.VLM_TIMEOUT_MS) : 90000;
const provider = {
  api: process.env.VLM_API || "http://openmac-studio.taila46635.ts.net:3000/v1",
  model: process.env.VLM_MODEL || "qwen2.5vl:3b",
  maxTokens: Number(process.env.VLM_MAX_TOKENS) > 0 ? Number(process.env.VLM_MAX_TOKENS) : 512,
  key, timeoutMs,
};
console.log(`模型 ${provider.model}（超时 ${timeoutMs / 1000}s）`);

const reg = await registry();
const { def } = resolveGame(reg, "florr.io");
const SPECS = layout.regionSpecsFromDef(def);
console.log(`区域规格 ${SPECS.length} 个：${SPECS.map((s) => s.name).join(", ")}`);

const dir = `${RUNS_DIR}/florr.io`;
let shots = process.argv.slice(2);
if (!shots.length) {
  shots = fs.readdirSync(dir)
    .filter((f) => /-d\d+\.png$/.test(f))
    .map((f) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.m - a.m).slice(0, 6)
    .map((x) => path.join(dir, x.f));
}
console.log(`用 ${shots.length} 张真帧\n`);

// 两套判据并行跑：新的（IoU 或 一个盖住另一个） vs 旧的（只卡 IoU）
const tn = new layout.LayoutTracker({ need: 2 }).register(SPECS);
const to = new layout.LayoutTracker({ need: 2, iou: 0.75, contain: 0 }).register(SPECS);

const fmt = (b) => (b ? `[${b.map((v) => v.toFixed(3)).join(", ")}]` : "null");
/** 与真值框（注册表兜底 = 今天线上写死的那段常量）比：位置对不对，一眼可判。 */
const verdict = (name, box) => {
  const truth = layout.regionSpecsFromDef(def).find((s) => s.name === name)?.fallback;
  if (!truth || !box) return "";
  const iou = layout.boxIoU(box, truth), cont = layout.boxContain(box, truth);
  const tag = cont >= 0.8 ? "✓盖住真值" : (iou >= 0.3 ? "~部分重叠" : "✗不沾边");
  return `  vs真值 IoU=${iou.toFixed(2)} 覆盖=${cont.toFixed(2)} ${tag}`;
};

let calls = 0;
for (const f of shots) {
  const img = pixels.decodePng(fs.readFileSync(f));
  // 只跑局内帧：卡组栏能被像素探到才算（否则模型答什么都是无意义的）
  const inGame = mon.readDeck(img).valid > 0;
  if (!inGame) { console.log(`· ${path.basename(f)}  ← 不是局内帧，跳过\n`); continue; }
  let r;
  const t0 = Date.now();
  try {
    // router:false = 直连 provider（生产上新模型会走单独的 provider 条目，不经过决策链的路由）
    r = await layout.proposeLayout(vlm, provider, fs.readFileSync(f).toString("base64"),
      SPECS, img, { callOpts: { timeoutMs, router: false } });
  } catch (e) {
    console.log(`✗ ${path.basename(f)}  调用失败：${String(e.message || e).slice(0, 140)}\n`);
    continue;
  }
  calls++;
  console.log(`· ${path.basename(f)}  (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
  console.log(`  ok=${r.ok}  got=[${Object.keys(r.regions).join(",")}]  ` +
    `rejected=${JSON.stringify(r.rejected)}  unknown=${JSON.stringify(r.unknown)}`);
  for (const [name, box] of Object.entries(r.regions)) {
    const a = tn.observe(name, box), b = to.observe(name, box);
    console.log(`    ${name.padEnd(6)} ${fmt(box)}   新:${a.votes}票${a.promoted ? " 通过" : ""}` +
      `   旧:${b.votes}票${b.promoted ? " 通过" : ""}${verdict(name, box)}`);
  }
  // 没解析出来的也把原话打出来（形状/截断问题全靠它）
  if (!r.ok) console.log(`  原话：${JSON.stringify(String(r.text ?? "").slice(0, 200))}`);
  console.log("");
}

console.log(`== 汇总（${provider.model}，实际调用 ${calls} 次）==`);
for (const s of SPECS) {
  const n = tn.snapshot().regions[s.name], o = to.snapshot().regions[s.name];
  console.log(`  ${s.name.padEnd(6)} 新判据 source=${n.source} votes=${n.votes}` +
    `  旧判据 source=${o.source} votes=${o.votes}`);
}
