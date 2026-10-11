// sidetasks —— 「旁路任务队列」：把**只读**的慢任务（认名、区域命名…）从主循环的关键路径上摘下来，
// 让它们和**决策模型调用**（同一帧）真正并发。
//
// 为什么要有这个东西（2026-09-24 按用户要求"把任务拆开，让模型并行"做的改造）：
//
//   原来的主循环长这样 —— 截图 → 决策 → 记账 → **等认名** → 等区域命名 → ... → 点击。
//   「等认名」这一步的模型调用和「决策」是**同一帧上互不相干的两件事**，却因为写在
//   同一个 await 链上而被串起来。于是每一步的墙钟 ≈ 决策(9s) + 认名(9s) + ...，
//   而它们本可以只花 max(9s, 9s)。
//
//   ⚠️ 但**不是所有任务都能搬走**，这条边界是这次改造唯一必须守住的：
//     · 能搬（只读，不碰页面）：认名、区域命名 —— 它们只截图 + 问模型 + 记账，
//       页面上有没有人同时点鼠标**完全无所谓**。
//     · 不能搬（会改页面状态）：天赋分配、配装、数值扫描 —— 它们要开/关面板、拖拽花瓣，
//       和"这一步的点击"抢同一块画布，并行只会变成"点在哪一个都不确定"。
//     · 也不能搬：决策本身 —— 它产出这一步要点的坐标，点了才 proceeds。
//
//   所以这里只解决"只读慢任务"，并且**默认不阻塞关键路径**：点击/攻击照旧，
//   旁路任务在 hold 等待之后才被 drain。
//
// 三个刻意的设计：
//   ① **emit 串行化**：drain 会并发跑好几个任务，而 emit 是往同一个 jsonl 里 appendFile。
//      并发 append 同一文件会**交错写坏行**（每行不是一次 write 完成的），
//      所以这里把所有 emit 排成一条 Promise 链。
//   ② **每个任务带超时**：模型网关抖动起来能卡到几十秒，side 任务卡住不该拖住下一步。
//      超时后**不取消**它（HTTP 请求取消不了），只是在 drain 里不再等它。
//   ③ **失败绝不冒泡**：旁路任务失败 = "这一帧没读到"，与项目里其它可观测子系统的
//      做法一致 —— 记账而不中断（见 petal_names_skipped / zone_named 那些注释）。

/**
 * 给一个 Promise 加墙上时钟。
 * ⚠️ **原样透传结果**，不要顺手包一层 —— 调用方靠 `r === "ok"` / `r.err` 判别成败，
 *   多包一层（比如再 `.then(v => ({v}))`）会让 `{err}` 变成 `{v:{err}}`，
 *   判断永远落空，于是**失败被静默记成成功**（测试里就是这样露的馅）。
 */
const withTimeout = (p, ms) => {
  let timer = null;
  const guard = new Promise((res) => {
    timer = setTimeout(() => res({ __timeout: true }), ms);
  });
  return Promise.race([Promise.resolve(p), guard]).then(
    (v) => { if (timer) clearTimeout(timer); return v; },
    (e) => { if (timer) clearTimeout(timer); throw e; }
  );
};

/**
 * @param opts.emit  (obj) => Promise<void>  主循环的 emit（写 jsonl + console）
 * @param opts.limit 并发上限。默认 2 —— 和模型池的 maxConcurrency 对齐：
 *   并发超过模型池能同时服务的路数时，多余的请求只会在 router 里排队，
 *   等到 queueTimeoutMs 被"没有可用模型"直接打回来。并发路数不是越多越好。
 * @param opts.budgetMs 单个旁路任务的墙钟上限
 * @param opts.totalMs  drain 的总墙钟上限（超时就先返回，剩下的下一轮再收）
 */
