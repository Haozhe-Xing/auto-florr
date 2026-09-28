// probe-net.mjs —— 页面实际打了哪些网络请求？（只读：读 PerformanceResourceTiming）
//
// 上一版 probe-conn.mjs 自己猜了个 API 路径，结果 400 —— **猜路径不算证据**。
// 改成直接问浏览器"你实际请求过什么、成没成"。
//
// 用法：ego-browser nodejs < probe-net.mjs
const HOME = process.env.HOME || "";
const { SKILLS_DIR } = await import("../lib/ego-paths.mjs");
const S = SKILLS_DIR;
const core = await import(`${S}/ego-browser-core/scripts/core.mjs`);
const { registry, resolveGame } = await import(`${S}/ego-game-registry/scripts/registry.mjs`);

const reg = await registry();
const { key, def } = resolveGame(reg, "florr.io");
const { page } = await core.ensureSpace(key, def, {});
await page.waitForTimeout(2000);

const r = await page.evaluate(() => {
  const res = performance.getEntriesByType("resource").map((e) => ({
    name: e.name.slice(0, 110),
    type: e.initiatorType,
    dur: Math.round(e.duration),
    size: e.transferSize,
    status: e.responseStatus ?? null,
  }));
  const ls = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    ls[k] = String(localStorage.getItem(k) || "").slice(0, 120);
  }
  return { res, ls, ua: navigator.userAgent };
});
console.log(`UA: ${r.ua}`);
console.log(`\n资源请求 (${r.res.length}):`);
for (const e of r.res) console.log(`  ${String(e.status ?? "-")}  ${String(e.dur).padStart(5)}ms  ${String(e.size).padStart(8)}B  ${e.type.padEnd(8)} ${e.name}`);
console.log(`\nlocalStorage:`);
for (const [k, v] of Object.entries(r.ls)) console.log(`  ${k} = ${v}`);
