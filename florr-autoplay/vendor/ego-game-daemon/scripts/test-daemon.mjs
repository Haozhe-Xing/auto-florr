// test-daemon.mjs —— 守护进程里**不碰浏览器**的那部分逻辑的回归测试。
//
// 目前只盯一件事：**历史 stats.json 的字段迁移**。
// 真机踩到过：老条目没有 `petalChanges` 字段，于是第一次卡组变化时
// `gameStats.petalChanges.push(...)` 抛 TypeError，把那条 petal_change 事件整个吞掉
// （日志里只剩一条 hud_error）。这条路径不依赖浏览器，所以可以进测试。
//
// 用法： node test-daemon.mjs
// 技能根（<…>/skills）：相对本文件推导，不绑死 ~/.workbuddy/skills（那样一搬家就全瞎）。
// 真要换根，用 SKILLS_ROOT 环境变量覆盖。
const S = process.env.SKILLS_ROOT || new URL("../../", import.meta.url).pathname.replace(/\/$/, "");
const { normalizeGameStats, isFreshLife, classifyPanel, rlKnobs } = await import(`${S}/ego-game-daemon/scripts/daemon.mjs`);
const pixels = await import(`${S}/ego-browser-core/scripts/pixels.mjs`);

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

// ─────────────────────── 整页重载的限流闸门（纯逻辑，时钟可注入）
// 玩家原话：**"三个服务器都繁忙（只能等待），不用反复刷新"**。
// 这条要求是有代价的：老逻辑是"连着 12 步判成 loading 就整页重来"，而三个节点因为
// 证书链只有一截（ERR_CERT_AUTHORITY_INVALID → WS 1006）谁都进不去时，重来一万次也一样。
// 一夜实测：7 轮刷了 **35 次**页面、进局 **0** 次 —— 刷新不但没用，还把日志刷满 restart，
// 把真正的原因（证书）埋掉。所以所有"整页重来"统一收口到 reload-gate，退避封顶。
console.log("\n== 重载闸门：单元行为 ==");
{
  const { ReloadGate, loadingKickoffMs } = await import(`${S}/ego-game-daemon/scripts/reload-gate.mjs`);

  let now = 1_000_000;
  const gate = new ReloadGate({ firstDelayMs: 300000, maxDelayMs: 3600000, clock: () => now });

  ok(gate.check().allowed, "第一次请求直接放行（页面真挂了时不该被拖延）");
  ok(gate.check().allowed, "check() 不改变状态（只读，可以反复问）");
  ok(gate.recordUse() === 300000, "第一次用掉后，下一个窗口 = firstDelay");
  ok(!gate.check().allowed, "紧接着再请求 → 拦下");
  ok(gate.check().waitMs === 300000, "拦下时给出还要等多久（调用方据此等待）");

  now += 299999;
  ok(!gate.check().allowed, "差 1ms 也不放行");
  now += 1;
  ok(gate.check().allowed, "等到点即放行");

  const delays = [];
  for (let k = 0; k < 9; k++) delays.push(gate.recordUse());
  ok(
    JSON.stringify(delays.slice(0, 6)) === JSON.stringify([600000, 1200000, 2400000, 3600000, 3600000, 3600000]),
    "退避翻倍并封顶在 maxDelay（5→10→20→40→60→60 分钟）",
    JSON.stringify(delays),
  );
  ok(delays.every((d) => d <= 3600000), "任何一次都不会超过封顶值");
  const st = gate.stats();
  ok(st.used === 10 && st.lastDelayMs === 3600000, "stats() 汇报已用次数与当前退避", JSON.stringify(st));

  const before = st.used;
  ok(gate.reset() === before && gate.check().allowed, "回到对局后 reset()：退避清空，下一刷立刻可用");
  ok(gate.stats().used === 0 && gate.stats().nextInMs === 0, "reset 之后计数与倒计时都归零");

  // 脏入参**不能**把闸门变成"永不限流"（那等于把这道防线整个拆掉，而且是静默的）
  const bad = new ReloadGate({ firstDelayMs: -5, maxDelayMs: NaN });
  ok(bad.check().allowed, "脏入参不影响「还没用过就放行」");
  const badDelay = bad.recordUse();
  ok(badDelay > 0 && !bad.check().allowed,
    "脏入参退回默认间隔，而不是退化成 0（0 = 不限流）", String(badDelay));
  const badMax = new ReloadGate({ firstDelayMs: 300000, maxDelayMs: 1 });
  ok(badMax.maxDelayMs === 300000 && badMax.recordUse() === 300000,
    "maxDelay < firstDelay 时被抬到 firstDelay（否则第一次就突破封顶）", String(badMax.maxDelayMs));

  ok(loadingKickoffMs({ loadingRestartAfter: 12, loadingWaitMs: 45000 }) === 540000,
    "耐心 = loadingRestartAfter × loadingWaitMs（12 × 45s = 9 分钟）");
  ok(loadingKickoffMs({ loadingRestartAfter: 0, loadingWaitMs: 45000 }) === 0,
    "restartAfter=0 → 耐心 0（立刻可以申请重载，但仍要过闸门）");
  ok(loadingKickoffMs({}) > 0 && loadingKickoffMs({ loadingRestartAfter: null, loadingWaitMs: null }) > 0,
    "缺参时退回内置默认，不会退化成 0");
}

// ─────────────────────── 一夜模拟：把"服务端全忙、一直连接中"跑 12 小时，数刷新次数
// 这是玩家那条要求的直接度量：不是"代码里有退避"就算完，而是**一夜到底刷几次**。
console.log("\n== 一夜模拟：服务器全忙 12 小时 ==");
{
  const { ReloadGate } = await import(`${S}/ego-game-daemon/scripts/reload-gate.mjs`);

  // 与 daemon.mjs 的 loading 分支同序同源：判读 → 等 waitMs → 耐心不够就继续等；
  // 耐心够了才问闸门；闸门放行才真的 page.reload + 等加载。
  const simulate = ({ hours = 12, waitMs = 45000, loadMs = 15000, patience = 540000,
                      restartAfter = 12, firstDelay = 300000, maxDelay = 3600000,
                      tick = 180000, oldStyle = false } = {}) => {
    const horizon = hours * 3600_000;
    let now = 0, reloads = 0, since = 0, steps = 0;
    const at = [];
    const gate = new ReloadGate({ firstDelayMs: firstDelay, maxDelayMs: maxDelay, clock: () => now });
    while (now < horizon) {
      steps += 1;
      if (oldStyle) {
        // 老逻辑：连着 restartAfter 步判成 loading → 立刻整页重来，计数器清零后重新攒
        if (steps >= restartAfter) { at.push(now); reloads += 1; steps = 0; now += loadMs + waitMs; continue; }
        now += waitMs;
        continue;
      }
      const loadingMs = now - since;
      if (loadingMs < patience) { now += waitMs; continue; }   // 「连接中」只是等，不是错
      const g = gate.check(now);
      if (!g.allowed) { now += Math.min(g.waitMs, tick); continue; }  // 拦下 → 等一个 tick 再看一眼
      now += loadMs;
      gate.recordUse(now);
      at.push(now);
      reloads += 1;
    }
    return { reloads, at, firstAt: at[0] ?? null };
  };

  const bad = simulate({ oldStyle: true });
  const good = simulate();

  console.log(`  老逻辑 ${bad.reloads} 次 / 新逻辑 ${good.reloads} 次（12 小时，进局 0 次）`);
  ok(bad.reloads >= 40, "先确认老逻辑确实在猛刷（否则这个对比没有意义）", `老逻辑 ${bad.reloads} 次`);
  ok(good.reloads <= bad.reloads * 0.35,
    "12 小时刷新次数降到老逻辑的 1/3 以下", `老 ${bad.reloads} → 新 ${good.reloads}`);
  ok(good.firstAt >= 540000 - 1,
    "第一次刷新要等够耐心（≥9 分钟），不再一动就刷", `首次 ${good.firstAt}ms`);
  const gaps = good.at.slice(1).map((t, k) => t - good.at[k]);
  ok(gaps.length === 0 || Math.min(...gaps) >= 300000,
    "任意两次刷新之间至少隔一次退避（≥5 分钟）", JSON.stringify(gaps));
  ok(good.at.every((t) => t >= 0 && t < 12 * 3600_000), "所有刷新都落在 12 小时窗口内（模拟本身没跑飞）");

  // 真正重要的性质：等待期间**在持续观察**，服务端一恢复就能立刻接住
  const observeOnly = simulate({ hours: 1 });
  ok(observeOnly.at[0] >= 540000, "头 1 小时内只有等待 + 观察，没有把时间烧在刷新上");
}