export function createSideQueue(opts = {}) {
  const emit = typeof opts.emit === "function" ? opts.emit : async () => {};
  const limit = Number(opts.limit) > 0 ? Number(opts.limit) : 2;
  const budgetMs = Number(opts.budgetMs) > 0 ? Number(opts.budgetMs) : 90000;
  const totalMs = Number(opts.totalMs) > 0 ? Number(opts.totalMs) : 45000;

  // emit 串行化（见上面 ①）：所有写日志都排在这条链上。
  let chain = Promise.resolve();
  const emitSeq = (obj) => {
    chain = chain.then(() => emit(obj)).catch(() => {});
    return chain;
  };

  const pending = [];       // 还没被 drain 的任务
  let scheduled = 0;        // 累计登记数（给 summary 用）
  let finished = 0;
  let failed = 0;
  let timedOut = 0;

  /** 登记一个旁路任务。此时**不执行**，也不阻塞任何人。 */
  function schedule(name, fn, note) {
    if (typeof fn !== "function") return;
    scheduled += 1;
    pending.push({ name, fn, note, at: Date.now() });
  }

  /** 有没有还没收尾的任务（给主循环判断"这一步是不是还有事没做完"）。 */
  const hasPending = () => pending.length > 0;

  /**
   * 把登记好的任务跑完。
   * ⚠️ 它**只应该在关键路径之后**（点击/hold 之后）被调用 —— 放在前面等于没有并行。
   */
  async function drain() {
    if (!pending.length) return { ran: 0, failed: 0, timedOut: 0 };
    const batch = pending.splice(0, pending.length);
    const t0 = Date.now();
    const deadline = t0 + totalMs;

    const workers = Math.max(1, Math.min(limit, batch.length));
    let cursor = 0;
    const worker = async () => {
      while (cursor < batch.length) {
        if (Date.now() > deadline) return;      // 总预算到了，剩下的留给下一轮
        const it = batch[cursor++];
        const started = Date.now();
        // ⚠️ 这里**先把自己兜成"永不 reject"的返回值**（成功 → ok 字符串，失败 → {err}），
        //    再交给 withTimeout。顺序反了会出事故：先套 withTimeout、再在它外层 catch 的话，
        //    它的 race 分支收不到 reject，错误被包成 `{v:{__err}}` 一层，判断就永远落空 ——
        //    线上表现为**失败被记成成功**（不报错、不告警、只是那一次读数凭空消失）。
        const r = await withTimeout(
          // 先把 fn 的成败**翻译成一个永不 reject 的值**：成功 "ok" / 失败 { err }。
          // 这样超时与失败就能靠 `r` 的形状区分开，不用碰 AbortController。
          Promise.resolve().then(it.fn).then(() => "ok", (e) => ({ err: e })),
          budgetMs
        );
        const ms = Date.now() - started;
        if (r && r.__timeout) {
          timedOut += 1;
          finished += 1;
          // 超时不写 error：它不是失败，是"还在跑"。记一条，否则整轮下来没人知道
          // 旁路任务到底是被拦下了还是压根没跑。
          await emitSeq({ event: "side_task", name: it.name, ok: "timeout", ms, note: it.note });
        } else if (r && r.err) {
          failed += 1;
          finished += 1;
          await emitSeq({
            event: "side_task", name: it.name, ok: false, ms, note: it.note,
            error: String(r.err?.message || r.err).slice(0, 160),
          });
        } else {
          finished += 1;
          await emitSeq({ event: "side_task", name: it.name, ok: true, ms, note: it.note });
        }
      }
    };
    await Promise.all(Array.from({ length: workers }, worker));
    return { ran: batch.length, failed, timedOut };
  }

  const stats = () => ({ scheduled, finished, failed, timedOut, pending: pending.length, limit });

  return { schedule, drain, hasPending, stats };
}

/** 给回归测试用的纯函数：把一块 fn 数组按并发上限跑完，返回结果。 */
export async function runBatch(items, { limit = 2, map = (x) => x } = {}) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Math.max(1, Math.min(limit, items.length));
  const worker = async () => {
    while (cursor < items.length) {
      const k = cursor++;
      try {
        out[k] = await map(items[k], k);
      } catch {
        out[k] = null;
      }
    }
  };
  await Promise.all(Array.from({ length: workers }, worker));
  return out;
}
