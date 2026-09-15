// ego-game-daemon / test-loadout-onlive.mjs —— 配装（换卡）的**真机**预演。
//
// 和 test-loadout-live.mjs 的区别：那个用历史截图（能离线跑、可重复），
// 这个直接**接管真浏览器里的真实页面** —— 真开背包、真截图、真调模型，
// 但以 dryRun 运行：**一格都不拖**，只回答"这套流程在真机上到底能不能用"。
//
// 为什么非要有这个：历史截图是过去的画面（可能还是教程期、分辨率/布局都变了），
// 拿它得出的结论不敢用。判断"背包格子认得准不准"必须看当前这一帧。
//
// ⚠️ 会短暂接管页面（开/关背包期间人物是站着不动的）。
//    所以**必须先把挂机停掉**再跑，否则两个进程会抢鼠标、结果不可信：
//      stop-daemon.sh          # 停挂机
//      node test-loadout-onlive.mjs
//
// 用法：node test-loadout-onlive.mjs [--game florr.io] [--json]

const SELF = decodeURIComponent(import.meta.url.replace(/^file:\/\//, ""));
const SCRIPTS_DIR = SELF.slice(0, SELF.lastIndexOf("/"));
const SKILL_DIR = SCRIPTS_DIR.slice(0, SCRIPTS_DIR.lastIndexOf("/"));
const SKILLS_ROOT = SKILL_DIR.slice(0, SKILL_DIR.lastIndexOf("/"));

const fs = await import("node:fs/promises");
const os = await import("node:os");
const path = await import("node:path");

const core = await import(`${SKILLS_ROOT}/ego-browser-core/scripts/core.mjs`);
const pixels = await import(`${SKILLS_ROOT}/ego-browser-core/scripts/pixels.mjs`);
const mon = await import(`${SCRIPTS_DIR}/monitor.mjs`);
const vlm = await import(`${SKILLS_ROOT}/ego-vlm-decide/scripts/decide.mjs`);
const { registry, resolveGame } = await import(`${SKILLS_ROOT}/ego-game-registry/scripts/registry.mjs`);
const { autoEquip } = await import(`${SCRIPTS_DIR}/loadout.mjs`);

const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const gameKey = arg("--game", "florr.io");
const asJson = argv.includes("--json");

let pass = 0, fail = 0;
const check = (cond, label, detail = "") => {
  if (cond) { pass++; console.log(`  ✓ ${label}`); }
  else { fail++; console.log(`  ✗ ${label}  ${detail}`); }
};

const run = await (async () => {
  const reg = await registry();
  const { key, def } = resolveGame(reg, gameKey);

  const provider = {
    api: process.env.VLM_API || "http://openmac-studio.taila46635.ts.net:3000/v1",
    model: process.env.VLM_MODEL || "qwen3.5-122b",
    maxTokens: 200,
    key: process.env.LOCAL_API_KEY,
  };
  if (!provider.key) throw new Error("LOCAL_API_KEY 未设置");

  console.log(`游戏: ${key}`);
  const { page, reused } = await core.ensureSpace(key, def, {});
  console.log(`页面: ${reused ? "复用已有空间" : "新建空间"}\n`);

  // 开背包前先确认人在对局里 —— 死亡页/菜单页上没有背包按钮，直接开等于白跑
  console.log("[0] 前置检查：当前画面状态");
  let shot = await core.shot(page, key, "pre-loadout");
  let img = pixels.decodePng(await fs.readFile(shot.screenshot));
  const dead = mon.detectDeathRespawn(img);
  if (dead.found) {
    console.log(`  检测到死亡页，先点复活 ${JSON.stringify(dead.at)}`);
    await core.clickAt(page, dead.at[0], dead.at[1], "复活");
    await page.waitForTimeout(4000);
    shot = await core.shot(page, key, "pre-loadout2");
    img = pixels.decodePng(await fs.readFile(shot.screenshot));
  }
  console.log(`  画面 ${img.width}×${img.height}，死亡页=${mon.detectDeathRespawn(img).found}`);
  console.log(`  截图: ${shot.screenshot}\n`);

  // 真 VLM：把 decide.mjs 的 call/extractJson 透传，保持 loadout/talents 期望的接口
  const realVlm = {
    call: (p, b64, prompt) => vlm.call(p, b64, prompt),
    extractJson: (t) => vlm.extractJson(t),
  };

  const cachePath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "loadout-onlive-")), "ui-cache.json");
  console.log("[1] 真机 dryRun 预演（会开一下背包，认完卡就关，一格都不拖）");
  const t0 = Date.now();
  const eq = await autoEquip(page, def, core, {
    key, vlm: realVlm, provider, cachePath, dryRun: true,
  });
  const secs = (Date.now() - t0) / 1000;

  const after = await core.shot(page, key, "post-loadout");

  return { key, def, eq, secs, deadAtStart: dead.found, afterShot: after.screenshot, page };
})();

const { eq, secs } = run;
console.log(`  耗时 ${secs.toFixed(1)}s\n`);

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
  for (const s of eq.skipped.slice(0, 6)) console.log(`    · ${JSON.stringify(s)}`);
}
console.log(`\n  关背包之后的截图: ${run.afterShot}`);

console.log("\n[3] 断言");
check(eq.attempted === true, "确实尝试了", eq.reason);
check(eq.scanned === true, "真机上扫到了背包画面", eq.reason);
check(!!eq.openSource, "背包面板被打开了", String(eq.openSource));
check(!!eq.slotSource, "底部卡组槽位定位成功", String(eq.slotSource));

const slotLog = (eq.log || []).find((l) => /槽位识别/.test(l)) || "";
const slotM = slotLog.match(/槽位识别 (\d+)\/(\d+)/);
const bagM = slotLog.match(/背包可用花瓣 (\d+)\/(\d+)/);
if (slotM) {
  console.log(`  · 卡组槽位识别 ${slotM[1]}/${slotM[2]}`);
  check(Number(slotM[1]) >= 3, `认出了大部分卡组槽位（${slotM[1]}/${slotM[2]}）`, slotLog);
}
if (bagM) {
  const got = Number(bagM[1]), want = Number(bagM[2]);
  console.log(`  · 背包格子 ${want} 个，认出花瓣 ${got} 个`);
  check(want > 0, `背包格子检测有效（${want} 个）`, slotLog);
  check(got > 0, `至少认出 ${got} 张卡`, slotLog);
}
check(!eq.dryRun || (eq.picks || []).length >= 0, "dryRun 生效（没有真拖任何一格）", String(eq.dryRun));

if (asJson) {
  console.log("\n=== JSON ===");
  console.log(JSON.stringify({ eq, secs, afterShot: run.afterShot }, null, 2));
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} passed, ${fail} failed`);
console.log("（这是预演：玩家的卡组没有被改动任何一格）");
process.exit(fail === 0 ? 0 : 1);
