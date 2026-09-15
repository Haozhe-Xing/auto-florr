// auto-model / test-router.mjs —— 模型调度器的回归测试。
//
// 为什么必须测：调度器判错**不会抛异常**，只会悄悄变慢或一直用那个烂模型。
// 所以这里用假 task（不发网络）把"挑谁、并发多少、挂了怎么办"全部钉死。
//
// 跑法：node test-router.mjs

import { createRouter, expandPool } from "./router.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log("  ✓ " + name); }
  else { fail++; console.log("  ✗ " + name + "  " + extra); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const CFG = {
  providers: {
    local: { api: "http://example.invalid/v1", maxTokens: 200, model: "m1", models: ["m1", "m2", "m3"] },
  },
};

console.log("[1] 模型池展开");
const pool = expandPool(CFG);
ok("3 个模型各成一个池成员", pool.length === 3, String(pool.length));
ok("key 带 provider 前缀", pool[0].key === "local:m1", pool[0]?.key);
ok("缺省并发上限生效", pool[0].maxConcurrency === 2, String(pool[0].maxConcurrency));

console.log("[2] 按压力分配：先挑最闲的");
{
  const r = createRouter(CFG, { maxConcurrency: 1, cooldownMs: 50 });
  let release;
  const held = new Promise((res) => { release = res; });
  const first = r.run(() => held, { attempts: 1 });
  await sleep(10);
  const busy = r.stats().find((s) => s.inFlight === 1);
  const res2 = await r.run(() => "second", { attempts: 1 });
  ok("第一个被占用时换另一个", res2.entry.key !== busy.key, `${res2.entry.key} vs ${busy.key}`);
  ok("第二个确实跑成功了", res2.result === "second");
  release("first");
  await first;
}

console.log("[3] 并发上限：绝不超过 maxConcurrency");
{
  const r = createRouter(
    { providers: { local: { api: "http://x/v1", models: [{ name: "solo", maxConcurrency: 2 }] } } },
    { queueTimeoutMs: 2000 }
  );
  let peak = 0;
  const task = async () => {
    peak = Math.max(peak, r.stats()[0].inFlight);
    await sleep(20);
    peak = Math.max(peak, r.stats()[0].inFlight);
    return 1;
  };
  const rs = await Promise.all([1, 2, 3, 4, 5].map(() => r.run(task, { attempts: 1 })));
  ok("5 个并发全部完成", rs.length === 5 && rs.every((x) => x.result === 1));
  ok("峰值并发 <=2", peak <= 2, "peak=" + peak);
}

console.log("[4] 失败切换 + 冷却");
{
  const r = createRouter(CFG, { maxConcurrency: 1, cooldownMs: 500, attempts: 3 });
  const used = [];
  let calls = 0;
  const res = await r.run((e) => {
    used.push(e.key);
    calls++;
    if (calls === 1) throw new Error("第一个模型炸了");
    return "ok";
  });
  ok("失败了会换模型重试", used.length === 2 && used[0] !== used[1], JSON.stringify(used));
  ok("第二次成功", res.result === "ok");
  ok("attempts 记为 2", res.attempts === 2, String(res.attempts));
  const bad = r.stats().find((s) => s.key === used[0]);
  ok("失败的模型进入冷却", bad.cooling === true, JSON.stringify(bad));
  ok("失败计数 +1", bad.fail === 1, String(bad.fail));
}

console.log("[5] 全都失败 → 抛出并带上每个模型的错误");
{
  const r = createRouter(CFG, { maxConcurrency: 1, cooldownMs: 50, attempts: 3 });
  let err = null;
  try { await r.run(() => { throw new Error("boom"); }); } catch (e) { err = e; }
  ok("抛异常", !!err);
  ok("错误信息里列出试过几个", /已试 3 个/.test(err.message), err?.message);
  ok("errors 数组有 3 条", err.errors?.length === 3, String(err.errors?.length));
}

console.log("[6] 冷却中的模型不会被选中");
{
  const r = createRouter(
    { providers: { local: { api: "http://x/v1", models: [{ name: "only" }] } } },
    { cooldownMs: 10000, attempts: 1 }
  );
  try { await r.run(() => { throw new Error("down"); }); } catch {}
  let err2 = null;
  try { await r.run(() => "never", { attempts: 1, queueTimeoutMs: 60 }); } catch (e) { err2 = e; }
  ok("唯一模型在冷却 → 第二次直接失败", !!err2, String(err2?.message));
  ok("提示没有可用模型", /没有可用模型|全在冷却|模型调用失败/.test(err2.message), err2.message);
}

console.log("[7] map：并发跑一批且保持顺序");
{
  const r = createRouter(CFG, { maxConcurrency: 2, attempts: 2 });
  const items = ["a", "b", "c", "d", "e"];
  const out = await r.map(items, async (it) => { await sleep(5); return it.toUpperCase(); }, { concurrency: 3 });
  ok("全部返回", out.length === 5);
  ok("结果顺序对应输入", out.map((x) => x.result).join("") === "ABCDE", out.map((x) => x.result).join(""));
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
