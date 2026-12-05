// live-reenter.mjs —— 手动把整轮的入口流程重走一遍（daemon 已停）。
//
// 目的：分辨「起名页」是**独立的门槛**，还是「连不上服务器」的连带表现。
// 做法：整页重载 → 等加载 → 点「以游客身份游玩」→ 等连接 → 每一步都截图。
// 若重载后能回到带「开始」按钮的标题页，则起名页只是连接失败的副产品；
// 若稳定停在「这朵美丽的小花叫做……」，那它就是必须正面处理的一道门。
//
// 用法：ego-browser nodejs < live-reenter.mjs
const HOME = process.env.HOME || "";
const { SKILLS_DIR } = await import("../lib/ego-paths.mjs");
const S = SKILLS_DIR;
const core = await import(`${S}/ego-browser-core/scripts/core.mjs`);
const { registry, resolveGame } = await import(`${S}/ego-game-registry/scripts/registry.mjs`);

const reg = await registry();
const { key, def } = resolveGame(reg, "florr.io");
const { page } = await core.ensureSpace(key, def, {});

const snap = async (tag) => {
  const s = await core.shot(page, key, tag);
  const alive = await core.probeAlive(page, 3000).catch(() => false);
  console.log(`  [${tag}] alive=${alive}  ${s.screenshot}`);
  return s;
};

console.log("== 0) 现状");
await snap("reenter-0");

console.log("== 1) 整页重载");
await page.reload({ waitUntil: "domcontentloaded" });
await page.waitForTimeout(def.loadMs || 15000);
await snap("reenter-1-after-reload");

console.log("== 2) 点「以游客身份游玩」");
const at = def.entry.find((s) => s.type === "retry")?.steps?.find((s) => s.label === "以游客身份游玩")?.at
  || [0.5, 0.441];
try {
  await core.clickAt(page, at[0], at[1], "以游客身份游玩");
  console.log(`  已点 (${at[0]},${at[1]})`);
} catch (e) {
  console.log(`  点击被挡/失败: ${e.message}`);
}
for (const ms of [8000, 15000, 20000]) {
  await page.waitForTimeout(ms);
  await snap(`reenter-2-${ms / 1000}s`);
}

console.log("== 3) 再点一次「开始」（标题页才有）");
try {
  await core.clickAt(page, def.menuStartAt[0], def.menuStartAt[1], "开始");
} catch (e) {
  console.log(`  点击被挡/失败: ${e.message}`);
}
await page.waitForTimeout(20000);
await snap("reenter-3-after-start");
