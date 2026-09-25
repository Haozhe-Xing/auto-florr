// ego-vlm-decide / probe-pool.mjs —— 模型池体检（**纯离线，不发网络、不写文件**）。
//
// 回答三个每次调模型配置都会重新问一遍的问题：
//   ① 池里**实际**有哪些模型？各自的 maxConcurrency / weight / timeout 是多少？
//   ② 这些旋钮里**哪些是死的**（改了不生效）？—— 别再把时间花在死旋钮上。
//   ③ 池里有两个模型时，**哪些 mode 真的会把请求分流到两个模型上**？（"并行"到底成不成立）
//
// 用法：
//   node probe-pool.mjs                 # 真实池 + 分流实验，都跑
//   node probe-pool.mjs --cfg <path>    # 指定 providers.json（默认优先 dsh 那份）
//   node probe-pool.mjs --dump          # 只看真实池
//   node probe-pool.mjs --spread        # 只跑分流实验
//
// 设计：所有"调度器行为"的验证都用**假 task**（setTimeout），所以不依赖网关、可以随时跑，
// 也不会干扰正在挂机的实例（不占用 VLM 网关的并发额度）。

import { readFile } from "node:fs/promises";
import path from "node:path";

const HOME = process.env.HOME || "";
const SELF_DIR = path.dirname(new URL(import.meta.url).pathname);
const SKILL_DIR = path.dirname(SELF_DIR);

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };

// 调度器真值优先取 dsh 那份；取不到就退回本技能自带的（和 router-bridge 同一套优先级）
async function loadRouter() {
  for (const p of [`${HOME}/.dsh/skills/auto-model/scripts/router.mjs`, `${SELF_DIR}/router.mjs`]) {
    try { return { mod: await import(p), path: p }; } catch { /* 下一个 */ }
  }
  return null;
}
async function loadCfg() {
  const explicit = val("--cfg");
  const cands = explicit ? [explicit] : [
    `${HOME}/.dsh/skills/auto-model/providers.json`,
    path.join(SKILL_DIR, "providers.json"),
  ];
  for (const p of cands) {
    try { return { cfg: JSON.parse(await readFile(p, "utf8")), path: p }; } catch { /* 下一个 */ }
  }
  return null;
}

const sleep = (ms) => new Promise((s) => setTimeout(s, ms));

const r = await loadRouter();
if (!r) { console.error("找不到 router.mjs（dsh 与本技能目录都没有）"); process.exit(1); }
const { expandPool, createRouter } = r.mod;

// ── ① 真实池 ────────────────────────────────────────────────────────────────
if (!has("--spread")) {
  const c = await loadCfg();
  if (!c) { console.error("找不到 providers.json"); process.exit(1); }
  console.log(`router.mjs : ${r.path}`);
  console.log(`providers  : ${c.path}`);
  const pool = expandPool(c.cfg);
  console.log(`\n池里 ${pool.length} 个模型：`);
  for (const e of pool) {
    console.log(`  ${e.key}`);
    console.log(`    model=${e.model}  weight=${e.weight}  maxConcurrency=${e.maxConcurrency}  timeoutMs=${e.timeoutMs}`);
  }
  const rt = c.cfg.router || {};
  console.log(`\nrouter: mode=${rt.mode ?? "(缺省→代码兜底 balanced)"}  attempts=${rt.attempts ?? 3}  cooldownMs=${rt.cooldownMs ?? 15000}`);
  if (pool.length < 2) {
    console.log(`\n⚠️ 池里只有 ${pool.length} 个模型 → **不存在"两模型并行"这回事**；`);
    console.log("   attempts 也只能重试同一个模型（换不了模型），失败切换形同虚设。");
  }
}

