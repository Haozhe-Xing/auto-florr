// auto-model / router.mjs —— 模型自动调度层（**这里是唯一真值，dsh 直接用它**）。
//
// 解决三个问题（原来都散在调用方里，或者干脆没人管）：
//   ① 多线程：多个请求要能同时打出去，但不能把模型打爆 —— 每个模型有并发上限。
//   ② 看压力分配：选"当前最闲"的模型，而不是固定一个；延迟用 EWMA 记着，同样闲时挑快的。
//   ③ 失败切换：某个模型报错/超时就把它**冷却**（指数退避），立刻换下一个重试，
//      而不是让整步决策挂掉。
//
// 设计取舍：
//   - 这里**不发网络请求**。它只负责"给你一个能用的模型 + 记健康度"，真正的 HTTP 由
//     调用方在 task 里发。这样整个调度器是纯逻辑、能脱离网络单测。
//   - 失败判定交给调用方抛异常：抛了就算失败，返回了就算成功。不猜返回内容
//     （所以"模型回了合法 HTTP 200 但是一坨解析不了的垃圾"，调用方 throw 一下也算失败）。

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DEFAULTS = {
  maxConcurrency: 2,        // 单个模型的并发上限
  timeoutMs: 30000,         // 单次调用超时
  cooldownMs: 15000,        // 失败后首次冷却时长
  cooldownMaxMs: 300000,    // 冷却上限（5 分钟）
  attempts: 3,              // 一次调用最多试几个模型
  queueTimeoutMs: 10000,    // 全忙时最多等多久
  queuePollMs: 50,
  latencyAlpha: 0.3,        // 延迟 EWMA 平滑系数
  mode: "balanced",         // 选模策略：balanced | quality | speed（见 pick 的注释）
};

/**
 * 把 providers 配置里的 { provider: { api, model, models[] } } 摊平成"模型池"。
 * 一个 endpoint 下的多个模型，各自算一个池成员（它们的压力是分开记的）。
 *
 * models 里可以写字符串，也可以写 { name, maxConcurrency, weight } 做单独配置。
 */
export function expandPool(cfg = {}) {
  const providers = cfg.providers || {};
  const out = [];
  for (const [pname, p] of Object.entries(providers)) {
    if (!p?.api) continue;
    const raw = Array.isArray(p.models) && p.models.length ? p.models : [p.model].filter(Boolean);
    for (const m of raw) {
      const name = typeof m === "string" ? m : m?.name;
      if (!name) continue;
      const over = (typeof m === "object" && m) || (p.modelOverrides?.[name]) || {};
      out.push({
        key: `${pname}:${name}`,
        provider: pname,
        api: p.api,
        model: name,
        maxTokens: p.maxTokens,
        maxConcurrency: over.maxConcurrency ?? p.maxConcurrency ?? DEFAULTS.maxConcurrency,
        timeoutMs: over.timeoutMs ?? p.timeoutMs ?? DEFAULTS.timeoutMs,
        weight: over.weight ?? p.weight ?? 1,
      });
    }
  }
  return out;
}

const withTimeout = (p, ms) =>
  new Promise((res, rej) => {
    if (!Number.isFinite(ms)) return p.then(res, rej);
    const t = setTimeout(() => rej(new Error(`调用超时 ${ms}ms`)), ms);
    p.then((v) => { clearTimeout(t); res(v); }, (e) => { clearTimeout(t); rej(e); });
  });

/**
 * 建一个调度器。
 * @param cfg  providers 配置（{ providers: { 名字: { api, model, models[] } } }）
 * @param opts 覆盖默认策略
 */
