// ego-game-daemon / test-loadout-live.mjs —— 配装（换卡）链路的**半真机**预演。
//
// 为什么还要单独跑一次：test-loadout.mjs 用的是**假 VLM**（答案写死），它证明的是
// "流程对了"，证明不了"真模型在真游戏画面上认得出卡"。而配装的成败恰恰全在第二步：
// 认错卡 = 拖错卡 = 把玩家的卡顶掉，不可回滚。
//
// 所以这里换成：真注册表 def + 真机背包截图 + 真 VLM，只把鼠标/拖拽换成假的（只记账不执行），
// 并以 dryRun 运行 —— **一格都不动**，只回答"真模型能不能认出卡、会算出什么方案"。
//
// 用法：node test-loadout-live.mjs [背包截图.png]
//   不给参数就用 ~/.workbuddy/ego-game-runs/florr.io/ 下最近一张 *ui-loadout*.png
//
// 注意：cachePath 指向临时目录。真机学到的坐标缓存是**共享**的，
// 若拿历史截图去跑还写进真缓存，会把过时的坐标灌给正在挂机的 daemon。
//
// ⚠️ 判定会抖：它每一步都问**真 VLM**，而 VLM 走的是和挂机同一个本地网关
//    （router 的 maxConcurrency 只有 2）。挂机在跑的时候两边抢模型，第一条断言
//    「扫到了背包画面」会间歇性变红，报的却是 `背包没打开（点击没生效，重试一次仍未开）`
//    —— 看着像流程坏了，其实是**模型这一问没答对/被挤掉**。
//    实测（2026-09-20，同一份代码、同一张截图连跑两次）：第 1 次 2 passed / 2 failed，
//    第 2 次全绿。所以**要一个可信的结论就先 stop-daemon.sh 再跑**；
//    挂了挂机时它红不代表回归。

const SELF = decodeURIComponent(import.meta.url.replace(/^file:\/\//, ""));
const SCRIPTS_DIR = SELF.slice(0, SELF.lastIndexOf("/"));
const SKILL_DIR = SCRIPTS_DIR.slice(0, SCRIPTS_DIR.lastIndexOf("/"));
const SKILLS_ROOT = SKILL_DIR.slice(0, SKILL_DIR.lastIndexOf("/"));
const HOME = process.env.HOME || "";
const EGO_RUNS_DIR_SELF = process.env.EGO_RUNS_DIR || (process.env.HOME || "") + "/.workbuddy/ego-game-runs";

const fs = await import("node:fs/promises");
const os = await import("node:os");
const path = await import("node:path");

const { registry, resolveGame } = await import(`${SKILLS_ROOT}/ego-game-registry/scripts/registry.mjs`);
const vlm = await import(`${SKILLS_ROOT}/ego-vlm-decide/scripts/decide.mjs`);
const { autoEquip } = await import("./loadout.mjs");

let pass = 0, fail = 0;
const check = (cond, label, detail = "") => {
  if (cond) { pass++; console.log(`  ✓ ${label}`); }
  else { fail++; console.log(`  ✗ ${label}  ${detail}`); }
};

// ---- 截图：优先命令行给，否则取最近一张历史背包截图 ----
async function pickShot() {
  if (process.argv[2]) return process.argv[2];
  const dir = `${EGO_RUNS_DIR_SELF}/florr.io`;
  const all = (await fs.readdir(dir).catch(() => [])).filter((f) => /ui-loadout.*\.png$/.test(f));
  if (!all.length) throw new Error(`没找到背包截图，请手动指定：node test-loadout-live.mjs <图.png>`);
  all.sort();
  return path.join(dir, all[all.length - 1]);
}

const shotPath = await pickShot();
const reg = await registry();
const { key, def } = resolveGame(reg, "florr.io");
console.log(`游戏: ${key}`);
console.log(`截图: ${shotPath}\n`);

const provider = {
  api: process.env.VLM_API || "http://openmac-studio.taila46635.ts.net:3000/v1",
  model: process.env.VLM_MODEL || "qwen3.5-122b",
  maxTokens: 200,
  key: process.env.LOCAL_API_KEY,
};
// 真 VLM：只把 call / extractJson 透传，保持和 talents.mjs、loadout.mjs 期望的接口一致
const realVlm = {
  call: (p, b64, prompt) => vlm.call(p, b64, prompt),
  extractJson: (t) => vlm.extractJson(t),
};

// ---- 假 page / core：动作只记账，绝不执行 ----
const seen = { clicks: [], drags: [], keys: [] };
const fakeCore = {
  shot: async () => ({ screenshot: shotPath }),
  clickAt: async (_page, fx, fy, label) => { seen.clicks.push({ fx, fy, label }); },
  dragAt: async (_page, from, to) => { seen.drags.push({ from, to }); return [from, to]; },
  dragEquipFast: async (_page, from, to) => { seen.drags.push({ from, to }); return [from, to]; },
  holdAt: async (_page, fx, fy, ms, label) => { seen.clicks.push({ fx, fy, label: label || "hold" }); },
};
const fakePage = {
  waitForTimeout: async () => {},
  keyboard: { press: async (k) => { seen.keys.push(k); } },
  mouse: { move: async () => {}, down: async () => {}, up: async () => {}, click: async () => {} },
};

// 关键：坐标缓存写到临时目录，别污染真机共享缓存
const tmpCache = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "loadout-live-")), "ui-cache.json");

