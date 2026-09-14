// ego-game-daemon —— 常驻后台自动游玩：截图 → VLM 决策 → 鼠标动作 → 循环。
//
// 与"让模型在脚本里自由循环"不同：这里的循环是**固定结构的脚本循环**，
// 模型只被问一次"下一步怎么走"，返回 JSON 后由脚本执行。节奏与停止条件
// 全部由脚本掌控，所以不会因为模型跑偏而挂起。
//
// 依赖（都是独立插件）：
//   ego-browser-core    浏览器 / 任务空间 / 截图 / 坐标
//   ego-game-registry   游戏定义与控制模型
//   ego-vlm-decide      提示词生成 + VLM 调用 + 动作解析

const SELF = decodeURIComponent(import.meta.url.replace(/^file:\/\//, ""));
const SCRIPTS_DIR = SELF.slice(0, SELF.lastIndexOf("/"));
export const SKILL_DIR = SCRIPTS_DIR.slice(0, SCRIPTS_DIR.lastIndexOf("/"));
const SKILLS_ROOT = SKILL_DIR.slice(0, SKILL_DIR.lastIndexOf("/"));

const core = await import(`${SKILLS_ROOT}/ego-browser-core/scripts/core.mjs`);
const pixels = await import(`${SKILLS_ROOT}/ego-browser-core/scripts/pixels.mjs`);
const { registry, resolveGame } = await import(`${SKILLS_ROOT}/ego-game-registry/scripts/registry.mjs`);
const vlm = await import(`${SKILLS_ROOT}/ego-vlm-decide/scripts/decide.mjs`);
const uiLoc = await import(`${SKILLS_ROOT}/ego-ui-locate/scripts/targets.mjs`);

const fs = await import("node:fs/promises");

const isCentered = (def) =>
  (def?.controls?.move || "cursor") === "cursor" && def?.controls?.characterCentered !== false;

export async function runDaemon(cfg) {
  const reg = await registry();
  const { key, def } = resolveGame(reg, cfg.game);
  const { task, page, reused, hygiene } = await core.ensureSpace(key, def, {});

  const runId = String(Date.now());
  const dir = `${core.RUNS_DIR}/${core.safeName(key)}`;
  await fs.mkdir(dir, { recursive: true });
  const logPath = `${dir}/daemon-${runId}.jsonl`;
  const summaryPath = `${dir}/daemon-${runId}.summary.json`;
  const learnedPath = `${core.RUNS_DIR}/learned.json`;
  const statsPath = `${core.RUNS_DIR}/stats.json`;
  // ---- UI 定位的学习缓存 ----
  // 界面元素的位置（开始按钮、复活按钮、背包/天赋/合成按钮、卡组槽位…）不再只靠
  // 注册表里事先量好的数字：由 ego-ui-locate 现找（模型说"是哪个东西"、像素说"在哪"），
  // **验过的位置写进这个文件**，下次先看缓存并在它附近再校正一次。
  // 于是"这个游戏我量过一遍"这件事由 dsh 自己完成，换新游戏不必人工量坐标。
  const uiCachePath = `${core.RUNS_DIR}/ui-cache.json`;
  const uiCtx = uiLoc.makeContext({
    def, key, vlm, provider: cfg.provider, cachePath: uiCachePath,
    cache: await uiLoc.loadCacheFrom(uiCachePath),   // 上一轮学到的位置，这轮接着用
  });

  // 「连接中」可能持续很久（用户确认过），耐心值从 registry 的 timing 取，不够就兜底
  const loadingWaitMs = cfg.loadingWaitMs || def.timing?.connectMs || 25000;
  const afterStartMs = cfg.afterStartMs || def.timing?.afterStartMs || 20000;
  const loadingRestartAfter = cfg.loadingRestartAfter || 12; // 12 × 25s ≈ 5 分钟耐心

  // 提示词由 vlm.decide() 每步现拼（因为要带上随时在变的知识块），这里不再预先构建一份。
  const learned = await core.readJson(learnedPath, {});

  // ---- 进阶功能：天赋树 ----
  // 天赋点是"白给"的永久属性（实测点完后花朵生命值 232 -> 302），不花掉就是浪费。
  // 所以默认开着，每 talentEveryMs 检查一次（打开面板 -> 像素找可点节点 -> 点掉 -> 关掉）。
  // 没点数时它会自己快速收手，成本很低，所以不需要更聪明的触发条件。
  const talents = await import("./talents.mjs");
  const talentEveryMs = cfg.talentEveryMs ?? 300000;
  // 面板**没打开**时的重试间隔。实测第一轮很容易撞在"刚进对局、画面还没稳定"的时候
  // （上一次挂在 ms=10s 时 [X] 点下去面板没起来），这属于瞬时问题。要是照样把计时器
  // 推满一整轮，就得白等 5 分钟才重试 —— 所以失败时用这个短间隔。
  const talentRetryMs = cfg.talentRetryMs ?? 30000;
  let lastTalentAt = 0;
  let talentsTotal = 0;

  // ---- 知识体系：自己的实战经验 + 外部攻略 ----
  // 提示词不再只有 games.json 里那条**手写的静态 policy**：每跑一条命就写一条经验，
  // 聚合出"升级速度基线 / 哪个等级段最容易死在哪 / 存活基线"，再和攻略一起注入每步决策。
  // 为什么强调"自己的经验"：攻略是给人类写的，写着"远离蚂蚁"但没说**你**在几级、
  // 用什么花瓣时最危险；实测数据才有这个上下文。
  const know = await import("./knowledge.mjs");
  const strategy = await import("./strategy.mjs");
  // 知识块每次刷新有成本（读文件 + 聚合），不必每步都重算
  const knowledgeEveryMs = cfg.knowledgeEveryMs ?? 60000;
  let knowledgeAt = 0;
  let knowledgeBlock = "";
  let knowledgeSummary = null;      // 策略层用它算"停滞基线"
  const refreshKnowledge = async () => {
    try {
      knowledgeSummary = await know.loadSummary(key);
      knowledgeBlock = await know.buildKnowledgeBlock(key, { def });
      knowledgeAt = Date.now();
    } catch {
      knowledgeBlock = "";   // 知识层坏掉不能拖垮主循环
    }
  };

  // ---- 策略状态机：把"经验"变成"现在该换打法了" ----
  // 只把结论告诉模型是没用的（实测它会照一种打法打到底），所以这里显式切模式，
  // 并把模式指令放到提示词**最末尾**（注意力最强的位置）。
  const strategyDeathWindowMs = cfg.strategyDeathWindowMs ?? 600000;
  let activeMode = null;
  let modeSince = 0;
  let lastLevelUpAt = null;         // 上次升级时刻；本条命还没升过级就等于本条命起点
  const deathAt = [];               // 死亡时刻表，用来算"近期死亡次数"
  let strategyBlock = "";
  const strategyHistory = [];       // 本局依次用过哪些打法（收尾汇报用）

  // ---- 进阶功能：自动换装（选卡）----
  // 用户划的边界：**合成交给玩家，选哪 5 张上场交给 dsh**。
  // 为什么默认关：换装会改掉玩家自己的搭配，而且"拖错"不可回滚（把好卡顶掉就没了），
  // 所以必须显式 --loadout on 才做。开了之后也只做 chooseLoadout 判定为"确实更好"的改动，
  // 并且有 maxChanges 上限 —— 一轮最多动几张，避免一次把整套搭配洗掉。
  const loadoutMod = await import("./loadout.mjs");
  const loadoutEveryMs = cfg.loadoutEveryMs ?? 600000;
  // 和天赋一样的"短重试"思路：失败时别把计时器推满一整轮，30s 后再来
  const loadoutRetryMs = cfg.loadoutRetryMs ?? 30000;
  let lastLoadoutAt = 0;
  let loadoutTotal = 0;
  let loadoutWaiting = false;   // 已经提示过"在等新的一条命"，避免每步都刷日志

  const t0 = Date.now();
  let restarts = 0;
  let steps = 0;
  let menuStreak = 0;
  let deadStreak = 0;
  let loadingStreak = 0;
  let dismissStreak = 0;
  const dismissCap = cfg.dismissCap || 8; // 同一个浮层最多点 8 次，防死循环
  const inertClicks = [];                 // 试过、确认点不动的浮层坐标（跨轮持久化，见下方预置）
  const inertCap = 32;                    // 上限：预置+新增都不能无限涨，否则误伤面越来越大
  let lastClickAt = null;
  let clickRepeat = 0;
  let centerStreak = 0;                   // 连续多少步 aim 贴在中心（站着不动）
  let prevLevel = null;                   // 上一个观测到的等级，用来判定升级
  // ---- 每条命（life）的口径 ----
  // 踩过的坑：死亡事件原来用 `Date.now() - t0`，也就是**距本轮运行起点**的时间。
  // 一局死两次时，第二条命的"存活时长"会把第一条命的时间也算进去，越死越长。
  // 而"存活多久 / 多久升一级"正是策略要依赖的核心指标，必须在每次复活时重置。
  let lifeStartAt = t0;
  lastLevelUpAt = t0;   // 本条命还没升过级时，"距上次升级"从本条命起点算起
  let lifeStartLevel = null;              // 本条命开始时的等级（升级速度的分母）
  const clickGiveUpAfter = cfg.clickGiveUpAfter || 2;
  let consecutiveFail = 0;
  let stopReason = "step_cap";

  // ---- 成果统计 ----
  // 两类来源：① 引擎自己就能数准的硬指标（步数/死亡/复活/重开/时长）；
  //            ② 只有画面才知道的指标（等级、死因），由 VLM 每步回报。
  // 硬指标永远可信；VLM 的指标按"宁缺勿错"处理（看不清必须填 null）。
  const stats = await core.readJson(statsPath, {});
  const gameStats = (stats[key] = stats[key] || {
    createdAt: new Date().toISOString(),
    totals: { runs: 0, playMs: 0, steps: 0, deaths: 0, respawns: 0, restarts: 0, antiIdle: 0 },
    best: { level: null },
    deathCauses: {},
    levelUps: [],
    runs: [],
  });
  const run = {
    runId,
    startedAt: new Date().toISOString(),
    steps: 0, deaths: 0, respawns: 0, restarts: 0, antiIdle: 0, ingameSteps: 0,
    startLevel: null, bestLevel: null, lastLevel: null,
    deathCauses: {},
    endedAt: null, playMs: 0, stopReason: null, model: cfg.provider.model,
  };
  /** 把本次运行的成果合并进累计文件。跑的过程中也定期落盘（写进 current），中途被杀也不丢。 */
  let lastStatWrite = 0;
  const flushStats = async (final = false) => {
    run.playMs = Date.now() - t0;
    if (run.lastLevel != null && (gameStats.best.level == null || run.lastLevel > gameStats.best.level)) {
      gameStats.best.level = run.lastLevel;
    }
    if (final) {
      run.endedAt = new Date().toISOString();
      run.stopReason = stopReason;
      gameStats.totals.runs += 1;
      gameStats.totals.playMs += run.playMs;
      gameStats.totals.steps += run.steps;
      gameStats.totals.deaths += run.deaths;
      gameStats.totals.respawns += run.respawns;
      gameStats.totals.restarts += run.restarts;
      gameStats.totals.antiIdle += run.antiIdle;
      gameStats.runs.push(run);
      gameStats.runs = gameStats.runs.slice(-50); // 只留最近 50 轮
      delete gameStats.current;
    } else {
      gameStats.current = run; // 进行中的那一轮，统计脚本会单独显示
    }
    gameStats.updatedAt = new Date().toISOString();
    await core.writeJson(statsPath, stats);
  };

  // console.log 在重定向到文件时是块缓冲的，进程结束才落盘 —— 排障时会误以为卡死。
  // 所以轨迹同时用 fs.appendFile 写一份，保证**逐行实时**可见。
  const emit = async (obj) => {
    const line = JSON.stringify({ ms: Date.now() - t0, ...obj });
    await fs.appendFile(logPath, `${line}\n`);
    if (cfg.logFile) {
      try {
        await fs.appendFile(cfg.logFile, `${line}\n`);
      } catch {
        /* 日志写不进去不该影响游玩 */
      }
    }
    console.log(line);
  };

  await emit({
    event: "start", game: key, spaceId: task.spaceId, reused,
    model: cfg.provider.model, steps: cfg.steps, maxMs: cfg.maxMs,
    loadingWaitMs, afterStartMs, loadingRestartAfter,
    hygieneClosed: hygiene?.closedSpaces || [], hygieneKept: hygiene?.kept || [],
  });

  let stepErrors = 0;      // 连续异常步数：无人值守时靠它区分"偶发一下"和"真的坏了"
  let stepErrorTotal = 0;  // 累计异常步数（收尾 summary 里要看，判断这轮到底稳不稳）

  // ---- 跨轮避坑记忆：预置"死按钮" ----
  // 以前学到的"点不动的界面位置"先塞进 inertClicks，省得每一轮都对着同一个死浮层从头再试。
  // 放这里（而非声明处）是因为要用 emit 记一条事件，而 emit 在上面才定义。
  try {
    for (const [fx, fy] of await know.loadDeadSpots(key)) {
      if (inertClicks.length >= inertCap) break;
      inertClicks.push([fx, fy]);
    }
    if (inertClicks.length) await emit({ event: "inert_seeded", count: inertClicks.length });
  } catch { /* 记忆层坏掉不能拖垮主循环 */ }
  for (let i = 0; i < cfg.steps; i++) {
    if (Date.now() - t0 > cfg.maxMs) { stopReason = "time_cap"; break; }
    if (cfg.stopFile && (await core.exists(cfg.stopFile))) { stopReason = "stop_file"; break; }

    // —— 每一步单独兜住：**无人值守长跑时，一次意外异常不该让整轮挂掉**。
    //    记一条 step_error 继续跑；连续失败到上限才收手（否则就成了无限刷屏的假活）。
    try {

    // 知识块按 knowledgeEveryMs 刷新一次（读经验库 + 聚合 + 攻略排序，不必每步重算）
    if (cfg.knowledge !== false && Date.now() - knowledgeAt >= knowledgeEveryMs) await refreshKnowledge();

    // 策略每步都算：decideStrategy 是纯函数、很便宜，但"停滞多久了"这类数字要够新鲜。
    // 只在模式真的变了时才记账 —— 否则日志会被同一种模式刷屏。
    if (cfg.strategy !== false) {
      const now = Date.now();
      const res = strategy.decideStrategy({
        now,
        lifeMs: now - lifeStartAt,
        level: run.lastLevel,
        levelStart: lifeStartLevel,
        sinceLevelUpMs: lastLevelUpAt == null ? null : now - lastLevelUpAt,
        recentDeaths: deathAt.filter((t) => now - t <= strategyDeathWindowMs).length,
        activeMode,
        modeSince,
      }, knowledgeSummary, { minDwellMs: cfg.strategyMinDwellMs ?? 90000 });

      if (res.mode !== activeMode) {
        await emit({
          event: "strategy_change", i, from: activeMode, to: res.mode,
          label: res.label, reason: res.reason, stalled: res.stalled,
        });
        activeMode = res.mode;
        modeSince = now;
        strategyHistory.push(res.mode);
      }
      strategyBlock = strategy.buildStrategyBlock({ ...res, mode: activeMode, label: strategy.MODE_LABEL[activeMode] });
    }

    const s = await core.shot(page, key, `d${i}`);

    // 本步截图的两种形态，都**懒加载**：
    //   b64 —— 喂给 VLM 决策（每步都要）
    //   img —— 解开的像素图，只有真要"像素定位/校正"时才解（zlib 解 1910×842 不便宜）
    let b64 = null;
    let img = null;
    const shotPix = async () => {
      if (!b64) b64 = (await fs.readFile(s.screenshot)).toString("base64");
      if (!img) img = pixels.decodePng(await fs.readFile(s.screenshot));
      return { img, b64 };
    };

    /**
     * 拿一个界面元素的精确位置。三种来源**按可靠性排序**逐个试：
     *   ① 注册表里的实测坐标（有的话）—— 它只是"提示"，交给像素再校正一次；
     *   ② 模型在这一步给出的坐标 —— 用像素**免费**校正（snapPoint），不额外调模型；
     *   ③ 让模型现找（新游戏、没有注册表数据时走这条）。
     * 全部失败才返回 ok:false —— 调用方必须放弃这一步，而不是"随便点一下"。
     */
    const locateButton = async (kind, modelAt, expectSize, extraHint) => {
      const { img: im, b64: bb } = await shotPix();
      const c = { ...uiCtx, img: im, b64: bb };
      // ⚠️ extraHint 为 null 时**不要**传 { hint: null } ——
      //    resolveTarget 用 `extra.hint !== undefined` 判覆盖，null 会把注册表里
      //    实测坐标一并清掉，于是白白退到"逐级二分"（实测一次 44 秒）。
      const r0 = await uiLoc.findOn(page, core, c, kind, extraHint ? { hint: extraHint } : {});
      if (r0.ok && r0.source !== "model") return r0;   // 高置信度来源，直接用
      if (modelAt) {
        // 模型坐标不可信，但"像素免费校正一下"值得一试（不额外调模型）
        const fix = uiLoc.correctPoint(im, modelAt, { expectSize });
        if (fix.ok) return { ok: true, at: fix.at, box: fix.box, source: "model+pixel", why: fix.why };
        if (r0.ok) return r0;
        return { ok: true, at: fix.at, box: fix.box, source: "model", why: fix.why };
      }
      return r0;
    };

    let action = null;
    try {
      action = await vlm.decide(cfg.provider, (await shotPix()).b64, def, { knowledge: knowledgeBlock, strategy: strategyBlock });
      consecutiveFail = 0;
    } catch (err) {
      consecutiveFail += 1;
      await emit({ event: "vlm_fail", i, consecutive: consecutiveFail, error: String(err.message || err) });
      if (consecutiveFail >= 5) { stopReason = "vlm_fail_cap"; break; }
      await page.waitForTimeout(5000);
      continue;
    }

    steps += 1;
    await emit({ event: "decision", i, ...action, screenshot: s.screenshot });

    // ---- 记账：VLM 回报的成果指标 ----
    const st = action.stats || {};
    run.steps += 1;
    if (action.screen === "ingame") run.ingameSteps += 1;
    if (typeof st.level === "number") {
      run.lastLevel = st.level;
      if (run.startLevel == null) run.startLevel = st.level;
      if (lifeStartLevel == null) lifeStartLevel = st.level;   // 本条命第一次看到等级，作为起点
      if (run.bestLevel == null || st.level > run.bestLevel) run.bestLevel = st.level;
      if (prevLevel != null && st.level > prevLevel) {
        const lifeMs = Date.now() - lifeStartAt;
        gameStats.levelUps.push({ at: new Date().toISOString(), from: prevLevel, to: st.level, runId, lifeMs });
        gameStats.levelUps = gameStats.levelUps.slice(-100);
        await emit({ event: "level_up", from: prevLevel, to: st.level, lifeMs });
        lastLevelUpAt = Date.now();   // 重置停滞计时，否则会误判成"一直没升级"
        // 升级速度是策略层的另一个核心信号：记下"从 X 级升到 Y 级花了多久"
        await know.recordLevelUp(key, { runId, from: prevLevel, to: st.level, lifeMs });
      }
      prevLevel = st.level;
    }
    if (Date.now() - lastStatWrite > 20000) {
      lastStatWrite = Date.now();
      await flushStats(false);
    }

    // ---- loading：默认只等，别点。点空气既无效又会把正常的等待打成重启风暴 ----
    // 例外：画面上有可关闭的浮层（教程『继续』、公告『关闭』）时必须点掉它，
    // 否则浮层会一直挡着「开始」按钮，等到天荒地老也进不去。
    if (action.screen === "loading") {
      // 已知点不掉的浮层还挡着 → 多半是把"常驻浮层"误判成了 loading。
      // 真加载时点不点都一样，但按加载路径每次要等 loadingWaitMs（45s 级），代价太大；
      // 所以命中黑名单就只做短等，也不计入 loadingStreak（避免误触发整页重来）。
      const bx = action.clickAt;
      if (bx && inertClicks.some((p) => Math.hypot(p[0] - bx[0], p[1] - bx[1]) < 0.02)) {
        await emit({ event: "click_skipped", i, at: bx, reason: "浮层已知点不掉（loading 分支，只短等）" });
        await page.waitForTimeout(1500);
        continue;
      }

      if (action.clickAt) {
        dismissStreak += 1;
        if (dismissStreak <= dismissCap) {
          // 模型给的坐标常常差几十像素（实测），而"按钮就在这个点附近"是像素能免费验证的：
          // 就地做一次 snapPoint，找得到就用像素质心，找不到就原样用模型坐标。
          const { img: im } = await shotPix();
          const fix = uiLoc.correctPoint(im, action.clickAt, { expectSize: 52 });
          const at = fix.ok ? fix.at : action.clickAt;
          const [cx, cy] = await core.at(page, at[0], at[1]);
          await page.mouse.click(cx, cy, { label: (action.note || "关闭浮层").slice(0, 40) });
          await emit({
            event: "loading_dismiss", i, at, streak: dismissStreak, note: action.note,
            fixed: fix.ok, moved: fix.moved, atModel: fix.ok ? action.clickAt : undefined,
          });
          await page.waitForTimeout(1500);
          continue;
        }
        await emit({ event: "loading_dismiss_cap", i, streak: dismissStreak });
      }

      loadingStreak += 1;
      await emit({ event: "loading", i, streak: loadingStreak, note: action.note });
      if (loadingStreak >= loadingRestartAfter) {
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForTimeout(def.loadMs || 15000);
        await core.runSteps(page, def.entry || []);
        restarts += 1;
        run.restarts += 1;
        loadingStreak = 0;
        dismissStreak = 0;
        await know.recordRestart(key, { screen: "loading", reason: "loading_timeout", runId });
        await emit({ event: "restart", i, screen: "loading_timeout", restarts });
      } else {
        await page.waitForTimeout(loadingWaitMs);
      }
      continue;
    }
    loadingStreak = 0;
    dismissStreak = 0;

    // ---- dead：点绿色「继续」复活。**千万别整页刷新** —— 刷新会丢掉这局攒的花瓣/等级 ----
    if (action.screen === "dead") {
      deadStreak += 1;
      // 只在**首次**发现死亡时记一次账，否则死亡页停留几步就会把一次死亡数成好几次
      if (deadStreak === 1) {
        const cause = st.deathCause || "未知";
        run.deaths += 1;
        run.deathCauses[cause] = (run.deathCauses[cause] || 0) + 1;
        gameStats.deathCauses[cause] = (gameStats.deathCauses[cause] || 0) + 1;
        const livedMs = Date.now() - lifeStartAt;
        await emit({
          event: "death", cause, level: run.lastLevel,
          levelStart: lifeStartLevel, livedMs, strategy: activeMode,
          // 旧字段名保留，老看板/老统计还能读；但口径已修正为"本条命"
          survivalsMs: livedMs,
        });
        deathAt.push(Date.now());
        // 死一条命就落一条经验（这是策略层唯一的学习信号来源）。
        // 带上当时用的打法，之后才能评估"哪种打法真的更有效"。
        await know.recordLife(key, {
          runId, cause, level: run.lastLevel, levelStart: lifeStartLevel, livedMs,
          strategy: activeMode,
        });
      }
      // 页面上通常有两个按钮：绿色「继续」（复活）和灰色「关闭」（关掉弹窗，不能复活）。
      // 「复活按钮长什么样」写在目标词表里（并且**显式排除**灰色的「关闭」），
      // 注册表的 deadRespawnAt 只当提示 —— 所以流程是：
      //   注册表提示 → 模型这一步给的坐标（像素免费校正）→ 让模型现找。
      let respawn = null;
      let source = null;
      let respawnWhy = null;
      try {
        const r = await locateButton("deadRespawn", action.clickAt, 110);
        if (r.ok && r.at) { respawn = r.at; source = r.source; respawnWhy = r.why || null; }
      } catch (err) {
        respawnWhy = String(err.message || err);
      }
      if (!respawn || deadStreak >= 4) {
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForTimeout(def.loadMs || 15000);
        await core.runSteps(page, def.entry || []);
        restarts += 1;
        run.restarts += 1;
        deadStreak = 0;
        lifeStartAt = Date.now();
        lifeStartLevel = null;
        lastLevelUpAt = lifeStartAt;
        await know.recordRestart(key, { screen: "dead", reason: "dead", runId });
        await emit({ event: "restart", i, screen: "dead", restarts, respawn, source, why: respawnWhy });
      } else {
        const [dx, dy] = await core.at(page, respawn[0], respawn[1]);
        await page.mouse.click(dx, dy, { label: "复活" });
        await page.waitForTimeout(afterStartMs);
        await emit({ event: "dead_respawn", i, at: respawn, source, streak: deadStreak, why: respawnWhy });
        run.respawns += 1;
        lifeStartAt = Date.now();
        lifeStartLevel = null;   // 复活后等级会重算，下一个观测值即本条命的起点
        lastLevelUpAt = lifeStartAt;
      }
      continue;
    }
    deadStreak = 0;

    // ---- menu：优先只点一下「开始」，别动不动整页重来 ----
    if (action.screen === "menu") {
      menuStreak += 1;
      // 「开始」按钮的位置同样交给定位层：注册表实测值 / 上一轮学到的值 / 模型这一步给的坐标
      // 都只是**提示**，最终由像素校正（并且验过就写进 ui-cache.json）。
      const learnedAt = learned[key]?.menuStartAt || null;
      let startAt = null;
      let source = null;
      try {
        const r = await locateButton("menuStart", action.startAt, 110, learnedAt);
        if (r.ok && r.at) { startAt = r.at; source = r.source; }
      } catch (err) {
        startAt = action.startAt || learnedAt || def.menuStartAt || null;
        source = "fallback";
      }

      if (!startAt || menuStreak >= 4) {
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForTimeout(def.loadMs || 15000);
        await core.runSteps(page, def.entry || []);
        restarts += 1;
        run.restarts += 1;
        menuStreak = 0;
        await know.recordRestart(key, { screen: "menu", reason: "menu", runId });
        await emit({ event: "restart", i, screen: action.screen, restarts, startAt, source });
      } else {
        const [x, y] = await core.at(page, startAt[0], startAt[1]);
        await page.mouse.click(x, y, { label: "点击开始" });
        await page.waitForTimeout(afterStartMs);
        await emit({ event: "menu_click", i, at: startAt, source, streak: menuStreak });
      }
      continue;
    }

    menuStreak = 0;

    // ---- 进阶：定期把天赋点花掉 ----
    // 插在"确认在对局中"这个位置：loading / dead / menu 三段都已经 continue 走了。
    // 这点很重要 —— 左下角那三个方块在别的界面含义完全不同，在主菜单上乱点会点出别的东西。
    // 分配成功后直接 continue：面板刚开合过，画面状态得重新判读，不拿这一步去打架。
    if (cfg.talents !== false && Date.now() - lastTalentAt >= talentEveryMs) {
      // 先把计时器推到"短重试"档：这样万一这整段抛异常（或者面板没打开），
      // 也只是 30 秒后再来一次，而**不会每一步都去点 [X]**。
      // 面板真的打开了，下面再把它推满一整轮。
      lastTalentAt = Date.now() - talentEveryMs + talentRetryMs;
      try {
        const r = await talents.allocateTalents(page, def, core, {
          key, vlm, provider: cfg.provider, cachePath: uiCachePath, ctx: uiCtx,
        });
        if (r.opened) lastTalentAt = Date.now();
        if (r.attempted) {
          talentsTotal += r.allocated;
          await emit({ event: "talents", i, ...r });
          await flushStats(false);
          if (r.allocated > 0) continue;
        }
      } catch (err) {
        await emit({ event: "talents_fail", i, error: String(err.message || err) });
      }
    }

    // ---- 进阶：定期换装（只换"确实更强"的几张）----
    // 时机很关键：换装要打开背包、站着不动读图认卡，前后可能几十秒 ——
    // 挑**刚复活**的那一刻做（新一条命刚开始，附近怪最少），绝不在打了一半的时候开面板。
    // 代价是"要等到下一次复活才换"，而 dsh 本来就死得勤，这点延迟无所谓。
    if (cfg.loadout === true && Date.now() - lastLoadoutAt >= loadoutEveryMs) {
      const lifeMsNow = Date.now() - lifeStartAt;
      const freshMs = cfg.loadoutFreshMs ?? 90000;
      if (lifeMsNow > freshMs) {
        if (!loadoutWaiting) {
          loadoutWaiting = true;
          await emit({ event: "loadout_wait", i, lifeMs: lifeMsNow, reason: "不是刚复活，等新的一条命再换装（换装要站着不动开面板）" });
        }
      } else {
        loadoutWaiting = false;
        // 先推到短重试档：万一这一段抛异常/没打开背包，也只是 30s 后再来
        lastLoadoutAt = Date.now() - loadoutEveryMs + loadoutRetryMs;
        try {
          const r = await loadoutMod.autoEquip(page, def, core, {
            key, vlm, provider: cfg.provider, cachePath: uiCachePath,
          });
          if (r.scanned) lastLoadoutAt = Date.now();
          if (r.attempted) {
            loadoutTotal += r.applied;
            await emit({ event: "loadout", i, ...r });
            await flushStats(false);
            if (r.applied > 0) continue;   // 刚开合过面板，这一步不拿去打架
          }
        } catch (err) {
          await emit({ event: "loadout_fail", i, error: String(err.message || err) });
        }
      }
    }

    // 点掉界面元素（教程弹窗等）—— 不点掉它会一直挡着画面。
    // 但有些浮层是「死」的：按钮画出来了却不响应（florr.io 的教程『继续』实测如此，
    // 39×19px 的小按钮，点正中心也没反应）。那就别再一遍遍点它 —— 记进 inertClicks
    // 在后续步骤里忽略，把步数留给真正的游玩，而不是耗在一个点不动的浮层上。
    if (action.clickAt) {
      // 同样先做一次免费校正：模型说"点这里"，但按钮的真实位置由像素定。
      const { img: im } = await shotPix();
      const fix = uiLoc.correctPoint(im, action.clickAt, { expectSize: 52 });
      const at = fix.ok ? fix.at : action.clickAt;
      const [ax, ay] = at;
      const near = (p) => p && Math.hypot(p[0] - ax, p[1] - ay) < 0.02;
      if (inertClicks.some(near)) {
        await emit({ event: "click_skipped", i, at, reason: "浮层已知点不掉，忽略" });
      } else {
        clickRepeat = near(lastClickAt) ? clickRepeat + 1 : 1;
        lastClickAt = at;
        if (clickRepeat > clickGiveUpAfter) {
          inertClicks.push([ax, ay]);
          if (inertClicks.length > inertCap) inertClicks.splice(0, inertClicks.length - inertCap);
          // 写进跨轮记忆：下一轮开局就把这个位置预置成"点不动"，不再重试
          await know.recordInert(key, { fx: ax, fy: ay, tries: clickRepeat, screen: action.screen, runId });
          await emit({ event: "click_ineffective", i, at, tries: clickRepeat });
        } else {
          const [cx, cy] = await core.at(page, ax, ay);
          await page.mouse.click(cx, cy, { label: (action.note || "点击界面").slice(0, 40) });
          await emit({ event: "click_ui", i, at, tries: clickRepeat, fixed: fix.ok, moved: fix.moved });
          await page.waitForTimeout(600);
        }
      }
    }

    // 空转保护：角色居中类游戏里，aim 贴着中心 = 站着不动。
    // 模型有很强的"原地待机"倾向（实测连续 21 步全给 [0.5,0.5]），
    // 而原地不动既不长经验、也躲不开怪，所以连续贴中心就强制随机改向探索。
    // 注意：**攻击键 hold 要保留** —— 之前只在 hold===0 时才改向，
    // 结果模型一边按住攻击一边站桩，一直待在原地。
    if (isCentered(def) && action.aim) {
      const dx = action.aim[0] - 0.5;
      const dy = action.aim[1] - 0.5;
      if (Math.hypot(dx, dy) < 0.08) {
        centerStreak += 1;
        if (centerStreak >= 2) {
          const ang = Math.random() * Math.PI * 2;
          action.aim = [core.clamp01(0.5 + 0.32 * Math.cos(ang)), core.clamp01(0.5 + 0.32 * Math.sin(ang))];
          action.note = `${action.note} [连续 ${centerStreak} 步原地，已改向探索]`.trim();
          // 只在一次"原地不动"事件刚触发时（streak===2）记一条，避免每个后续步都写一条刷爆记忆
          if (centerStreak === 2) {
            await know.recordStall(key, { streak: centerStreak, screen: action.screen, runId });
          }
          await emit({ event: "anti_idle", i, to: action.aim, streak: centerStreak });
          run.antiIdle += 1;
        }
      } else {
        centerStreak = 0;
      }
    }

    if (action.aim) {
      const [x, y] = await core.at(page, action.aim[0], action.aim[1]);
      await page.mouse.move(x, y, { label: (action.note || "aim").slice(0, 40) });
    }
    if (action.hold > 0) {
      await page.mouse.down(); // down/up 不接受 label
      await page.waitForTimeout(action.hold);
      await page.mouse.up();
    }
      await page.waitForTimeout(cfg.intervalMs);
      stepErrors = 0;   // 完整走完一步 → 连续失败计数清零
    } catch (err) {
      // 单步异常：绝不让它把整轮带走。可能是页面刚好在切场景、鼠标落在了不可点的地方、
      // 或者浏览器短暂掉线 —— 这些歇一下就会自己好。
      stepErrors += 1;
      stepErrorTotal += 1;
      await emit({ event: "step_error", i, consecutive: stepErrors, error: String(err?.message || err) });
      if (stepErrors >= (cfg.stepErrorCap ?? 8)) { stopReason = "step_error_cap"; break; }
      await page.waitForTimeout(cfg.stepErrorWaitMs ?? 3000).catch(() => {});
    }
  }

  // 收尾：这一条命如果**没死**（时间到/用户叫停），也要记一笔 —— 否则只有"怎么死的"，
  // 缺了"活下来时能撑多久、升了几级"，经验库里就只剩负面样本，策略会越学越怂。
  if (run.ingameSteps > 0) {
    await know.recordLife(key, {
      runId, cause: null, level: run.lastLevel, levelStart: lifeStartLevel,
      livedMs: Date.now() - lifeStartAt, survived: true, strategy: activeMode,
    });
  }
  await know.prune(key, cfg.experienceMax ?? 2000);
  await know.pruneMistakes(key, cfg.mistakeMax ?? 3000);

  await flushStats(true);

  const summary = {
    game: key, spaceId: task.spaceId, runId, stopReason, steps, restarts,
    elapsedMs: Date.now() - t0, logPath, summaryPath, latestScreenshot: `${dir}/latest.png`,
    // 本轮成果
    deaths: run.deaths, respawns: run.respawns, antiIdle: run.antiIdle,
    stepErrors: stepErrorTotal,   // 这轮一共踩了几次单步异常（0 = 全程顺畅）
    startLevel: run.startLevel, bestLevel: run.bestLevel, lastLevel: run.lastLevel,
    ingameSteps: run.ingameSteps, deathCauses: run.deathCauses, statsPath,
    talentsAllocated: talentsTotal,
    loadoutApplied: loadoutTotal,
    // 策略层的落点：跑完能直接看到"这局用了哪些打法、最后停在哪个"
    strategyModes: [...new Set(strategyHistory)], finalStrategy: activeMode,
  };
  await fs.writeFile(summaryPath, JSON.stringify(summary, null, 2));
  await emit({ event: "end", ...summary });
  return summary;
}