// ── ② 分流实验（假 task，离线）────────────────────────────────────────────
if (!has("--dump")) {
  console.log("\n=== 分流实验：池里给两个模型时，哪些 mode 真的会分流 ===");
  const mk = (mode) => ({
    providers: { x: { api: "http://127.0.0.1:1/v1", models: [
      { name: "strong-slow", maxConcurrency: 1, weight: 9 },
      { name: "weak-fast", maxConcurrency: 1, weight: 1 },
    ] } },
    router: { mode, attempts: 2 },
  });
  const lat = (e) => (e.model === "strong-slow" ? 120 : 20);

  for (const mode of ["quality", "balanced", "speed"]) {
    const router = createRouter(mk(mode));
    // 同一调度器先顺序热身：让被选中的模型有 EWMA（= 线上跑了一会儿之后的状态）
    for (let i = 0; i < 4; i++) await router.run(async (e) => { await sleep(lat(e)); return 1; });
    // 再并发 3 打 6 个请求
    const got = [];
    await router.map([1, 2, 3, 4, 5, 6], async (i, e) => {
      await sleep(lat(e)); got.push(e.model); return e.model;
    }, { concurrency: 3 });
    const used = new Set(got);
    console.log(`  mode=${mode.padEnd(9)} 并发落点=${JSON.stringify(got)} → ${used.size > 1 ? "两个模型都用到（并行成立）" : "只用了 1 个（另一个闲置）"}`);
  }

  // ⚠️ 上面那组是 maxConcurrency=1，首选模型一击就满，所以三种 mode 都"看起来会分流"。
  //    真正决定"会不会分流"的是**首选模型什么时候打满**。把上限调大再看一遍才有判断价值。
  console.log("\n=== 对照：把 maxConcurrency 调到 2（≈线上 qwen2.5vl:3b 的实际值），并发 2 ===");
  for (const mode of ["quality", "balanced", "speed"]) {
    const router = createRouter({
      providers: { x: { api: "http://127.0.0.1:1/v1", models: [
        { name: "strong-slow", maxConcurrency: 2, weight: 9 },
        { name: "weak-fast", maxConcurrency: 2, weight: 1 },
      ] } },
      router: { mode, attempts: 2 },
    });
    for (let i = 0; i < 3; i++) await router.run(async (e) => { await sleep(lat(e)); return 1; }); // 热身
    const got2 = [];
    await router.map([1, 2], async (i, e) => {
      await sleep(lat(e)); got2.push(e.model); return e.model;
    }, { concurrency: 2 });
    const par = new Set(got2).size > 1;
    console.log(`  mode=${mode.padEnd(9)} 并发2落点=${JSON.stringify(got2)} → ${par ? "两个模型并行" : "两个请求落在同一个模型上（没有并行）"}`);
  }
  console.log("  → 结论：第二个模型是【溢出/备胎】，不是【自动分工】。首选模型没打满就不会分流；");
  console.log("     想让两个模型真的分工，只能把首选的上限压小，或把 mode 改成 balanced。");

  // 未采样模型会不会被 speed 永久雪藏（加第二个模型时最容易踩）
  console.log("\n=== speed 模式会不会把「从未被采样过」的模型永久雪藏 ===");
  const router = createRouter({
    providers: { x: { api: "http://127.0.0.1:1/v1", models: [
      { name: "A", maxConcurrency: 4, weight: 1 },
      { name: "B", maxConcurrency: 4, weight: 1 },
    ] } },
    router: { mode: "speed" },
  });
  const seen = [];
  for (let i = 0; i < 6; i++) {
    await router.run(async (e) => { seen.push(e.model); await sleep(10); return 1; });
  }
  const st = router.stats();
  const b = st.find((s) => s.model === "B");
  console.log(`  6 次顺序请求落点=${JSON.stringify(seen)}   A.ewma=${st.find((s) => s.model === "A").ewmaMs}  B.ewma=${b.ewmaMs}`);
  console.log(`  ${seen.every((x) => x === "A")
    ? "→ ⚠️ B 一次没用到：ewma=null 在排序里当 Infinity（=无限慢），首选模型没打满就永远轮不到它"
    : "→ B 被用到了"}`);

  // 死旋钮：改了不生效的那种
  console.log("\n=== 哪些限流旋钮是死的 ===");
  const p = { providers: { x: { api: "http://127.0.0.1:1/v1", models: ["m"] } } };
  // 每行都写「期望值」：这样"默认基线"不会被误判成"不生效"
  const cases = [
    ["默认（基线）", expandPool(p)[0].maxConcurrency, 2],
    ["models[i].maxConcurrency=9", expandPool({ providers: { x: { api: "http://127.0.0.1:1/v1", models: [{ name: "m", maxConcurrency: 9 }] } } })[0].maxConcurrency, 9],
    ["provider 级 maxConcurrency=9", expandPool({ providers: { x: { api: "http://127.0.0.1:1/v1", maxConcurrency: 9, models: ["m"] } } })[0].maxConcurrency, 9],
    ["opts.maxConcurrency=9（= CLI --concurrency）", createRouter(p, { maxConcurrency: 9 }).pool[0].maxConcurrency, 9],
    ["router.maxConcurrency=9", createRouter({ ...p, router: { maxConcurrency: 9 } }).pool[0].maxConcurrency, 9],
  ];
  for (const [name, v, want] of cases) {
    console.log(`  ${name.padEnd(42)} → ${v}   ${v === want ? (want === 2 ? "（基线，符合预期）" : "✅生效") : "❌不生效"}`);
  }
  console.log("  结论：只有前两处有效。maxConcurrency 是**单模型**上限，全局上限=各模型之和。");
}

