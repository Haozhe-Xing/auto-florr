// ego-game-daemon / test-sidetasks.mjs —— 「旁路任务队列」回归测试（2026-09-24）。
//
// 要治的病（用户 2026-09-24 的要求："把不同的任务拆开，让模型并行"）：
//   原来主循环是 截图 → 决策 → **等认名** → 等区域命名 → ...，
//   认名和决策是同一帧上互不相干的两件事，却串在同一个 await 链上，
//   每步墙钟 = 决策(≈9s) + 认名(≈9s)，而它们本可以只花 max(9s, 9s)。
//
// 本套测**离线**钉住四件决定成败的事：
//   ① 登记不执行 —— schedule 之后关键路径必须**零等待**；
//   ② 失败不冒泡 —— 旁路任务炸了，drain 必须正常返回，不能污染主循环；
//   ③ emit 不并发写坏 jsonl —— 并发 append 同一文件会交错写坏行；
//   ④ 并发上限真的生效 —— 并发路数超过模型池的 maxConcurrency 时，
//      多余的请求只会在 router 里排队然后被"没有可用模型"打回来（见 sidetasks 顶部注释）。
// 不测真模型（那属于 -live 套件）。

import { createSideQueue, runBatch } from "./sidetasks.mjs";

let pass = 0, fail = 0;
const ok = (cond, label, detail = "") => {
  if (cond) { pass++; console.log(`  ✓ ${label}${detail ? "  " + detail : ""}`); }
  else { fail++; console.log(`  ✗ ${label}${detail ? "  " + detail : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log("\n【1】登记不执行 —— 关键路径零等待");
{
  const log = [];
  const q = createSideQueue({ emit: async (o) => log.push(o) });
  let ran = false;
  q.schedule("hud", async () => { await sleep(80); ran = true; });
  ok(ran === false, "schedule 之后任务**没有**立刻执行（否则等于没拆开）");
  ok(q.hasPending() === true, "任务挂在队列上，等主循环在关键路径之后收");
  await sleep(50);
  ok(ran === false, "主循环继续跑的那 50ms 里它也没被执行");
  const r = await q.drain();
  ok(ran === true, "drain 之后才真正跑");
  ok(r.ran === 1, "drain 返回跑了几条");
  ok(q.hasPending() === false, "跑完队列清空（避免下一轮重复执行）");
  ok(q.stats().finished === 1, "统计：已完成 1 条");
}

console.log("\n【2】失败不冒泡 —— 旁路炸了主循环照走");
{
  const log = [];
  const q = createSideQueue({ emit: async (o) => log.push(o) });
  const boom = async () => { throw new Error("网关 502"); };
  const fine = async () => "ok";
  q.schedule("bad", boom);
  q.schedule("good", fine);
  let threw = null;
  let r = null;
  try {
    r = await q.drain();
  } catch (e) {
    threw = e;
  }
  ok(threw === null, "drain 不抛异常（旁路任务失败 = 这一帧没读到，不是故障）");
  ok(r && r.ran === 2 && r.failed === 1, "两条都跑了，其中失败 1 条");
  const bad = log.find((o) => o.event === "side_task" && o.name === "bad");
  ok(!!bad && bad.ok === false, "失败留痕 side_task.ok=false");
  ok(!!bad && /网关 502/.test(bad.error || ""), "失败原因记账（不静默）");
  const good = log.find((o) => o.event === "side_task" && o.name === "good");
  ok(!!good && good.ok === true, "同一批里好的那条照样记账");
}

console.log("\n【3】超时 —— 卡住的旁路不能拖住下一步");
{
  const q = createSideQueue({ emit: async () => {}, budgetMs: 60, totalMs: 3000 });
  let finishedFlag = false;
  q.schedule("slow", async () => { await sleep(400); finishedFlag = true; });
  const t0 = Date.now();
  const r = await q.drain();
  const dt = Date.now() - t0;
  ok(dt < 400, `drain 在预算内返回（${dt}ms < 400ms）`);
  ok(r.timedOut === 1, "超时计数 +1");
  ok(finishedFlag === false, "超时后**不取消**底层请求（HTTP 取消不了），只是不再等它");
  ok(q.hasPending() === false, "超时的任务也被移出队列，下轮不会重复跑");
  const log = [];
  const q2 = createSideQueue({ emit: async (o) => log.push(o), budgetMs: 60 });
  q2.schedule("slow", async () => { await sleep(300); });
  await q2.drain();
  const ev = log.find((o) => o.name === "slow");
  ok(!!ev && ev.ok === "timeout", "超时单独记为 ok:\"timeout\"（是慢不是错，别混淆）");
}

console.log("\n【4】emit 串行化 —— 并发写同一个 jsonl 不能写坏行");
{
  // 模拟 appendFile：一次写入内部有多次 I/O（这里故意切成 3 段 + 让出事件循环）。
  // 如果 emit 被并发调用，各任务的"段"就会交错咬合，落盘的每一行都变成半截 JSON ——
  // 而这正是无人值守时最难发现的一种损坏：文件能读、行数也对，只有 dashboard 逐行解析时
  // 会莫名少几条。
  const sink = [];
  let chain = Promise.resolve();
  let writes = 0;
  const fakeEmit = (obj) => {
    const body = JSON.stringify(obj) + "\n";
    chain = chain.then(async () => {
      await sleep(0); sink.push(body.slice(0, 12));
      await sleep(0); sink.push(body.slice(12, 40));
      await sleep(0); sink.push(body.slice(40));
      writes += 1;
    });
    return chain;
  };
  const q = createSideQueue({ emit: fakeEmit, limit: 4 });
  for (let k = 0; k < 6; k++) {
    q.schedule("t" + k, async () => { await sleep(1); return k; });
  }
  await q.drain();
  await chain;
  ok(writes === 6, "6 条都写了日志（emit 一条都没丢）");
  const lines = sink.join("").trim().split("\n");
  ok(lines.length === 6, `落盘 6 行（实际 ${lines.length}）`);
  let allJson = true;
  for (const s of lines) {
    try { JSON.parse(s); } catch { allJson = false; }
  }
  ok(allJson, "每一行都能单独解析成 JSON（并发写坏行的典型症状是整行解析失败）");
}

console.log("\n【5】并发上限 —— 别把并发路数堆到模型池装不下");
{
  const order = [];
  const q = createSideQueue({ emit: async () => {}, limit: 2 });
  for (let k = 0; k < 6; k++) {
    const n = k;
    q.schedule("j" + k, async () => { order.push("begin" + n); await sleep(40); order.push("end" + n); });
  }
  await q.drain();
  const begin = order.filter((x) => x.startsWith("begin")).length;
  // "在跑"= 已 begin 且还没 end。用 live 计数（不能数"前面有几个 begin"——
  // 那些早 end 的不算，否则会把 6 路全算成同时在线）。
  let live = 0, maxLive = 0;
  for (const x of order) {
    if (x.startsWith("begin")) { live += 1; maxLive = Math.max(maxLive, live); }
    else live -= 1;
  }
  ok(maxLive <= 2, `同框最多 2 路在跑（实测峰值 ${maxLive}）`);
  ok(begin === 6, "6 条一个都没漏");
  ok(order[0] === "begin0" && order[1] === "begin1", "前两条立刻起跑（并行生效，不是排队）");
}

console.log("\n【6】drain 总预算 —— 整批卡住时也不能无限等");
{
  const q = createSideQueue({ emit: async () => {}, limit: 4, totalMs: 120 });
  for (let k = 0; k < 8; k++) q.schedule("h" + k, async () => { await sleep(500); });
  const t0 = Date.now();
  await q.drain();
  const dt = Date.now() - t0;
  ok(dt < 800, `总预算生效：${dt}ms 就返回（没有干等到最后一条）`);
}

console.log("\n【7】runBatch —— 直接并发一批的简化入口");
{
  const out = await runBatch([1, 2, 3, 4], { limit: 2, map: async (x) => x * 2 });
  ok(JSON.stringify(out) === "[2,4,6,8]", "runBatch 按序返回映射结果");
  const out2 = await runBatch([1, 2], { limit: 1, map: async (x) => { if (x === 1) throw new Error("x"); return x; } });
  ok(out2[0] === null && out2[1] === 2, "runBatch 单条失败不影响其它（降级为 null）");
}

console.log("\n【8】空队列 —— 大多数步骤根本没有旁路任务");
{
  const q = createSideQueue({ emit: async () => {} });
  const r = await q.drain();
  ok(r.ran === 0, "空队列 drain 立即返回，不产生任何事件");
  ok(q.stats().pending === 0, "空队列统计正常");
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
