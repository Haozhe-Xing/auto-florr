// test-daemon.mjs —— 守护进程里**不碰浏览器**的那部分逻辑的回归测试。
//
// 目前只盯一件事：**历史 stats.json 的字段迁移**。
// 真机踩到过：老条目没有 `petalChanges` 字段，于是第一次卡组变化时
// `gameStats.petalChanges.push(...)` 抛 TypeError，把那条 petal_change 事件整个吞掉
// （日志里只剩一条 hud_error）。这条路径不依赖浏览器，所以可以进测试。
//
// 用法： node test-daemon.mjs
const S = "/Users/claw/.workbuddy/skills";
const { normalizeGameStats } = await import(`${S}/ego-game-daemon/scripts/daemon.mjs`);

let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}  ${extra}`); }
};

console.log("== 空条目 ==");
{
  const g = normalizeGameStats({});
  const need = ["runs", "playMs", "steps", "deaths", "respawns", "restarts", "antiIdle", "afkSeen", "afkSolved", "petalChanges"];
  ok(need.every((k) => typeof g.totals[k] === "number"), "totals 十个键都补成数字", JSON.stringify(g.totals));
  ok(Array.isArray(g.petalChanges) && g.petalChanges.length === 0, "petalChanges 补成空数组");
  ok(Array.isArray(g.levelUps) && Array.isArray(g.runs), "levelUps / runs 补成空数组");
  ok(g.petals === null, "petals 补成 null");
  ok(g.best && "level" in g.best, "best 补成 {level}");
}

console.log("== 历史值不能被覆盖 ==");
{
  const g = normalizeGameStats({
    totals: { runs: 17, playMs: 1234, afkSeen: 3 },
    best: { level: 7 },
    levelUps: [{ from: 1, to: 2 }],
    deathCauses: { 蜜蜂: 7 },
    runs: [{ runId: "x" }],
  });
  ok(g.totals.runs === 17 && g.totals.playMs === 1234 && g.totals.afkSeen === 3,
    "已有的累计值原样保留", JSON.stringify(g.totals));
  ok(g.totals.petalChanges === 0, "缺的键补 0，不动已有的");
  ok(g.best.level === 7 && g.levelUps.length === 1, "best / levelUps 保留");
  ok(g.deathCauses.蜜蜂 === 7 && g.runs.length === 1, "deathCauses / runs 保留");
}

console.log("== 脏值要兜住 ==");
{
  const g = normalizeGameStats({ totals: null, petalChanges: "坏了", levelUps: {}, runs: 0, deathCauses: null });
  ok(g.totals.runs === 0 && g.totals.petalChanges === 0, "totals=null 也能补全");
  ok(Array.isArray(g.petalChanges) && g.petalChanges.length === 0, "非数组的 petalChanges 被换成空数组");
  ok(Array.isArray(g.levelUps) && Array.isArray(g.runs), "非数组的 levelUps / runs 被换成空数组");
  ok(g.deathCauses && typeof g.deathCauses === "object", "deathCauses=null 被换成对象");
}

console.log("== 复现真机那次崩溃：老条目上直接 push ==");
{
  // 模拟"上一版写下的 stats.json 条目"——没有任何新字段
  const legacy = { createdAt: "2026-09-14T00:00:00Z", totals: { runs: 5 }, best: { level: 4 }, deathCauses: {}, levelUps: [], runs: [] };
  let threw = null;
  try {
    legacy.petalChanges.push({ at: "x" });       // 未迁移 → 应当抛（证明漏迁移确实是致命的）
  } catch (e) { threw = e; }
  ok(threw !== null, "未迁移时 push 确实会抛（说明这个迁移是必需的）", String(threw));

  const g = normalizeGameStats(legacy);
  let threw2 = null;
  try { g.petalChanges.push({ at: "x" }); } catch (e) { threw2 = e; }
  ok(threw2 === null && g.petalChanges.length === 1, "迁移之后 push 正常");
  ok(g.totals.runs === 5, "迁移没有破坏已有的 totals.runs");
}

// ─────────────────────── 挂死自愈的"接线"（源码级，不跑浏览器）
// 这两条都是真机/改代码时踩出来的，而且是**静默**的：
//   a) `hungProbeMs` 用了却没声明 → 整轮直接 ReferenceError 挂掉（我改这轮时真丢了声明）
//   b) 新加的 cfg 键忘了在 daemon.sh 里透传 → daemon.mjs 的默认值被 shell 侧盖掉，
//      表现成"改了代码在生产上完全不生效"（daemon.sh 里专门写了这条约定）
console.log("\n== 挂死自愈的接线 ==");
{
  const { readFileSync } = await import("node:fs");
  const dm = readFileSync(`${S}/ego-game-daemon/scripts/daemon.mjs`, "utf8");
  const ds = readFileSync(`${S}/ego-game-daemon/scripts/daemon.sh`, "utf8");

  ok(/const\s+hungProbeMs\s*=/.test(dm), "daemon.mjs 声明了 hungProbeMs（丢了它 = 整轮 ReferenceError）");
  ok(/\b(?:let|const|var)\s+hungStreak\s*=/.test(dm), "daemon.mjs 声明了 hungStreak（退避计数）");
  ok(/core\.probeAlive\(\s*page\s*,\s*hungProbeMs\s*\)/.test(dm),
    "挂死分支用 probeAlive + hungProbeMs 探测（不是靠模型连判 loading）");
  ok(/page_hung/.test(dm) && /page_hung_backoff/.test(dm), "挂了会发 page_hung / page_hung_backoff 事件");
  ok(/recordRestart\([\s\S]{0,120}page_hung/.test(dm), "挂死恢复会记进知识库（下次少走弯路）");

  ok(/hungProbeMs\s*:/.test(ds), "daemon.sh 透传了 hungProbeMs（否则默认值被 shell 盖掉）");
  // 这条约定适用于所有新键：既然后面注释这么写，就得有测试盯着
  ok(/cfg\.hungProbeMs/.test(dm) && !/cfg\.hungProbeMs\s*\?\?/.test(dm),
    "hungProbeMs 用 `Number(...) > 0` 兜底（shell 缺省传 0，`??` 会把 0 当成合法值）");

  // 入口重放必须**统一走 replayEntry**（永不冒泡）。
  // 踩过：4 处重启路径里直接 `core.runSteps(page, def.entry)`，而 entry 带 retry+probe，
  // 页面挂着时末次重试会抛 → 冒泡成 step_error → 连撞 8 次以 step_error_cap **判死整轮**。
  const entryCalls = (dm.match(/core\.runSteps\(page,\s*def\.entry/g) || []).length;
  const replayCalls = (dm.match(/await\s+replayEntry\(/g) || []).length;
  ok(entryCalls === 1, "入口重放只有一处直接调 runSteps（即 replayEntry 内部）", `实际 ${entryCalls} 处`);
  ok(replayCalls >= 4, "4 条重启路径都走 replayEntry（挂死/loading/死亡/菜单）", `实际 ${replayCalls} 处`);
  ok(/entry_error/.test(dm) && /hung:\s*!!err\?\.hung/.test(dm),
    "replayEntry 失败会记 entry_error 并带上 hung 标记（区分挂死与配置错）");
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