// ── ③ 谁还在抢同一个网关（429 的真实来源）─────────────────────────────────
// 为什么必须看：本层的 maxConcurrency 只管自己。别的 dsh 插件各自硬编码一个模型、
// 互不知道对方在跑，跨消费者没有共享并发预算 —— 网关被打爆时，光调本层是治不了的。
if (!has("--dump") || has("--consumers")) {
  const cfgPath = `${HOME}/.dsh/profiles/web/cordis.patch.yml`;
  let text = null;
  for (const p of [cfgPath, `${HOME}/.dsh/cordis.patch.yml`]) {
    try { text = await readFile(p, "utf8"); break } catch { /* 下一个 */ }
  }
  console.log("\n=== 同一个网关还有谁在调模型（跨插件没有共享并发预算）===");
  if (!text) {
    console.log(`  读不到 ${cfgPath}，跳过`);
  } else {
    const rows = [];
    let cur = null;
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.replace(/#.*$/, "").trimEnd();
      const idm = /^-\s+id:\s*['"]?([^'"\s]+)/.exec(line);
      if (idm) { cur = { id: idm[1], models: [], api: [] }; rows.push(cur); continue }
      if (!cur) continue;
      const mm = /^\s*model:\s*['"]?([^'"\s]+)/.exec(line);
      if (mm) cur.models.push(mm[1]);
      const am = /^\s*(?:baseURL|baseUrl|endpoint):\s*['"]?([^'"\s]+)/.exec(line);
      if (am) cur.api.push(am[1]);
    }
    const interesting = rows.filter((r) => r.models.length);
    if (!interesting.length) {
      console.log("  profile 里没有解析到 model 配置");
    } else {
      for (const r of interesting) {
        const api = [...new Set(r.api)].join(", ") || "(用默认端点)";
        console.log(`  ${r.id}`);
        console.log(`    models: ${[...new Set(r.models)].join(", ")}`);
        console.log(`    api   : ${api}`);
      }
      console.log("\n  ⚠️ 上表里凡是模型名不同、或端点相同的，都会和本层**抢同一个模型服务器**。");
      console.log("     要根治 429 得让所有消费者走同一个队列，或停掉重的几个 —— 光调本层池没用。");
    }
  }
}