// ─────────────────────── 接线：三条"整页重来"路径都必须走闸门（源码级）
// 踩过的坑跟 hungProbeMs 那次同类：逻辑写对了但某一处忘了接线，
// 于是那条路径绕过退避继续猛刷，而且是**静默**的（日志里看不出差别）。
console.log("\n== 整页重来的接线 ==");
{
  const { readFileSync } = await import("node:fs");
  const dm = readFileSync(`${S}/ego-game-daemon/scripts/daemon.mjs`, "utf8");
  const ds = readFileSync(`${S}/ego-game-daemon/scripts/daemon.sh`, "utf8");
  const rg = readFileSync(`${S}/ego-game-daemon/scripts/reload-gate.mjs`, "utf8");

  // 只数真正的调用（`await page.reload(`），否则注释里那句"不要再直接调 page.reload()"也会被数进来
  const reloadSites = (dm.match(/await\s+page\.reload\(/g) || []).length;
  ok(reloadSites === 2, "真正执行的 page.reload 只剩 2 处：闸门内部 1 处 + 页面冻死 1 处", `实际 ${reloadSites} 处`);
  ok(/const\s+reloadIfAllowed\s*=\s*async/.test(dm), "daemon.mjs 定义了统一入口 reloadIfAllowed");
  ok(/ReloadGate\s*&&\s*loadingKickoffMs|ReloadGate,\s*loadingKickoffMs/.test(dm) ||
     /const\s*{\s*ReloadGate[^}]*}\s*=\s*await\s+import/.test(dm),
    "daemon.mjs 从 reload-gate.mjs 引入了闸门");
  for (const why of ["loading_timeout", "dead_restart", "menu_restart"]) {
    ok(new RegExp(`reloadIfAllowed\\(\\s*"${why}"`).test(dm), `${why} 路径走闸门（不再直接 page.reload）`);
  }
  ok(/reloadThrottled|reload_throttled/.test(dm), "被拦下时会发 reload_throttled（日志能看出处于退避）");
  ok(/reloadGate\.reset\(\)/.test(dm), "回到对局会 reset 退避（偶发掉线不被昨晚的繁忙连累）");
  ok(/reload_gate_reset/.test(dm), "reset 会记事件（免得看日志时以为退避没生效）");
  // 页面冻死那条是**故意**不走闸门的，注释里说明了原因；别被后来的人"顺手统一"掉
  ok(/故意不走\s*reloadGate/.test(dm), "页面冻死分支保留了「故意不走闸门」的说明");

  ok(/Number\(cfg\.loadingFirstReloadMs\)\s*>\s*0/.test(dm), "loadingFirstReloadMs 用 `> 0` 兜底（不是 `??`）");
  ok(/Number\(cfg\.reloadBackoffMs\)\s*>\s*0/.test(dm), "reloadBackoffMs 用 `> 0` 兜底（不是 `??`）");
  ok(/Number\(cfg\.reloadBackoffMaxMs\)\s*>\s*0/.test(dm), "reloadBackoffMaxMs 用 `> 0` 兜底（不是 `??`）");
  ok(/Number\(cfg\.reloadWaitTickMs\)\s*>\s*0/.test(dm), "reloadWaitTickMs 用 `> 0` 兜底（不是 `??`）");

  for (const key of ["loadingFirstReloadMs", "reloadBackoffMs", "reloadBackoffMaxMs", "reloadWaitTickMs"]) {
    ok(new RegExp(`${key}\\s*:`).test(ds), `daemon.sh 透传了 ${key}（否则默认值被 shell 的 0 盖掉）`);
  }
  ok(/export\s+class\s+ReloadGate/.test(rg) && /export\s+function\s+loadingKickoffMs/.test(rg),
    "reload-gate.mjs 导出了 ReloadGate / loadingKickoffMs");
  // 闸门的时间来源必须只有 clock 一个入口（可注入），否则上面那套离线测试根本跑不起来
  const rgNoClock = rg.replace(/clock\s*=\s*Date\.now/, "");
  ok(!/Date\.now\s*\(/.test(rgNoClock) && !/new\s+Date\s*\(\s*\)/.test(rgNoClock),
    "闸门除 clock 默认值外不直接读系统时钟（保证测试可注入）");
  ok(/loadingFirstReloadMs/.test(dm) && /reloadWaitTickMs/.test(dm),
    "start 事件里汇报了新参数（排障时不用去猜生产上用的是哪套值）");

  // ---- 起名页：menu 分支必须先查它，再谈「开始」按钮 ----
  // 真机教训（2026-09-18）：起名页（"这朵美丽的小花叫做……"）也长得像菜单，但没有「开始」。
  // 老逻辑拿 ui-cache 里标题页的坐标去 snap，点在空白草地上，日志却一路报
  // `menu_click source="cache"` —— 信号看着正常，实际整轮 0% 在局内。所以顺序是硬要求。
  {
    const iLogin = dm.indexOf("loginIfAsked(page, def.login");
    const iLocate = dm.indexOf('locateButton("menuStart"');
    ok(iLogin > 0, "menu 分支里调了 loginIfAsked（起名页要被正面处理）");
    ok(iLogin > 0 && iLocate > 0 && iLogin < iLocate,
      `loginIfAsked 排在 locateButton("menuStart") 之前（${iLogin} < ${iLocate}）`);
    ok(/event:\s*"login_fill"/.test(dm), "填完起名页会记 login_fill 事件（日志能直接看出这条分支被走到过）");
    ok(/login_error/.test(dm), "起名页处理抛错时记 login_error，而不是把整轮带走");
  }
  const tickDefault = Number(
    (dm.match(/reloadWaitTickMs\)\s*>\s*0\s*\?\s*Number\(cfg\.reloadWaitTickMs\)\s*:\s*(\d+)/) || [])[1],
  );
  ok(tickDefault > 0 && tickDefault <= 300000,
    "被拦下时「回看一眼」的间隔默认 ≤5 分钟（否则退避到 60 分钟时中间完全失明）", String(tickDefault));
}

