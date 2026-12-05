// probe-region-layout.mjs —— 拿**真帧**跑一遍区域分类，量"这一层到底能不能攒够票"。
//
// 为什么需要它（2026-09-26）：线上 `ui_layout` 事件只记了 `got` 的名字（deck/hudXp），
// 于是"deck 连答对两次却一直 votes:0"查不动 —— 是两帧的框对不上，还是压根没投进去？
// 这个探针把模型**真答出来的框**打出来，并同时用「新判据（boxAgree）」和「旧判据（只卡 IoU）」
// 各跑一遍投票，一眼看出差别。以后改提示词/改判据都先跑它，别靠等线上下一轮。
//
// 用法：node tools/probe-region-layout.mjs [截图...]
//   不给参数就取最近 6 张 `*-d*.png`（就是 daemon 每一步决策时真正看过的那些帧）
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const HOME = process.env.HOME || "";
const S = `${HOME}/.workbuddy/skills`;
const layout = await import(`${S}/ego-ui-locate/scripts/layout.mjs`);
const pixels = await import(`${S}/ego-browser-core/scripts/pixels.mjs`);
const vlm = await import(`${S}/ego-vlm-decide/scripts/decide.mjs`);
const { registry, resolveGame } = await import(`${S}/ego-game-registry/scripts/registry.mjs`);

const key = process.env.LOCAL_API_KEY;
if (!key) { console.log("需要 LOCAL_API_KEY（daemon.sh 从 .zshrc 拿的那个）"); process.exit(1); }
const provider = {
  api: process.env.VLM_API || "http://openmac-studio.taila46635.ts.net:3000/v1",
  model: process.env.VLM_MODEL || "qwen2.5vl:3b",
  maxTokens: 512,
  key,
};

const reg = await registry();
const { def } = resolveGame(reg, "florr.io");
const SPECS = layout.regionSpecsFromDef(def);
console.log(`区域规格 ${SPECS.length} 个：${SPECS.map((s) => s.name).join(", ")}`);

const dir = `${HOME}/.workbuddy/ego-game-runs/florr.io`;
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
const fresh = () => new layout.LayoutTracker({ need: 2 }).register(SPECS);
const old = () => new layout.LayoutTracker({ need: 2, iou: 0.75, contain: 0 }).register(SPECS);
const tn = fresh(), to = old();

const fmt = (b) => (b ? `[${b.map((v) => v.toFixed(3)).join(", ")}]` : "null");

for (const f of shots) {
  const buf = fs.readFileSync(f);
  const img = pixels.decodePng(buf);
  const b64 = buf.toString("base64");
  const t0 = Date.now();
  let r;
  try {
    r = await layout.proposeLayout(vlm, provider, b64, SPECS, img, { callOpts: { timeoutMs: 90000 } });
  } catch (e) {
    console.log(`✗ ${path.basename(f)}  调用失败：${String(e.message || e).slice(0, 120)}\n`);
    continue;
  }
  console.log(`· ${path.basename(f)}  (${Date.now() - t0}ms, viewport ${img.width}x${img.height})`);
  console.log(`  ok=${r.ok}  got=[${Object.keys(r.regions).join(",")}]  ` +
    `rejected=${JSON.stringify(r.rejected)}  unknown=${JSON.stringify(r.unknown)}`);
  for (const [name, box] of Object.entries(r.regions)) {
    const a = tn.observe(name, box), b = to.observe(name, box);
    console.log(`    ${name.padEnd(6)} ${fmt(box)}   新:${a.votes}票${a.promoted ? " 通过" : ""}` +
      `   旧:${b.votes}票${b.promoted ? " 通过" : ""}`);
  }
  if (!r.ok) console.log(`  原话：${JSON.stringify(String(r.text ?? "").slice(0, 180))}`);
  console.log("");
}

console.log("== 汇总 ==");
for (const s of SPECS) {
  const n = tn.snapshot().regions[s.name], o = to.snapshot().regions[s.name];
  console.log(`  ${s.name.padEnd(6)} 新判据 source=${n.source} votes=${n.votes} box=${fmt(tn.boxOf(s.name))}`);
  console.log(`  ${"".padEnd(6)} 旧判据 source=${o.source} votes=${o.votes}（只卡 IoU）`);
}
