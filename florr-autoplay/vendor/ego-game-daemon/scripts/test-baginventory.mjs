// ego-game-daemon / test-baginventory.mjs —— 背包统计「落盘口径」的回归测试。
//
// 为什么单开一个文件（而不是塞进 test-petalstats）：
//   petalstats.mjs 的 RUNS 在 **import 那一刻** 就从 process.env.EGO_RUNS_DIR 定死了
//   （`const RUNS = process.env.EGO_RUNS_DIR || …`）。静态 import 会被提升，所以在
//   test-petalstats.mjs 里再设 env 已经晚了 —— 落盘会写到**真实**的 runs 目录，
//   要是外层恰好导出了 EGO_RUNS_DIR，单测就会把线上 bag-inventory.json 冲掉。
//   ⇒ 本文件自己一个进程，先把 env 指到临时目录，再**动态** import。
//
// 钉死的是这条口径（2026-10-04 真机事故的教训）：
//   **一次失败的扫描不许把上一次成功的读数清零。**
//   现场：i=6 那次读到 5 张，接下来几次「背包没开 / 一张没认出来」照样落盘 total=0
//   ⇒ 面板从那一刻起永远显示 0，看上去像"背包统计停了"。
//
// 跑法：node test-baginventory.mjs（纯 Node，不碰浏览器/模型）

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// 🔴 必须在 import petalstats.mjs **之前**把 RUNS 指走（见文件头）。
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "baginv-"));
process.env.EGO_RUNS_DIR = TMP;

const PS = await import("./petalstats.mjs");

let pass = 0, fail = 0;
const ok = (cond, label, detail = "") => {
  if (cond) { pass++; console.log(`  ✓ ${label}`); }
  else { fail++; console.log(`  ✗ ${label}${detail ? "  " + detail : ""}`); }
};

const KEY = "florr.io";
const snapPath = () => PS.bagInventoryPath(KEY);
const readSnap = () => {
  try { return JSON.parse(fs.readFileSync(snapPath(), "utf8")); } catch { return null; }
};

console.log("① 落盘位置与初值");
{
  ok(snapPath().startsWith(TMP), "快照落在临时 RUNS 下（不会污染线上目录）", snapPath());
  ok(readSnap() === null, "从没扫过时文件不存在（不凭空造一份 0 张的假快照）");
  const empty = await PS.loadBagInventory(KEY);
  ok(empty && typeof empty === "object" && Object.keys(empty).length === 0,
    "loadBagInventory 读不到 → 返回 {}（调用方不会拿到 undefined）",
    JSON.stringify(empty));
}

console.log("② 失败**不能**覆盖成功（真机事故的回归）");
{
  // 先存一份"成功的读数"：5 张，2 堆
  await PS.saveBagInventory(KEY, {
    total: 5, stacks: 2, byRarity: { common: 4, epic: 1 },
    byPetal: { "豌豆|common": 3, "基本|common": 1, "基本|epic": 1 },
    efficiency: 12, via: "panel-read", model: "qwen3.5-122b",
    views: 1, complete: false, at: "2026-10-04T14:00:00.000Z",
  });

  const after1 = await PS.mergeBagInventoryFail(KEY, {
    at: "2026-10-04T14:05:00.000Z",
    reason: "背包已打开（10 格），但一张名字都没认出来（识别可能在挂）",
    opened: true, slots: 10,
  });
  ok(after1.total === 5, "失败一次后 total 仍是 5（没被清零）", String(after1.total));
  ok(after1.byPetal["豌豆|common"] === 3, "失败后 byPetal 原样保留", JSON.stringify(after1.byPetal));
  ok(after1.byRarity.epic === 1, "失败后 byRarity 原样保留", JSON.stringify(after1.byRarity));
  ok(after1.stale === true, "stale=true（明说这数字是上一帧的）", String(after1.stale));
  ok(after1.failStreak === 1, "failStreak 记到 1", String(after1.failStreak));
  ok(after1.at === "2026-10-04T14:00:00.000Z", "数字的时间戳仍是**上次成功**那个（不是失败时刻）",
    String(after1.at));
  ok(String(after1.lastFailReason || "").includes("一张名字都没认出来"),
    "失败原因留在快照里（面板要能说清）", String(after1.lastFailReason));

  const after2 = await PS.mergeBagInventoryFail(KEY, {
    at: "2026-10-04T14:10:00.000Z", reason: "没识别到花瓣格子（null）", opened: false, slots: 0,
  });
  ok(after2.total === 5 && after2.failStreak === 2, "连续失败：total 仍是 5、failStreak 累加到 2",
    after2.total + "/" + after2.failStreak);
  ok(readSnap().total === 5, "落盘文件里也是 5（不是 0）", String(readSnap().total));

  // 重新扫到 → 覆盖成新值，且把失败标记清掉
  await PS.saveBagInventory(KEY, {
    total: 7, stacks: 3, byRarity: { common: 7 }, byPetal: { "豌豆|common": 7 },
    efficiency: 7, via: "panel-read", model: "qwen3.5-122b",
    views: 2, complete: true, at: "2026-10-04T14:20:00.000Z",
    stale: false, failStreak: 0, lastFailAt: null, lastFailReason: "",
  });
  const after3 = readSnap();
  ok(after3.total === 7 && after3.stale === false && after3.failStreak === 0,
    "再一次成功 → 覆盖成 7、stale/failStreak 归位", JSON.stringify(after3));
}