// ---------------------------------------------------------------- 加载期"边等边看"
//
// 背景（2026-09-19 实测）：某轮 27 个被判 loading 的帧里 **22 个其实是正常游戏画面**
// （角色、花瓣栏、怪物都在 —— 见 fixtures/hud/ 里那两张 mislabel 夹具），而旧实现是
// 无条件 `waitForTimeout(loadingWaitMs=45s)`：一次误判白站 45 秒，整轮 loading 累计
// 1059 秒 = **36% 的墙钟时间**。所以这里要锁两头：判据本身准不准、接线有没有漏。
console.log("\n== 花瓣栏判据 hudBarFrac ==");
{
  const { hudBarFrac } = await import(`${S}/ego-game-daemon/scripts/daemon.mjs`);
  ok(typeof hudBarFrac === "function", "daemon.mjs 导出了 hudBarFrac");

  // 阈值**只从源码里读一处**（别在测试里另写一个 0.04/0.011 —— 两处各写一个数，
  // 下次 UI 一动必然只改一处，测试反而变成"锁住旧值"的帮凶）。
  const dmSrc0 = (await import("node:fs")).readFileSync(`${S}/ego-game-daemon/scripts/daemon.mjs`, "utf8");
  const TH = Number((dmSrc0.match(/Number\(cfg\.hudBarMin\)\s*>\s*0\s*\?\s*Number\(cfg\.hudBarMin\)\s*:\s*([\d.]+)/) || [])[1]);

  // 🔴 **取样窗必须盖住卡组所在的那条带**。2026-09-24 的事故就是窗没跟上 UI：
  //    卡组下移到 y≈0.83H~0.95H，窗还是 y0.70-0.92 → 局内每一帧都被判"不在局内"。
  //    这条断言钉住窗的下沿，以后谁把 y0 往上提就得先解释清楚。
  ok(/opts\.y0 \?\? 0\.80/.test(dmSrc0) && /opts\.y1 \?\? 1\.00/.test(dmSrc0),
    "取样窗覆盖卡组所在的下沿（y0.80-1.00，不是旧的 0.70-0.92）");

  // 🔴 **阈值只能有一个主人（daemon.mjs）**。2026-09-24 第三次踩同一个坑：
  //    这个数同时写在 autopilot.sh 的 export、daemon.sh 的 `${HUD_BAR_MIN:-0.03}`、
  //    daemon.mjs 的代码默认三处，**谁在后面谁赢**。于是"删掉 autopilot 那行 export"
  //    看着像是改完了，实际一点效果都没有 —— daemon.sh 的 0.03 一直盖着代码默认，
  //    线上事件里照样打 `min:0.03`（实锤见 daemon.sh 那段注释）。
  //    所以要钉死：**shell 侧一个字都不许写**，只准继承环境变量（`:-` 后面必须为空）。
  const shSrc = (await import("node:fs")).readFileSync(`${S}/ego-game-daemon/scripts/daemon.sh`, "utf8");
  const shLine = (shSrc.match(/^HUD_BAR_MIN=(.*)$/m) || [])[1];
  ok(shLine !== undefined && /^"\$\{HUD_BAR_MIN:-\}"$/.test(shLine.trim()),
    "daemon.sh 不写死 hudBarMin 数值（`\"${HUD_BAR_MIN:-}\"`：只继承，没有就走代码默认）",
    `实际：${shLine === undefined ? "没找到" : shLine.trim()}`);
  ok(!/^HUD_BAR_MIN=.*:-\s*[0-9]/m.test(shSrc) && !/^HUD_BAR_MIN=""/m.test(shSrc),
    "shell 侧既没有 `${HUD_BAR_MIN:-<数字>}` 这种第二来源，也没有 `HUD_BAR_MIN=\"\"` 那种洗掉 export 的写法");
  // ⚠️ 上面只盯**赋值那一行**：第 196 行的 cfg 透传 `hudBarMin: ${HUD_BAR_MIN:-0}`（小写键名）
  //    是正当的 —— shell 侧的 0 正好等于"用 daemon.mjs 的默认"，别把它误判成第二来源。
  const apSrc = (await import("node:fs")).readFileSync(`${S}/ego-game-daemon/scripts/autopilot.sh`, "utf8");
  ok(!/^\s*(export\s+)?HUD_BAR_MIN=/m.test(apSrc),
    "autopilot.sh 也不设 hudBarMin（它曾经 export 0.03，是同一个数的第三份拷贝）");

  // ---- 旁路任务（认名/区域命名与决策并行，2026-09-24）----
  // 这组断言防的是"并行被悄悄改回串行"——那不会报错，只会让每步多等一次模型往返
  // （实测 ≈9s），而线上日志上看不出来（事件照发、结果照常）。所以钉在源码上。
  const sideSrc = (await import("node:fs")).readFileSync(`${S}/ego-game-daemon/scripts/sidetasks.mjs`, "utf8");
  ok(/export function createSideQueue/.test(sideSrc) && /export async function runBatch/.test(sideSrc),
    "sidetasks.mjs 导出 createSideQueue / runBatch");
  // ① 认名与区域名只能经旁路登记，**不许**再出现 `await readHud()` / `await readZone()`：
  //    那等于把旁路又串回关键路径，并行名存实亡。
  //    注意判据是"只出现在旁路回调里"，不是"源码里搜不到 await readHud()" ——
  //    旁路任务内部当然要 await 它，搜不到反而说明任务体是空的。
  ok(/side\.schedule\("hud", async \(\) => \{[\s\S]{0,240}?await readHud\(\)/.test(dmSrc0),
    "readHud 只出现在旁路任务的回调里（关键路径上不再等它）");
  ok(/side\.schedule\("zone", async \(\) => \{[\s\S]{0,240}?await readZone\(\)/.test(dmSrc0),
    "readZone 只出现在旁路任务的回调里");
  ok(/side\.schedule\("hud"/.test(dmSrc0) && /side\.schedule\("zone"/.test(dmSrc0),
    "认名与区域名都登记为旁路任务");
  // ② 会改页面的任务**绝不能**旁路化 —— 它们和这一步的点击抢同一块画布，
  //    并行只会让"到底点成了什么"变成随机。
  ok(!/side\.schedule\(\s*"talent/.test(dmSrc0) && !/side\.schedule\(\s*"loadout/.test(dmSrc0),
    "天赋/配装这类会改页面的任务仍然留在关键路径（不能并行）");
  // ③ drain 必须在 hold 之后：放前面 = 没并行，放后面 = 模型调用与按住攻击重叠。
  const drainAt = dmSrc0.indexOf("await side.drain()");
  const holdAt = dmSrc0.indexOf("await page.mouse.up()");
  ok(drainAt > 0 && holdAt > 0 && drainAt > holdAt,
    "drain 排在按住攻击之后（旁路任务的耗时与 hold 重叠，而不是叠加）");
  // ④ 收工前必须清队列：`continue` 掉的那几步会跳过末尾 drain，不补一次就会静默丢任务。
  ok((dmSrc0.match(/await side\.drain\(\)/g) || []).length >= 3,
    "主循环正常路径 / 异常路径 / 收工前各收一次旁路任务");
  // ⑤ shell 侧必须透传，否则代码里的默认值被 shell 的 0 盖掉（见上面 hudBarMin 的坑）。
  ok(/sideLimit: \$\{SIDE_LIMIT:-0\}/.test(shSrc) && /sideBudgetMs: \$\{SIDE_BUDGET_MS:-0\}/.test(shSrc)
     && /sideTotalMs: \$\{SIDE_TOTAL_MS:-0\}/.test(shSrc),
    "daemon.sh 透传 sideLimit / sideBudgetMs / sideTotalMs（0 = 走代码默认）");
  ok(/const sideLimit = Number\(cfg\.sideLimit\)/.test(dmSrc0)
     && /Number\(cfg\.sideLimit\) > 0 \? Number\(cfg\.sideLimit\) : 2/.test(dmSrc0),
    "旁路并发默认 2 —— 对齐模型池里唯一那个视觉模型的 maxConcurrency");
  // ⑥ heredoc 里的注释符只能是 `//`。
  //    事故（2026-09-24）：新加的 sideLimit 三行注释用了 shell 的 `#`，heredoc 不做展开、原样
  //    落进 .mjs，而 JS 的 `#` 不是注释 → 整个临时脚本 SyntaxError，线上 daemon 起不来，
  //    日志里只有一行 SyntaxError、没有别的线索。文件里其它注释全是 `//`，只有这三条打错。
  // ⚠️ 必须切到收尾的 EOF 那一行为止：往后多切几行就会连上 heredoc 之后真正的 shell 注释
  //    （比如"# 启动一个脱离当前进程组的后台任务"），把 shell 注释当成 JS 注释查就必然误报。
  const heredocAt = shSrc.indexOf('cat > "$TMP" <<EOF');
  const heredocEnd = heredocAt >= 0 ? shSrc.indexOf("\nEOF", heredocAt) : -1;
  const heredocBody = heredocEnd > heredocAt ? shSrc.slice(heredocAt, heredocEnd) : "";
  const hashLines = heredocBody.split("\n").filter((l) => /^\s*#/.test(l));
  ok(heredocAt > 0 && hashLines.length === 0,
    `daemon.sh 生成的临时脚本里没有 # 注释（# 在 JS 里不是注释，会让线上 daemon 直接起不来）`,
    hashLines.slice(0, 2).join(" | "));

  // 纯函数边界：它是每一步都会跑的代码，坏输入只能返回 0，绝不能抛（抛了就是整轮挂）
  let threw = null;
  for (const b of [null, undefined, {}, { data: null }, { width: 0, height: 0, data: Buffer.alloc(0) }]) {
    try { hudBarFrac(b); } catch (e) { threw = String(e.message || e); }
  }
  ok(!threw, "坏输入（null / 空图）返回 0 而不是抛异常", threw || "");

  // 合成图：纯草地 → 0；画上一排黄框花瓣槽 → 过阈值
  const W = 400, H = 200;
  const mk = () => {
    const d = Buffer.alloc(W * H * 3);
    for (let i = 0; i < W * H; i++) { d[i * 3] = 90; d[i * 3 + 1] = 170; d[i * 3 + 2] = 80; }
    return { width: W, height: H, bpp: 3, data: d };
  };
  const plain = mk();
  const withBar = mk();
  for (let s = 0; s < 5; s++) {                       // 5 个花瓣槽：黄框
    const x0 = Math.round((0.38 + s * 0.05) * W), x1 = x0 + Math.round(0.04 * W);
    // 画在**卡组真实所在的那条带**里（0.82-0.92H）—— 跟着取样窗一起动，别画在窗外
    const y0 = Math.round(0.82 * H), y1 = Math.round(0.92 * H);
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const o = (y * W + x) * 3;
      withBar.data[o] = 240; withBar.data[o + 1] = 200; withBar.data[o + 2] = 90;
    }
  }
  ok(hudBarFrac(plain) === 0, "纯草地（没有槽）→ 0");
  const fBar = hudBarFrac(withBar);
  ok(fBar >= TH, `画上花瓣槽后 ≥ 阈值 ${TH}`, "frac=" + fBar.toFixed(4));

  // 真图夹具：**命名即契约**（跟 afk 那套一致，以后往 fixtures/hud 丢图不用改代码）
  //   hudbar-*.png → 必须判出"有花瓣栏"（局内，含"被判 loading 但其实是局内"的最险样本）
  //   nobar-*.png  → 必须判出"没有"（标题页 / 真加载页 / menu 页）
  const fs2 = await import("node:fs/promises");
  const dir = `${S}/ego-game-daemon/fixtures/hud`;
  const names = (await fs2.readdir(dir)).filter((n) => n.endsWith(".png")).sort();
  ok(names.length >= 6, "fixtures/hud 里有真图夹具", `${names.length} 张`);
  let maxNo = 0, minYes = 1;
  for (const n of names) {
    const v = hudBarFrac(pixels.decodePng(await fs2.readFile(`${dir}/${n}`)));
    const want = n.startsWith("hudbar-");
    ok(want === (v >= TH), n, "frac=" + v.toFixed(4));
    if (want) minYes = Math.min(minYes, v); else maxNo = Math.max(maxNo, v);
  }
  // 这条才是整个改动的立身之本：阈值必须落在**空谷**里，两边都有余量。
  // ⚠️ 夹具文件名里的数字（`hudbar-ingame-min-0542`）是**旧窗**下的历史读数，换窗后不再复现 ——
  //    别拿名字里的数当当前值，测试只认 `hudbar-`/`nobar-` 前缀。
  ok(maxNo < TH && minYes >= TH,
    `阈值 ${TH} 落在两簇之间的空谷（不是贴着某一簇拍的）`,
    `nobar 最高 ${maxNo.toFixed(4)} < ${TH} ≤ hudbar 最低 ${minYes.toFixed(4)}`);

  // ---- menu 误报防线：两个像素判据必须**互补** ----
  //
  // 这条不变量是 `menu_misread` 闸（以及"menu 分支像素优先找「开始」"）的立身之本：
  //   · nobar-*（标题页/加载页）→ detectMenuStart **必须命中**（那页上真有「开始 ▶」）
  //   · hudbar-*（局内，含背包/设置面板开着）→ detectMenuStart **必须不命中**
  //     （那页上没有「开始」；这正是模型把它们报成 menu 时、startAt 会是 null 的原因）
  // 两边合起来才能同时做到：真标题页点得中「开始」、局内误报不会触发整页 reload。
  // 用现成的 fixtures/hud 就行 —— 命名契约（hudbar-/nobar-）已经和这里的需求完全对齐，
  // 不需要再单独维护一套菜单夹具。
  const mon2 = await import(`${S}/ego-game-daemon/scripts/monitor.mjs`);
  let hitNo = 0, hitYes = 0;
  for (const n of names) {
    const img = pixels.decodePng(await fs2.readFile(`${dir}/${n}`));
    const v = mon2.detectMenuStart(img);
    if (n.startsWith("hudbar-")) { if (v.found) hitYes++; }
    else if (v.found) hitNo++;
  }
  const nNo = names.filter((n) => n.startsWith("nobar-")).length;
  const nYes = names.filter((n) => n.startsWith("hudbar-")).length;
  ok(hitNo === nNo, `nobar-*（标题/加载页）全部命中「开始」按钮（${hitNo}/${nNo}）`);
  ok(hitYes === 0, `hudbar-*（局内）全部不命中「开始」按钮（${hitYes}/${nYes}）`);
  // 真标题页那一张的坐标必须落在按钮上（≈0.558,0.542），不能是左上的花瓣栏附近
  const tImg = pixels.decodePng(await fs2.readFile(`${dir}/nobar-title-0000.png`));
  const tv = mon2.detectMenuStart(tImg);
  ok(tv.found && Math.abs(tv.at[0] - 0.5592) < 0.01 && Math.abs(tv.at[1] - 0.5416) < 0.01,
    `真标题页固件命中中心 ≈[0.5592,0.5416] (at=${JSON.stringify(tv.at)})`);
  // 互补性的**量化**版本：标题页 hudFrac=0 且有按钮；局内 hudFrac≥0.04 且没按钮。
  // 任一帧同时满足两侧 = 防线漏了；两侧都不满足 = 两个判据都没在干活。
  for (const n of ["nobar-title-0000.png", "hudbar-ingame-typical-1122.png"]) {
    const img = pixels.decodePng(await fs2.readFile(`${dir}/${n}`));
    const hf = hudBarFrac(img), ms = mon2.detectMenuStart(img).found;
    ok(hf >= 0.04 !== ms, `${n}：花瓣栏与「开始」按钮恰有一个存在（hudFrac=${hf.toFixed(4)}, 按钮=${ms}）`);
  }
}

console.log("== 加载期覆盖的接线 ==");
{
  const { readFileSync } = await import("node:fs");
  const dm = readFileSync(`${S}/ego-game-daemon/scripts/daemon.mjs`, "utf8");
  const ds = readFileSync(`${S}/ego-game-daemon/scripts/daemon.sh`, "utf8");

  // 声明漏了 = 整轮 ReferenceError（这个文件顶部那条注释记的就是同类事故）
  ok(/let\s+loadingOverrideStreak\s*=\s*0/.test(dm), "daemon.mjs 声明了 loadingOverrideStreak（丢了 = ReferenceError）");
  ok(/const\s+waitLoadingReady\s*=/.test(dm) && /waitLoadingReady\(i\)/.test(dm),
    "waitLoadingReady 既定义了、也被调用了（只定义不接线是同类坑）");
  ok(/hudFrac\s*=\s*hudBarFrac\(/.test(dm), "loading 分支真的算了 hudFrac");
  ok(/hudFrac\s*>=\s*hudBarMin/.test(dm), "loading 分支按 hudFrac >= hudBarMin 判");
  ok(/loadingOverrides\s*\+=\s*1/.test(dm), "覆盖次数有计数（事后能复核这次改动值多少钱）");
  ok(/^\s*loadingOverrideStreak\s*=\s*0;$/m.test(dm), "离开 loading 时会把覆盖连击清零");

  // 顺序是硬要求：覆盖必须排在"睡满 loadingWaitMs"**之前**，否则等于没改
  const iOverride = dm.indexOf("hudFrac >= hudBarMin");
  const iSleep = dm.indexOf("await page.waitForTimeout(loadingWaitMs)");
  ok(iOverride > 0 && iSleep > 0 && iOverride < iSleep,
    `覆盖判断排在 waitForTimeout(loadingWaitMs) 之前（${iOverride} < ${iSleep}）`);

  // 默认值兜底一律 `> 0`：daemon.sh 会把这三个键透传过来，shell 侧缺省是 0，用 `??` 会被 0 顶掉
  for (const k of ["hudBarMin", "loadingOverrideCap", "loadingPollMs"]) {
    ok(new RegExp(`Number\\(cfg\\.${k}\\)\\s*>\\s*0`).test(dm), `${k} 用 \`> 0\` 兜底（不是 \`??\`）`);
    ok(new RegExp(`${k}:`).test(ds), `daemon.sh 透传了 ${k}（否则默认值被 shell 的 0 盖掉）`);
  }
  ok(/hudBarMin,\s*loadingOverrideCap,\s*loadingPollMs,/.test(dm),
    "start 事件里汇报了新参数（排障时不用去猜生产上用的是哪套值）");
  const th = Number((dm.match(/Number\(cfg\.hudBarMin\)\s*>\s*0\s*\?\s*Number\(cfg\.hudBarMin\)\s*:\s*([\d.]+)/) || [])[1]);
  // 不钉"必须等于某个数"，而是钉**它必须落在实测谷里** —— 这样以后 UI 再动、重新量出
  // 新的谷底，改数是合理动作；但要是随手填一个谷外的数（比如回到 0.04 或 0.011），这里立刻红。
  //
  // ⚠️ 谷的范围在 2026-09-25 整体下移过（原来是 0.0084~0.0143）。原因见 daemon.mjs::hudBarFrac
  //    的长注释：florr 改了花瓣槽的边框样式，`hudBarFrac` 的暖色判据在卡组栏窗内几乎命中不到
  //    （命中率 0.29%），读数从"卡组可见 ≥0.0143"整体塌到 **局内 0.0029~0.0079**。
  //    于是 0.011 这个"照着第一批帧贴出来"的阈值把**每一帧局内画面**都判成不在局内 ——
  //    `petal_names` 触发数 13→12→8→3→1→0，OCR 接进去也没机会跑。
  //    新谷底 = 0.0000（标题页）~ 0.0079（局内上限），阈值取 0.002（只挡"窗内一点暖色都没有"）。
  //    改这个范围时**必须同时改 daemon.mjs 里那段实测记录**，否则两边各说一套话。
  ok(th > 0.0005 && th <= 0.008,
    "阈值默认值落在实测空谷（0.0005 < th ≤ 0.008）里", String(th));
}

// ---------------------------------------------------------------- 接线自检：标题页「开始」按钮必须"像素优先"
//
// 为什么用源码文本断言而不是行为断言：这个 bug 是**顺序**造成的，不是逻辑造成的 ——
// 每一段单独看都对（像素检测对、correctPoint 对、"失败保留模型坐标"也对），
// 唯独"先问模型再校正"这个排列，会在模型坐标漂 100px 时整轮 0% 在局内。
// 所以必须把顺序钉死：以后有人把 `detectMenuStart` 挪到 `correctPoint` 后面（或删掉），
// 这里要立刻红。
{
  console.log("\n=== 接线自检：menu 分支「开始」按钮像素优先 ===");
  const { readFileSync } = await import("node:fs");
  const dm2 = readFileSync(`${S}/ego-game-daemon/scripts/daemon.mjs`, "utf8");

  const iPixel = dm2.indexOf("mon.detectMenuStart(");
  const iCorrect = dm2.indexOf("uiLoc.correctPoint((await shotPix()).img, action.startAt");
  const iLookup = dm2.indexOf('locateButton("menuStart"');
  ok(iPixel > 0, "daemon.mjs 调用了 mon.detectMenuStart");
  ok(iCorrect > 0, "menu 分支仍保留\"模型坐标 + 像素精修\"这一档");
  ok(iPixel > 0 && iCorrect > 0 && iPixel < iCorrect,
    `像素检测排在 correctPoint 之前（${iPixel} < ${iCorrect}）—— 反过来就会重演"点空草地"`);
  ok(iCorrect < iLookup,
    `correctPoint 排在 locateButton("menuStart") 之前（${iCorrect} < ${iLookup}）—— 定位阶梯是最末兜底`);

  // 命中就直接采用像素给的坐标与来源（不能只探测不赋值 → 白算一遍还点模型那个坏坐标）
  ok(/if\s*\(\s*pm\.found\s*\)\s*\{\s*startAt\s*=\s*pm\.at;\s*source\s*=\s*pm\.source;\s*\}/.test(dm2),
    "命中时把 pm.at / pm.source 直接赋给 startAt / source");
  ok(/if\s*\(\s*!startAt\s*&&\s*action\.startAt\s*\)/.test(dm2),
    "correctPoint 那一档有条件守卫（!startAt && action.startAt），不会覆盖像素结果");

  // 起名页必须仍然排在前面：那一页是"长得像菜单但没有「开始」"，
  // 若先点「开始」就会在输入框以外的地方乱点（老 bug）。
  const iLogin = dm2.indexOf("core.loginIfAsked(page, def.login || {}, { key })");
  ok(iLogin > 0 && iLogin < iPixel,
    `loginIfAsked（起名页自检）仍排在像素找「开始」之前（${iLogin} < ${iPixel}）`);

  // 镜像/打包的一致性：monitor.mjs 里必须真有这个导出
  const mo = readFileSync(`${S}/ego-game-daemon/scripts/monitor.mjs`, "utf8");
  ok(/export function detectMenuStart\(img\)/.test(mo), "monitor.mjs 导出了 detectMenuStart");
  ok(/export function detectDeathRespawn\(img\)/.test(mo), "detectDeathRespawn 仍在（两个绿按钮检测并存，互不替代）");

  // ---- menu_misread 闸：模型把局内帧报成 menu 时不许整页 reload ----
  //
  // 这一步的代价最容易被人忽略：reload 会**白丢一局**（位置/进度全没）再等这游戏极慢的加载。
  // 实测同一轮 7 个决策里模型报了 2 次假 menu（画面是"背包开着"和"设置面板开着"的局内帧）。
  ok(/menu_misread/.test(dm2), "daemon.mjs 里有 menu_misread 事件（日志能自证挡下了哪一帧）");
  ok(/menuLooksInGame\s*=\s*mhud\s*>=\s*hudBarMin/.test(dm2),
    "判据用的是 hudBarMin（与 loading 分支同一套阈值，不另立一套）");
  ok(/wantRestart\s*=\s*\(!startAt\s*\|\|\s*menuStreak\s*>=\s*4\)\s*&&\s*!menuLooksInGame/.test(dm2),
    "wantRestart 上挂了 !menuLooksInGame —— 这是唯一真正阻止 reload 的地方");
  ok(/if\s*\(menuLooksInGame\)\s*\{[\s\S]{0,200}?menuStreak\s*=\s*0/.test(dm2),
    "判为局内时把 menuStreak 归零（否则误读会在计数器上累积到 4，把 reload 放出来）");
  // ⚠️ 触发条件是 `source !== "pixel-menu"` 而不是 `!startAt`：
  //    写成 `!startAt` 会留下一个洞 —— 模型每次随便给个坐标（实测给过 [0.6,0.4]/[0.1,0.5]）
  //    就能绕过闸，streak 攒到 4 照样 reload。这里钉住"必须由像素确证才算数"。
  ok(/if\s*\(\s*source\s*!==\s*"pixel-menu"\s*\)/.test(dm2),
    "闸的触发条件是 source !== pixel-menu（不是 !startAt）—— 堵住「模型随手给个坐标就绕过」的洞");
  // 判为局内时连"照模型坐标点一下"也不做：那个坐标是给标题页用的
  ok(/else\s+if\s*\(\s*startAt\s*&&\s*!menuLooksInGame\s*\)/.test(dm2),
    "点击那一档也挂了 !menuLooksInGame（局内帧不照标题页的坐标乱点）");
  // 闸只管"重载 + 乱点"两个动作，**不改判 screen** —— 别用像素抢模型的方向盘
  ok(!/action\.screen\s*=\s*"ingame"/.test(dm2.slice(dm2.indexOf("menuLooksInGame"), dm2.indexOf("const wantRestart"))),
    "闸内没有改写 action.screen（只挡动作，不替模型改判页面类型）");
  // 必须排在 startAt 定完之后（它本来就只在 !startAt 时才需要算）
  ok(dm2.indexOf("menuLooksInGame") > dm2.indexOf('locateButton("menuStart"'),
    "闸排在 startAt 定位之后（先设法把「开始」找到，找不到才用花瓣栏反证）");
  ok(/menu_misread[\s\S]{0,400}?花瓣栏/.test(dm2), "日志文案里写清了为什么判成局内（花瓣栏）");
}

console.log("== 生命计时：只有真死一条命才重置 lifeStartAt（2026-09-21 天赋无限推迟的根因） ==");
{
  // 纯函数行为：切区域的 loading、误判的 menu 这类"临时离开对局"不该重置生命计时，
  // 否则"刚复活还脆、需活过 30 秒"的窗口永远走不完 → 天赋 allocated 恒为 0。
  ok(isFreshLife({ screen: "ingame", inLife: false, genuineLifeEnd: true, lifeStartAt: 111 }) === true,
    "真死过一条命（genuineLifeEnd）→ 切回对局时重置计时");
  ok(isFreshLife({ screen: "ingame", inLife: false, genuineLifeEnd: false, lifeStartAt: 111 }) === false,
    "切区域 loading 后回对局（genuineLifeEnd=false）→ **不**重置计时（修复的核心）");
  ok(isFreshLife({ screen: "ingame", inLife: false, genuineLifeEnd: false, lifeStartAt: 0 }) === true,
    "首条命（lifeStartAt 还没起算）→ 重置计时");
  ok(isFreshLife({ screen: "ingame", inLife: false, genuineLifeEnd: false, lifeStartAt: null }) === true,
    "lifeStartAt 为 null 也当成首条命");
  ok(isFreshLife({ screen: "ingame", inLife: true, genuineLifeEnd: true, lifeStartAt: 111 }) === false,
    "本来就在对局里（inLife=true）→ 不该重复重置");
  ok(isFreshLife({ screen: "loading", inLife: false, genuineLifeEnd: true, lifeStartAt: 111 }) === false,
    "还在 loading（没切回对局）→ 不重置");
  ok(isFreshLife({ screen: "dead", inLife: false, genuineLifeEnd: true, lifeStartAt: 111 }) === false,
    "死亡结算页本身不重置（等复活后判出 ingame 那一步才重置）");

  // 源码级断言：确保那段内联代码真的走 isFreshLife，且 dead 分支确实置了 genuineLifeEnd。
  const { readFileSync } = await import("node:fs");
  const dms = readFileSync(`${S}/ego-game-daemon/scripts/daemon.mjs`, "utf8");
  ok(/action\.screen\s*===\s*"ingame"\s*&&\s*!inLife/.test(dms), "ingame 重入分支还在");
  ok(/if\s*\(\s*isFreshLife\(\{[\s\S]{0,120}?lifeStartAt\s*\}\s*\)\s*\)/.test(dms),
    "ingame 重入分支用 isFreshLife 判定是否重置（不是无条件重置）");
  ok(/deadStreak\s*\+=\s*1;[\s\S]{0,200}?genuineLifeEnd\s*=\s*true/.test(dms),
    "dead 分支置 genuineLifeEnd=true（真死一条命才算数）");
  // loading / menu 分支只置 inLife=false，**不能**置 genuineLifeEnd（否则又变成临时离开也重置）
  const loadBlk = dms.slice(dms.indexOf('action.screen === "loading"'), dms.indexOf('action.screen === "dead"'));
  ok(!/genuineLifeEnd/.test(loadBlk), "loading 分支没有碰 genuineLifeEnd（临时离开不重置计时）");
}

// 🔴 2026-10-02：天赋 planVeto 的**死锁**（真日志 daemon-1790923572.log 坐实）。
//   71 次 talents_deferred 里 69 次是 source="planner"、理由是「当前无未分配天赋点，
//   等级 28 距下一解锁点（35 级）尚有差距」—— 可那一整轮**面板一次都没开过**，
//   于是 lastTalentPoints 一直是 null：模型手里没点数数据，那句是它自己推的；
//   而 daemon 无条件认这一票 ⇒ 不开面板 ⇒ 永远读不到点数 ⇒ 永远停在未知。
console.log("\n[talent] planVeto：只有面板读出来的 0 点才配当「这轮不点」的凭据");
{
  // 源码级断言块：dms / readFileSync 都是上面那个块里的（块级作用域），这儿自己再取一份。
  const { readFileSync: readDaemon } = await import("node:fs");
  const dsrc = readDaemon(`${S}/ego-game-daemon/scripts/daemon.mjs`, "utf8");
  ok(/const planVeto\s*=\s*planTalent\?\.want\s*===\s*false\s*&&\s*lastTalentPoints\s*===\s*0/.test(dsrc),
    "planVeto 把 lastTalentPoints===0 当凭据（未知/null 时不认模型的 veto）");
  ok(!/if\s*\(\s*talentDue\s*&&\s*planTalent\?\.want\s*===\s*false\s*\)/.test(dsrc),
    "不存在无条件认 veto 的老写法（那正是死锁的入口）");
  ok(/lastTalentPoints\s*=\s*r\.points/.test(dsrc),
    "lastTalentPoints 的唯一来源是面板读数 r.points（= ground truth 只能来自面板）");
  // talentSafe 那道闸必须在 planVeto **之后**才判得到（顺序：先认 veto，后判能不能开）。
  const iVeto = dsrc.indexOf("const planVeto");
  const iSafe = dsrc.indexOf("const talentSafe");
  ok(iSafe > 0 && iSafe < iVeto, "talentSafe 在 planVeto 之前定义（认 veto 前提里那道兜底闸还在）");
  ok(/const talentSafe\s*=\s*panelSafe\s*&&\s*lifeAliveMs\s*>=\s*\(cfg\.panelAfterRespawnMs/.test(dsrc),
    "talentSafe 仍带着「刚复活 30 秒」这道闸（未知时去开面板也不会白撞）");
}

// ---------------------------------------------------------------- 面板/弹窗 blocking 判定
// 2026-09-21 修：挂机检测浮层本身就是个"弹窗"，模型在 note 里写「挂机检测弹窗」完全合理。
// 但这道闸一旦判成 blocking，下一步 handleAfk 就会走 afk_skipped_panel 跳过解除 → 被踢下线。
console.log("\n[panel] classifyPanel：什么算 blocking 面板（错判=跳过挂机解除=被踢）");
{
  const r1 = classifyPanel({ screen: "ingame", note: "挂机检测浮层" });
  ok(!r1.blocking, "note『挂机检测浮层』→ 不算 blocking（必须交回 afk.mjs）");
  const r2 = classifyPanel({ screen: "ingame", note: "挂机检测弹窗，要拖圆球" });
  ok(!r2.blocking, "note 里出现『弹窗』也不许翻案（这正是修掉的那条路）");
  const r3 = classifyPanel({ screen: "ingame", note: "AFK Check: drag the ball to the end" });
  ok(!r3.blocking, "英文客户端 AFK Check 同样豁免");
  const r4 = classifyPanel({ screen: "panel", note: "挂机检测浮层" });
  ok(!r4.blocking, "模型自相矛盾（screen=panel + note 提到挂机检测）→ 仍走挂机解除（被踢的代价更大）");
  const r5 = classifyPanel({ screen: "panel", note: "天赋树界面" });
  ok(r5.blocking && r5.big, "screen=panel → blocking，且『天赋树界面』判 big（走 closePanel 兜底）");
  const r6 = classifyPanel({ screen: "ingame", note: "背包打开，正在换装" });
  ok(r6.blocking && r6.big, "只报 ingame、把面板写在 note 里也要能关（老口径，不许回退）");
  const r7 = classifyPanel({ screen: "ingame", note: "公会公告弹窗" });
  ok(r7.blocking && !r7.big, "小弹窗 → blocking 但不 big（等它自己消失，别乱戳）");
  const r8 = classifyPanel({ screen: "ingame", note: "在打怪" });
  ok(!r8.blocking, "普通对局帧 → 不 blocking");
  ok(!classifyPanel({}).blocking && !classifyPanel().blocking, "入参缺失不炸（返回不 blocking）");
}

console.log("== start 事件必须带功能开关快照 ==");
{
  // 为什么用"扫源码"而不是跑一遍：start 事件在 runDaemon 深处发，要整条假浏览器链路才跑得到。
  // 而这条断言的目的是防**字段被删掉**（删了之后"重启到底带没带新功能"又只能靠读代码猜），
  // 源码形状检查足够了 —— 本仓库对提示词也用的是同一种便宜手段（见 test-prompts）。
  const src = await (await import("node:fs/promises")).readFile(`${S}/ego-game-daemon/scripts/daemon.mjs`, "utf8");
  const seg = src.slice(src.indexOf('event: "start"'), src.indexOf('event: "start"') + 2200);
  ok(/flags:\s*\{/.test(seg), "start 事件里有 flags 快照块", seg.slice(0, 80));
  for (const k of ["petalStats", "reflect", "loadout", "talents"]) {
    ok(new RegExp(`${k}:\\s*cfg\\.`).test(seg), `flags 快照含 ${k}（读 cfg，而不是写死 true）`);
  }
  // OCR 这条特殊：它的值是**算出来的**（`hudOcr` 没关 **且** 识别器在位），不是纯读 cfg。
  // 所以不能套用上面那条"必须形如 `k: cfg.`"的通配 —— 那会逼着人把 `ocr.ocrAvailable()`
  // 写进 flags 里当成一个布尔字段，反而看不出"识别器到底装没装"。
  // 这里只钉两件事：① 它在 flags 里（能被删掉就白记了）；② 它是 `ocrOn`（说明真的
  // 把"开关"和"识别器是否存在"两件事都算进去了，而不是写死 true 假装永远可用）。
  ok(/flags:[\s\S]{0,400}?ocr:\s*ocrOn/.test(seg),
    "flags 快照含 ocr（且用 ocrOn，把识别器在位也算进去）");
  // 常量定义处：三个 OCR 参数必须用 `??` 兜底，不能用 `Number(...) > 0 ? ... : ...`。
  // 因为 `ocrSingleConf: 0`「不接受单票」和 `ocrScales: []`「只跑原尺寸」都是有意义的零值，
  // 用 `Number(...) > 0` 会把它们吞成默认值，开关永远关不掉（2026-09-25 补）。
  const ocrSeg = src.slice(src.indexOf("const ocrOn"), src.indexOf("const ocrOn") + 460);
  ok(/cfg\.ocrMinVotes\s*\?\?/.test(ocrSeg) && /cfg\.ocrSingleConf\s*\?\?/.test(ocrSeg),
    "OCR 参数用 `??` 兜底（0 是有含义的关掉值，不能被 Number(...) 吞掉）");
  ok(/ocrScales\s*=\s*cfg\.ocrScales\s*&&\s*cfg\.ocrScales\.length/.test(ocrSeg),
    "ocrScales 认空数组（[] = 只跑原尺寸，不是「用默认四档」）");
}

console.log("== 步骤主循环用到的 `st` 必须真的绑过（作用域回归）==");
{
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(`${S}/ego-game-daemon/scripts/daemon.mjs`, "utf8");
  // 事故（2026-09-26）：等级识别器那一路读 `st.level / st.deathCause`，而 `const st` 只存在于
  // `readHud` 内部 —— 2026-09-24 把 `readHud` 搬进旁路队列时把 `st` 一起带走了，
  // 步骤主循环里一引用就是 `ReferenceError: st is not defined`：新起的 daemon 每步都抛，
  // 315 步的老进程却毫无症状（它跑在抽取之前那版代码上）。`node --check` 照不出来 ——
  // 这是作用域问题，不是语法问题。所以只能用"绑定在不在、在不在用法之前"来钉。
  // 缩进 4 空格 = 步骤主循环体；`readHud` 内部是 6 空格，正好把它排除掉。
  // ⚠️ 要**先剔掉注释行**：本文件里到处是"某处为什么错"的长注释，自己就会提到 `st.level`
  //    （上面那条事故注释就是），不过滤的话这条断言会永远不满足。
  const code = src.split("\n").filter((l) => !l.trimStart().startsWith("//")).join("\n");
  const uses = [...code.matchAll(/\bst\.(?:level|deathCause)\b/g)].map((m) => [m.index, m[0]]);
  ok(uses.length >= 3, `daemon.mjs 里确实有 st 的用法（${uses.map((u) => u[1]).join(" ")}）`);
  const decl = code.match(/^ {4}(?:const|let|var) st = .*$/m);   // 下标与 uses 同一套坐标系
  ok(!!decl, "步骤主循环（4 空格缩进）里有 `const st =` 这条绑定");
  ok(!!decl && uses.every(([i]) => i > decl.index),
    "★ 所有 st.* 用法都在这条绑定之后（否则 ReferenceError，且只在真机才暴露）");
  // 绑定本身要是 `action.stats`：1853 的 `st.level` 是**模型回报**的等级（真值另有识别器读），
  // 2113 的 `st.deathCause` 也是模型的，不是 hudTracker 的内部状态。
  ok(!!decl && /const st = action\.stats \|\| \{\}/.test(decl[0]),
    "这条绑定取的是 action.stats（= 模型这一帧回报的现场数据）");
}

console.log("== 作用域泄漏扫描（scope-scan，两次真事故）==");
{
  const { readFileSync } = await import("node:fs");
  const { findScopeLeaks, tokenize } = await import(`${S}/ego-game-daemon/scripts/scope-scan.mjs`);
  const src = readFileSync(`${S}/ego-game-daemon/scripts/daemon.mjs`, "utf8");
  const r = findScopeLeaks(src);

  // ① 现在这份必须是**零泄漏**。上一轮把 `ensurePanelLayout` / `defWithRegion` 从 readHud
  //    里外移之后就应该是干净的；这里再报出来，说明又有人在嵌套函数里定义了别处用的东西。
  ok(r.leaks.length === 0, "daemon.mjs 零作用域泄漏",
    r.leaks.slice(0, 6).map((l) => `L${l.line} ${l.name}`).join(" , "));
  ok(r.unbalanced === 0, "词法器括号配平（配不平说明切词漏了东西，整份结果都不可信）",
    `差 ${r.unbalanced}`);

  // ② 护栏不能是摆设：**自己被证明抓得到**，才配当护栏。
  //    两条事故各写一个最小复现，必须都被报出来。
  const c1 = findScopeLeaks(
    "async function readHud() { const st = await snap(); return st.level; }\n" +
    "for (;;) { if (st.level > 5) break; }\n");
  ok(c1.leaks.some((l) => l.name === "st" && l.line === 2),
    "★ 抓得到第 5 轮事故：`const st` 在 readHud 里、用法在步骤主循环");

  const c2 = findScopeLeaks(
    "async function readHud() {\n" +
    "  const ensurePanelLayout = async (a, b) => ({ a, b });\n" +
    "  const defWithRegion = (r, d) => d;\n" +
    "}\n" +
    "await ensurePanelLayout('talent', 'talent');\n" +
    "const def = defWithRegion(TALENT_REGION, {});\n");
  ok(c2.leaks.some((l) => l.name === "ensurePanelLayout" && l.line === 5)
    && c2.leaks.some((l) => l.name === "defWithRegion" && l.line === 6),
    "★ 抓得到第 6 轮事故：两个区域层助手定义在 readHud 里、调用在主循环");

  // ③ 词法器回归：JSDoc 注释必须真的被吞掉。2026-09-26 的坑 ——
  //    `/**` 前面紧跟模板字符串的收尾 `` ` `` 时，注释分支会被 `prevIsValue` 挡掉，
  //    注释里的 `真/假` 被当成正则起点，一次吞掉 121 字符（中文字符变成 op token）。
  const tok = tokenize("const a = `x`; /**\n * 中文注释里的 真/假 会被当正则起点吗\n */\nconst b = 2;\n");
  const cjk = tok.filter((t) => t.type === "op" && /[一-鿿]/.test(t.value));
  ok(cjk.length === 0, "★ 注释里的中文不会漏进代码通道（词法器注释分支回归）",
    cjk.map((t) => t.value).join(""));
  ok(findScopeLeaks(tok.length ? "const a = `x`;\n/** 注释 */\nconsole.log(a);\n" : "").leaks.length === 0,
    "模板字符串后紧跟 JSDoc 不会污染作用域判定");
}

// ── 探索旋钮（rlKnobs）：「0 / 没给 = 用代码默认」──
// 🔴 这组用例钉的是 2026-10-02 埋的坑：cfg 是 shell 用**未加引号的 heredoc** 拼出来的，
//    它没法表达"没给这个键"，未给的项一律写成 0。若这里写成 `cfg.rlEps ?? 0.15`，
//    `0 ?? 0.15` 取到的是 0 自己 ⇒ eps=0 = **一次都不探索**。
//    这种坏法不报错、Bandit 照常跑、日志照常出，只有"整条线看着活着却从不试新打法"
//    时才显形 —— 在面板上长得就是「等级/经验点了零」，很难归因。所以必须在这里钉住。
console.log("\n== Bandit 探索旋钮（rlKnobs）==");
{
  const d = rlKnobs({});
  ok(d.eps === 0.15 && d.minN === 5 && d.lr === 0.2,
    "三项都没给 → 用代码默认 0.15 / 5 / 0.2", JSON.stringify(d));

  // shell 侧的实际形状：没给的项就是 0，不是 undefined
  const fromShell = rlKnobs({ rlEps: 0, rlMinN: 0, rlLr: 0 });
  ok(fromShell.eps === 0.15 && fromShell.minN === 5 && fromShell.lr === 0.2,
    "★ `0 ?? 默认` 那个陷阱：shell 未给的项写成 0，也必须回落默认（不能变成 0 = 零探索）",
    JSON.stringify(fromShell));

  const rsi = rlKnobs({ rlEps: 0.55, rlMinN: 1, rlLr: 0.3 });
  ok(rsi.eps === 0.55 && rsi.minN === 1 && rsi.lr === 0.3,
    "RSI 路的高探索配置能原样透传（0.55 / 1 / 0.3）", JSON.stringify(rsi));

  // 只给一项：其余仍回落默认
  const partial = rlKnobs({ rlEps: 0.5 });
  ok(partial.eps === 0.5 && partial.minN === 5 && partial.lr === 0.2,
    "只给 RL_EPS 时另两项仍走默认（不会被 0 覆盖）", JSON.stringify(partial));

  // 负值/NaN 不该把默认弄掉
  ok(rlKnobs({ rlEps: NaN }).eps === 0.15, "NaN 回落默认（别让 NaN 当探索率）");
  ok(rlKnobs({ rlEps: -1 }).eps === 0.15, "负数回落默认（eps 必须是正概率）");
}

// ── 静态契约：经验曲线模块的调用不能被局部 `xp` 遮蔽 ──
// 🔴 2026-10-03 真机踩到：readHud() 里有 `const xp = readRegion("hudXp", …)`（经验条**读数结果**），
//    它把顶层 `const xp = await import("./xp.mjs")` 整个遮蔽掉，于是心跳里的 `xp.xpDelta(…)`
//    调的是读数对象 → `xp.xpDelta is not a function`，每一轮 hud 都抛一次 hud_error，
//    **经验心跳事件一条都没写进日志**（RSI 的奖励等于又退回"学空气"）。
//    改名为 xpCurve 只是止血；这条断言把它钉住：以后谁再引入同名局部变量，闸门立刻红。
console.log("== 经验曲线模块未被局部 xp 遮蔽（静态契约）==");
{
  const fsp = await import("node:fs/promises");
  const src = await fsp.readFile(`${S}/ego-game-daemon/scripts/daemon.mjs`, "utf8");
  const fns = ["xpDelta", "xpRate", "xpEtaMs", "xpToNext", "levelCoord", "xpAbs"];
  const shadowed = fns.filter((f) => src.includes(`xp.${f}(`));
  ok(shadowed.length === 0, "daemon.mjs 里没有 `xp.<曲线函数>(` 这种会被局部 xp 遮蔽的写法",
     shadowed.map((f) => `xp.${f}(`).join(" "));
  ok(src.includes("const xpCurve = await import("), "曲线模块以 xpCurve 名字导入（与读数变量 xp 分开）");
  ok(/const xp = readRegion\("hudXp"/.test(src), "经验条读数仍叫局部 xp（只改模块侧，读数语义不动）");
  const calls = (src.match(/xpCurve\.\w+\(/g) || []).length;
  ok(calls >= 8, `xpCurve.* 调用点齐全（实测 ${calls} 处）`);
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
