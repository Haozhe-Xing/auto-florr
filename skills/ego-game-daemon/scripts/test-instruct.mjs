// test-instruct.mjs —— 玩家 → 决策模型指令通道的离线回归。
//
// 钉的是几条**静默**性质 —— 破了不报错，只会让指令悄悄失效或者悄悄拧住模型：
//
//   ① 让位条款：玩家指令再急也不能压过保命（少了这句，玩家说"去沙漠"就可能让
//      它半血硬穿怪堆）。指令块里必须出现"保命优先"的字样。
//   ② TTL 是硬约束：过期后 block() 必须返回空 —— 否则一条忘了撤的指令会把模型
//      永久往一个方向拧，而玩家早就改主意了。这是这条通道最容易出的事故。
//   ③ 状态机：pending → active（daemon 取走并写 deliveredAt）→ expired 要真正**落盘**，
//      不是只在内存里变；面板和 CLI 才看得到回执。
//   ④ 排队中的指令不注入：只有被 daemon 取走（delivered）之后才进提示词。
//   ⑤ 一条坏文件不能搞挂整个通道（读目录要容错）。
import { mkdtempSync, writeFileSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const M = await import("./instruct.mjs");
const { classify, pick, block, add, take, clear, readAll, status, DEFAULT_TTL_MS } = M;

let pass = 0;
let fail = 0;
function check(name, cond, extra = "") {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${extra ? "  →  " + extra : ""}`);
  }
}
const has = (name, re, s) => check(name, re.test(s), s.slice(0, 160));

const tmp = mkdtempSync(join(tmpdir(), "instruct-"));
const T0 = 1_700_000_000_000;
const rec = (o = {}) => ({ id: "a", at: T0, text: "去沙漠刷", state: "pending", deliveredAt: null, ...o });

// ── ① classify：三态与寿命 ────────────────────────────────────────
console.log("classify");
check("刚下发 = pending", classify(rec(), T0) === "pending");
check("已取走且在 TTL 内 = active",
  classify(rec({ deliveredAt: T0, state: "active" }), T0 + 1000) === "active");
check("超过 TTL = expired",
  classify(rec({ deliveredAt: T0 }), T0 + DEFAULT_TTL_MS + 1) === "expired");
check("TTL 边界内仍是 active",
  classify(rec({ deliveredAt: T0 }), T0 + DEFAULT_TTL_MS - 1) === "active");
check("排队太久（没人取）也会过期 —— 别让陈旧指令一直排队",
  classify(rec(), T0 + DEFAULT_TTL_MS * 2 + 1) === "expired");
check("显式 cancelled = expired", classify(rec({ state: "cancelled" }), T0) === "expired");
check("null / 垃圾输入 = expired（不炸）",
  classify(null, T0) === "expired" && classify("x", T0) === "expired");

// ── ② pick：生效中优先，否则最早排队 ──────────────────────────────
console.log("\npick");
check("空列表 → null", pick([], T0).kind === null);
{
  const r = pick([rec({ id: "p1", at: T0 }), rec({ id: "p2", at: T0 + 5 })], T0 + 10);
  check("只有排队时取最早那条", r.kind === "pending" && r.rec.id === "p1");
}
{
  const list = [
    rec({ id: "old-active", at: T0, deliveredAt: T0 }),
    rec({ id: "new-active", at: T0 + 10, deliveredAt: T0 + 10, state: "active" }),
    rec({ id: "p", at: T0 - 100 }),
  ];
  const r = pick(list, T0 + 20);
  check("生效中优先于排队", r.kind === "active");
  check("多条生效时取最新一条（玩家后说的算）", r.rec.id === "new-active");
}
{
  const r = pick([rec({ id: "dead", deliveredAt: T0 - DEFAULT_TTL_MS - 1 })], T0);
  check("全过期 → null", r.kind === null && r.rec === null);
}

// ── ③ block：让位条款 + 只有 active 才注入 ────────────────────────
console.log("\nblock（提示词块）");
check("pending 不注入（还没被 daemon 取走）", block(rec(), T0) === "");
check("expired 不注入 —— 过期后必须彻底失效", block(rec({ deliveredAt: T0 }), T0 + DEFAULT_TTL_MS + 1) === "");
check("空文本不注入", block(rec({ deliveredAt: T0, text: "   " }), T0 + 1) === "");
{
  const b = block(rec({ deliveredAt: T0, text: "去沙漠刷" }), T0 + 1000);
  check("生效时带上指令原文", b.includes("去沙漠刷"));
  has("带让位条款：保命优先", /保命|活下来|致命威胁/, b);
  has("带剩余生效时间", /剩余生效时间/, b);
  has("声明过期后按常规打法走", /过期后|自动失效/, b);
  has("不许改输出格式", /格式/, b);
}

// ── ④ 状态机真的落盘 ──────────────────────────────────────────────
console.log("\n状态机（I/O，临时目录）");
{
  const a = add(tmp, "去沙漠刷", { now: T0 });
  check("add 返回一条 pending", a && a.state === "pending" && a.deliveredAt === null);

  const t1 = take(tmp, { now: T0 + 100 });
  check("第一次 take = activated", t1.kind === "activated");
  check("take 后 deliveredAt 有值", Number(t1.rec.deliveredAt) === T0 + 100);

  const onDisk = JSON.parse(readFileSync(join(tmp, `${a.id}.json`), "utf8"));
  check("状态真的写盘了（面板才看得到回执）", onDisk.state === "active" && onDisk.deliveredAt === T0 + 100);

  const t2 = take(tmp, { now: T0 + 200 });
  check("第二次 take = active（不重复激活）", t2.kind === "active");

  const t3 = take(tmp, { now: T0 + DEFAULT_TTL_MS + 500 });
  check("过期后 take = expired", t3.kind === "expired");
  const dead = JSON.parse(readFileSync(join(tmp, `${a.id}.json`), "utf8"));
  check("过期状态也写盘了", dead.state === "expired");
  check("过期后 block 为空 —— 不会永久拧住模型", block(dead, T0 + DEFAULT_TTL_MS + 500) === "");

  const t4 = take(tmp, { now: T0 + DEFAULT_TTL_MS + 600 });
  check("收尾后不再重复报 expired（不刷屏）", t4.kind === null);
}

// ── ⑤ 撤掉 / 超长 / 容错 ──────────────────────────────────────────
console.log("\nclear / 截断 / 容错");
{
  const d2 = mkdtempSync(join(tmpdir(), "instruct2-"));
  add(d2, "先去沙漠", { now: T0 });
  add(d2, "改去下水道", { now: T0 + 10 });
  const n = clear(d2, { now: T0 + 20 });
  check("clear 撤掉全部未失效的", n === 2);
  check("撤掉后 status = none", status(d2, { now: T0 + 30 }).state === "none");

  const long = add(d2, "x".repeat(500), { now: T0 + 40 });
  check("超长指令被截断到 200 字（提示词要留给正事）", long.text.length === 200);

  // 坏文件用**干净目录**验：clear() 只是把状态改成 cancelled，文件还在，
  // 混在 d2 里会让"跳过坏文件"这条断言数错条数。
  const d3 = mkdtempSync(join(tmpdir(), "instruct4-"));
  const good = add(d3, "去沙漠", { now: T0 });
  writeFileSync(join(d3, "broken.json"), "{ 这不是 json", "utf8");
  const list = readAll(d3);
  check("坏文件被跳过，不搞挂通道", list.length === 1 && list[0].id === good.id);

  const empty = mkdtempSync(join(tmpdir(), "instruct3-"));
  check("空目录 readAll = []（目录还不存在也不炸）", readAll(join(empty, "nope")).length === 0);
}

// ── ⑥ CLI 端到端：子命令前缀 ──────────────────────────────────────
// 纯函数单测钉不到 argv 解析。实测踩过：`--clear` 没剥掉 `--` 前缀，掉进默认
// 分支变成"打印状态" —— 用户以为撤掉了，其实没撤，指令还在把模型往一个方向拧。
console.log("\nCLI（子进程，临时 EGO_RUNS_DIR）");
{
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync: mk } = await import("node:fs");
  const runs = mk(join(tmpdir(), "instruct-cli-"));
  const env = { ...process.env, EGO_RUNS_DIR: runs };
  const entry = new URL("./instruct.mjs", import.meta.url).pathname;
  const run = (...a) => String(execFileSync(process.execPath, [entry, ...a], { env, encoding: "utf8" }));

  run("say", "测试指令");
  check("say 后 status 能看到它", run("status").includes("测试指令"));
  const out = run("--clear");
  check("--clear 真的撤掉（不能掉进默认分支只打印状态）", out.includes("已撤掉"), out.slice(0, 80));
  check("撤掉后 status = 没有生效的指令", run("status").includes("当前没有生效的指令"));
}

console.log(`\n结果: test-instruct ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