console.log("③ 从没成功过时：失败也只记 0，绝不编数字");
{
  fs.rmSync(snapPath(), { force: true });
  const o = await PS.mergeBagInventoryFail(KEY, {
    at: "2026-10-04T15:00:00.000Z", reason: "背包没打开", opened: false, slots: 0,
  });
  ok(o.total === 0, "首次就失败 → total=0（没的成功数可保，也不许编）", String(o.total));
  ok(o.stale === true && o.failStreak === 1, "仍如实记 stale/failStreak", JSON.stringify(o));
}

console.log("④ 端到端：scanBagInventory 一次失败扫描不许清零上次成功读数");
{
  // 先放一份成功的快照（3 张）
  fs.rmSync(snapPath(), { force: true });
  await PS.saveBagInventory(KEY, {
    total: 3, stacks: 1, byRarity: { common: 3 }, byPetal: { "豌豆|common": 3 },
    efficiency: 3, via: "panel-read", model: "qwen3.5-122b",
    views: 1, complete: false, at: "2026-10-04T15:10:00.000Z",
  });

  const fakeImg = { width: 1280, height: 900, data: Buffer.alloc(4) };
  const fakePage = { waitForTimeout: async () => {} };
  const deps = {
    // 背包"打开"了、有格子，但整屏阅读失败 + 逐格识别也一张认不出来
    readBackpack: async () => ({
      opened: true, slots: [{ cx: 100, cy: 200 }], img: fakeImg, shot: null,
    }),
    readBagPanel: async () => ({ ok: false, items: [], reason: "没识别到花瓣格子（null）" }),
    identifyPetals: async () => [],
    closeBackpack: async () => {},
    measureScroll: () => null,          // 没滑块 → 不进翻屏分支
    detector: () => null,
  };

  const r = await PS.scanBagInventory(fakePage, { game: KEY }, {}, { call: async () => ({}) },
    { model: "x" }, { key: KEY, ctx: {}, deps });

  ok(r.attempted === true, "确实尝试扫了", JSON.stringify({ attempted: r.attempted }));
  ok(r.opened === true, "背包是打开的", String(r.opened));
  ok(r.total === 0, "这一轮确实一张没读到（如实报 0）", String(r.total));
  const snap = readSnap();
  ok(snap.total === 3, "🔴 但快照里的数字**仍是上次成功的 3**（没被这次失败清零）", String(snap.total));
  ok(snap.stale === true, "快照被标成 stale（面板要说清这是上一帧的读数）", String(snap.stale));
  ok(String(snap.lastFailReason || "").length > 0, "失败原因写进了快照", String(snap.lastFailReason));
}

console.log("⑤ 端到端：成功那次照旧覆盖（失败保护不能反过来把更新锁死）");
{
  const fakeImg = { width: 1280, height: 900, data: Buffer.alloc(4) };
  const fakePage = { waitForTimeout: async () => {} };
  const deps = {
    readBackpack: async () => ({ opened: true, slots: [{ cx: 100, cy: 200 }], img: fakeImg }),
    readBagPanel: async () => ({
      ok: true, items: [{ name: "玫瑰", rarity: "epic", count: 9 }],
      cells: 1, rarityFromTile: 1, alignment: "exact",
    }),
    closeBackpack: async () => {},
    measureScroll: () => null,
    detector: () => null,
  };
  const r = await PS.scanBagInventory(fakePage, { game: KEY }, {}, { call: async () => ({}) },
    { model: "qwen3.5-122b" }, { key: KEY, ctx: {}, deps });
  ok(r.total === 9 && r.via === "panel-read", "这一轮读到 9 张（via=panel-read）",
    r.total + "/" + r.via);
  const snap = readSnap();
  ok(snap.total === 9, "快照被**成功**那次覆盖成 9（不是卡在旧的 3）", String(snap.total));
  ok(snap.stale === false && snap.failStreak === 0, "成功 → stale/failStreak 归位", JSON.stringify(snap));
}

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}

console.log(`\n结果: test-baginventory ${pass} passed, ${fail} failed ${fail === 0 ? "✅ 全部通过" : "❌"}`);
process.exit(fail === 0 ? 0 : 1);
