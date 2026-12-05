// live-login-fix.mjs —— 在真机上跑一遍新加的「起名页」分支。
//
// 这是本轮修复的**唯一验收方式**：起名页是 canvas 画的，离线只能验几何；
// 能不能真的把名字填进去、点「确定」后页面是否真的往前走，只有真机说了算。
//
// 用法：ego-browser nodejs < live-login-fix.mjs
const HOME = process.env.HOME || "";
const { SKILLS_DIR } = await import("../lib/ego-paths.mjs");
const S = SKILLS_DIR;
const core = await import(`${S}/ego-browser-core/scripts/core.mjs`);
const { registry, resolveGame } = await import(`${S}/ego-game-registry/scripts/registry.mjs`);

const reg = await registry();
const { key, def } = resolveGame(reg, "florr.io");
const { page } = await core.ensureSpace(key, def, {});
await page.waitForTimeout(1500);

console.log("== 调 core.loginIfAsked（daemon 在起名页上会走的就是这一步）==");
console.log(`   配置: name=${def.login.name}  attempts=${def.login.attempts}  `
  + `fieldAt=${JSON.stringify(def.login.fieldAt)}  submitAt=${JSON.stringify(def.login.submitAt)}`);
const t0 = Date.now();
const r = await core.loginIfAsked(page, def.login, { key });
console.log(`   耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
console.log(`   结果 ${JSON.stringify(r)}`);

const s = await core.shot(page, key, "login-after");
console.log(`\n事后截图 ${s.screenshot}`);
console.log(`主线程: ${(await core.probeAlive(page, 3000)) ? "活着" : "挂死"}`);

// 直接看页面 DOM 的提示文本 —— 起名页 body 是空的，标题页/对局中才会有别的东西
const txt = await page.evaluate(() => (document.body.innerText || "").replace(/\s+/g, " ").trim().slice(0, 120));
console.log(`body 文本: "${txt}"`);