// LOADOUT_DIAG=1 时多跑一遍"只看背包面板"的诊断：autoEquip 只汇报计数，
// 但"背包里到底认出几个格子"才是这功能的地基 —— 这里把区域和各格坐标直接打出来。
if (process.env.LOADOUT_DIAG === "1") {
  const tales = await import("./talents.mjs");
  console.log("[0] 诊断：背包面板与格子识别");
  const bp = await tales.readBackpack(fakePage, def, fakeCore, {
    key, vlm: realVlm, provider, cachePath: tmpCache, maxScan: 12,
  });
  console.log("  opened    :", bp.opened, "openSource:", bp.openSource, "how:", bp.how);
  console.log("  区域      :", JSON.stringify(bp.region));
  console.log("  格子数    :", bp.slots?.length ?? 0, bp.reason ? `reason=${bp.reason}` : "");
  for (const s of (bp.slots || []).slice(0, 12)) {
    console.log(`    · cx=${Math.round(s.cx)} cy=${Math.round(s.cy)}  rel=[${s.rel[0].toFixed(3)}, ${s.rel[1].toFixed(3)}]`);
  }
  console.log("");
}

console.log("[1] 真模型 + 真背包截图，dryRun 预演（一格都不动）");
const t0 = Date.now();
const eq = await autoEquip(fakePage, def, fakeCore, {
  key, vlm: realVlm, provider, cachePath: tmpCache, dryRun: true,
});
console.log(`  耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s\n`);

console.log("[2] 结果");
console.log("  reason    :", eq.reason);
console.log("  attempted :", eq.attempted, " scanned:", eq.scanned);
console.log("  背包打开  :", eq.openSource || "(没打开)");
console.log("  槽位来源  :", eq.slotSource || "(没找到)");
console.log("  现役方案  :", JSON.stringify(eq.plan));
console.log("  待改      :", eq.changes?.length ?? 0, "项 → picks", eq.picks?.length ?? 0);
for (const p of eq.picks || []) {
  console.log(`    · 背包#${p.from} 「${p.name}」-> 槽位#${p.to + 1}  ${p.reason}${p.replaced ? `（换下 ${p.replaced}）` : ""}`);
}
console.log("  log       :");
for (const l of eq.log || []) console.log("    -", l);
if (eq.skipped?.length) {
  console.log("  被安全闸挡下:", eq.skipped.length, "项");
  for (const s of eq.skipped.slice(0, 5)) console.log(`    · ${JSON.stringify(s)}`);
}
console.log("");

console.log("[3] 断言");
check(eq.attempted === true, "确实尝试了（不是被前置条件跳过）", eq.reason);
check(eq.scanned === true, "扫到了背包画面", eq.reason);
check(seen.drags.length === 0, "dryRun 一次都没拖（玩家的卡绝对安全）", JSON.stringify(seen.drags));
check(
  (eq.log || []).some((l) => /槽位识别 \d+\/\d+/.test(l)),
  "模型认卡环节跑完了",
  JSON.stringify(eq.log)
);
const m = (eq.log || []).join("\n").match(/槽位识别 (\d+)\/(\d+)/);
if (m) check(Number(m[1]) > 0, `认出了至少 1 个卡组槽位（${m[1]}/${m[2]}）`, m[0]);
const bagM = (eq.log || []).join("\n").match(/背包可用花瓣 (\d+)\/(\d+)/);
if (bagM) console.log(`  · 背包可用花瓣 ${bagM[1]}/${bagM[2]}`);

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} passed, ${fail} failed`);
console.log("（这是预演，玩家的卡组没有被改动任何一格）");
process.exit(fail === 0 ? 0 : 1);