export function createRouter(cfg = {}, opts = {}) {
  const D = { ...DEFAULTS, ...(cfg.router || {}), ...opts };
  const pool = expandPool(cfg).map((e) => ({
    ...e,
    inFlight: 0,
    failStreak: 0,
    cooldownUntil: 0,
    ewma: null,      // 延迟 EWMA（毫秒）
    ok: 0,
    fail: 0,
  }));

  /** 压力 = 在飞请求 / 并发上限。0 = 完全空闲，1 = 满了。 */
  const pressure = (e) => e.inFlight / Math.max(1, e.maxConcurrency);
  const healthy = (e) => Date.now() >= e.cooldownUntil;
  const has = (e) => healthy(e) && e.inFlight < e.maxConcurrency;

  /**
   * 挑一个能用的模型。排序规则由 mode 决定 —— **这个选择很要紧**，踩过的坑写在下面：
   *
   *  - balanced（默认）：压力小 → 延迟低 → 权重高。
   *    适合"批量并发、谁快谁干"的场景。
   *  - quality：权重高 → 压力小 → 延迟低。
   *    **画质/准确率敏感的场景必须用这个**（比如游戏决策、文档抽取）。
   *    原因：单个顺序调用时所有模型压力都是 0，balanced 会退化成"纯比延迟"，
   *    于是又快又弱的小模型（qwen2.5vl:3b）会**永远**被选中 —— 主力大模型一次都用不上，
   *    输出质量直接塌掉。quality 模式下只要强模型还有余量就一定用强的，
   *    压力只在"同权重"和"强模型已满（不进候选）"时才起作用。
   *  - speed：延迟低 → 压力小 → 权重高。纯低延迟场景。
   */
  function pick() {
    const cands = pool.filter(has);
    if (!cands.length) return null;
    const byPressure = (a, b) => pressure(a) - pressure(b);
    const byLatency = (a, b) => (a.ewma ?? Infinity) - (b.ewma ?? Infinity);
    const byWeight = (a, b) => (b.weight ?? 1) - (a.weight ?? 1);
    const order =
      D.mode === "quality" ? [byWeight, byPressure, byLatency]
      : D.mode === "speed" ? [byLatency, byPressure, byWeight]
      : [byPressure, byLatency, byWeight];
    cands.sort((a, b) => {
      for (const cmp of order) {
        const d = cmp(a, b);
        if (d !== 0) return d;
      }
      return 0;
    });
    return cands[0];
  }

  /** 等到一个模型空出来（全忙时的背压），有上限，不会死等。 */
  async function waitForSlot(deadline) {
    while (Date.now() < deadline) {
      const e = pick();
      if (e) return e;
      await sleep(D.queuePollMs);
    }
    return null;
  }

  /**
   * 跑一次任务，失败自动换模型重试。
   * @param task (entry) => Promise<any>   抛异常 = 这个模型失败
   * @returns { result, entry, attempts }
   */
  async function run(task, runOpts = {}) {
    const attempts = runOpts.attempts ?? D.attempts;
    const deadline = Date.now() + (runOpts.queueTimeoutMs ?? D.queueTimeoutMs);
    const errors = [];

    for (let k = 1; k <= attempts; k++) {
      const e = pick() || (await waitForSlot(deadline));
      if (!e) break;

      e.inFlight += 1;
      const t0 = Date.now();
      try {
        const result = await withTimeout(Promise.resolve().then(() => task(e)), e.timeoutMs);
        const dt = Date.now() - t0;
        e.inFlight -= 1;
        e.ok += 1;
        e.failStreak = 0;
        e.ewma = e.ewma == null ? dt : e.ewma * (1 - D.latencyAlpha) + dt * D.latencyAlpha;
        return { result, entry: e, attempts: k };
      } catch (err) {
        const dt = Date.now() - t0;
        e.inFlight -= 1;
        e.fail += 1;
        e.failStreak += 1;
        // 指数退避：连续失败越多，冷却越久（但有上限）
        e.cooldownUntil = Date.now() + Math.min(D.cooldownMaxMs, D.cooldownMs * 2 ** (e.failStreak - 1));
        // ⚠️ 失败**不更新** ewma（踩过的坑）：失败往往来得特别快（404 只要几十毫秒），
        //    要是把失败耗时算进延迟，这个烂模型反而会变成"最快"的、冷却一过又被优先选中。
        //    ewma 只统计成功调用的耗时；失败只影响 cooldown / failStreak。
        errors.push({ key: e.key, error: String(err?.message ?? err), ms: dt });
      }
    }

    const err = new Error(
      errors.length
        ? `模型调用失败，已试 ${errors.length} 个：${errors.map((x) => `${x.key}(${x.error})`).join(" | ")}`
        : "没有可用模型（全在冷却或全忙）"
    );
    err.errors = errors;
    throw err;
  }

  /**
   * 并发跑一批：`concurrency` 个并发，每个 item 走一次 run（同样带失败切换）。
   * 用于"一次要问模型好几件事"的场景。
   */
  async function map(items, fn, runOpts = {}) {
    const workers = Math.max(1, runOpts.concurrency ?? 1);
    const list = [...items];
    const out = new Array(list.length);
    let cursor = 0;
    const worker = async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= list.length) return;
        out[idx] = await run((e) => fn(list[idx], e, idx), runOpts);
      }
    };
    await Promise.all(Array.from({ length: Math.min(workers, list.length) }, worker));
    return out;
  }

  const stats = () => pool.map((e) => ({
    key: e.key, model: e.model, provider: e.provider,
    inFlight: e.inFlight, maxConcurrency: e.maxConcurrency,
    pressure: Number(pressure(e).toFixed(3)),
    cooling: !healthy(e), ok: e.ok, fail: e.fail,
    ewmaMs: e.ewma == null ? null : Math.round(e.ewma),
  }));

  return { run, map, pick, stats, pool, defaults: D };
}
