// ego-game-daemon / test-petalstats.mjs —— 花瓣战斗数值（伤害/生命…）读取与落盘的回归测试。
//
// 覆盖范围（全是**纯函数**，不碰浏览器、不调模型，所以能稳定单测）：
//   ① normalizePetalStats —— 把模型给的任意脏输入（字符串/带%/带量词/越界/非数字）规整成数值；
//   ② petalPower          —— 把战斗数值折算成"强度分"（按角色加权）；
//   ③ mergePetalStats / upsertPetalStat —— 跨轮合并（字段并集、冲突取较大、计数）；
//   ④ lookupPetalPower   —— 从表里查某张卡的分；查不到返回 null（调用方退化为纯稀有度）；
//   ⑤ chooseLoadout 集成 —— 同稀有度内按真实强度分排；跨稀有度默认不越级；
//      表为空/查不到 → 退化为纯稀有度排序（这层永远是增强、不削弱）。
//
// ⚠️ 不在这里测"点开详情面板 → 截图 → 模型读数"那条 IO 链：那是真帧验证（未来
//   的 test-petalstats-live.mjs，要停挂机、走生产小模型），和 test-loadout-live 同一类，
//   故意不进 regress-gate.sh。这里只钉死解析/排序逻辑，真帧抖动不影响这套断言。

import {
  normalizePetalStats, petalPower, mergePetalStats, upsertPetalStat,
  petalKey, lookupPetalPower, scanPetalStats, bagInventoryDue,
} from "./petalstats.mjs";
import { chooseLoadout, loadoutRules } from "./loadout.mjs";

let pass = 0, fail = 0;
const ok = (cond, label, detail = "") => {
  if (cond) { pass++; console.log(`  ✓ ${label}${detail ? "  " + detail : ""}`); }
  else { fail++; console.log(`  ✗ ${label}${detail ? "  " + detail : ""}`); }
};

// 用真实的 loadoutRules()（florr 默认），避免手搓 rules 漏掉 rarityAlias 导致 rank 算错
const rules = loadoutRules();
// 一张「名字|稀有度」→ 记录的表（模拟 petals.json 已落盘）
const key = petalKey;
const statsMap = (entries) => {
  const m = {};
  for (const [name, rarity, s, role] of entries) m[key(name, rarity)] = { stats: s, role: role || "offense" };
  return m;
};

console.log("① normalizePetalStats（脏输入容错）");
{
  const r = normalizePetalStats({ damage: "25", health: "45%", bodyDamage: 12, bodyResist: "20%", speed: 5 });
  ok(r.damage === 25 && r.health === 45 && r.bodyDamage === 12 && r.bodyResist === 20 && r.speed === 5,
    "百分比/单位被剥离，数值保留", JSON.stringify(r));

  ok(normalizePetalStats({ damage: "伤害 25" }).damage === 25, "中文量词剥离");
  ok(normalizePetalStats({ damage: "1,200" }).damage === 1200, "千分位逗号剥离");
  ok(normalizePetalStats({ damage: "99999" }).damage === undefined, "越界(>9999)丢弃、不塞 0");
  ok(normalizePetalStats({ bodyResist: 200 }).bodyResist === undefined, "减伤>100 丢弃");
  ok(normalizePetalStats({ damage: "看不出" }).damage === undefined, "非数字丢弃、不塞 0");
  ok(normalizePetalStats({ damage: null }).damage === undefined, "null 不算 0");
  ok(normalizePetalStats(null).damage === undefined, "null 入参安全返回空对象");
  ok(normalizePetalStats({ dmg: 25 }).damage === 25, "键别名 dmg 兼容");
  ok(normalizePetalStats({ 伤害: 25 }).damage === 25, "中文键名兼容");
}

console.log("② petalPower（角色加权）");
{
  const rose = { damage: 25, health: 45 }, leaf = { damage: 8, health: 12 };
  ok(petalPower(rose, "offense") > petalPower(leaf, "offense"), "输出卡：玫瑰强度 > 叶子");
  ok(petalPower({ health: 100, bodyResist: 30 }, "heal") > 0, "生存卡按血量/减伤计分");
  ok(petalPower({}, "offense") === 0, "空数值 → 0 分（不报错）");
  ok(petalPower({ damage: 25 }, "utility") < petalPower({ damage: 25 }, "offense"),
    "同数值下功能卡得分低于输出卡（不让数值喧宾夺主）");
}

console.log("③ mergePetalStats / upsertPetalStat（跨轮合并）");
{
  const m = mergePetalStats({ damage: 25 }, { health: 45 });
  ok(m.damage === 25 && m.health === 45, "字段并集");
  ok(mergePetalStats({ damage: 2 }, { damage: 25 }).damage === 25, "同字段冲突取较大（抗读数偏小）");

  let map = {};
  map = upsertPetalStat(map, { name: "rose", rarity: "common", role: "offense", stats: { damage: 25, health: 45 } });
  map = upsertPetalStat(map, { name: "rose", rarity: "common", role: "offense", stats: { health: 45 } }); // 第二次只读到 health
  ok(map[key("rose", "common")].stats.damage === 25, "upsert 保留第一次读到的 damage（并集）");
  ok(map[key("rose", "common")].reads === 2, "reads 计数累加");
  ok(map[key("rose", "common")].role === "offense", "role 保留");

  // 缺少名字 / 没读到任何数值 → 不写库
  const before = JSON.stringify(map);
  map = upsertPetalStat(map, { name: null, rarity: "common", stats: { damage: 5 } });
  map = upsertPetalStat(map, { name: "ghost", rarity: "rare", stats: {} });
  ok(JSON.stringify(map) === before, "无名字 / 无数值的一律不落盘");

  ok(lookupPetalPower(map, "rose", "common", "offense") === petalPower({ damage: 25, health: 45 }, "offense"),
    "lookup 命中");
  ok(lookupPetalPower(map, "ghost", "rare", "offense") === null, "查不到 → null（调用方退化为纯稀有度）");
}

console.log("④ chooseLoadout 集成（同稀有度内按真实强度排序）");
{
  // 同稀有度(common)内，三张卡：玫瑰(强) / 叶子(中) / 基本(弱)；外加一张 rare 整体优先
  const stats = statsMap([
    ["rose", "common", { damage: 25, health: 45 }],
    ["leaf", "common", { damage: 8, health: 12 }],
    ["basic", "common", { damage: 5, health: 5 }],
  ]);
  const cands = [
    { name: "basic", rarity: "common" },
    { name: "leaf", rarity: "common" },
    { name: "rose", rarity: "common" },
    { name: "rose", rarity: "rare" },
  ];
  const res = chooseLoadout(cands, [], { slots: 5, minHeal: 1, maxUtility: 1, primary: 5, rules, petalStats: stats });
  const order = res.plan.map((p) => `${p.name}/${p.rarity}#${p.power}`);
  ok(res.plan[0].rarity === "rare", "更高稀有度(rare)整体仍优先于 common（跨稀有度不越级）", order.join(" "));
  const commons = res.plan.filter((p) => p.rarity === "common").map((p) => p.name);
  ok(JSON.stringify(commons) === JSON.stringify(["rose", "leaf", "basic"]), "同稀有度(common)内按 power：玫瑰>叶子>基本", commons.join(">"));
}

console.log("⑤ 退化行为（没表 / 查不到 → 纯稀有度）");
{
  // 有表但这两张都不在表里 → power 全 0 → 纯按稀有度
  const stats = statsMap([["rose", "rare", { damage: 99 }]]);
  const cands = [
    { name: "basic", rarity: "common" },
    { name: "leaf", rarity: "epic" },
  ];
  const res = chooseLoadout(cands, [], { slots: 5, minHeal: 1, maxUtility: 1, primary: 5, rules, petalStats: stats });
  ok(res.plan[0].rarity === "epic" && res.plan[1].rarity === "common", "查不到时纯稀有度（epic 在 common 前）");
  ok(res.plan.every((p) => p.power === 0), "查不到 → power 全 0");

  // 根本没传表 → 不抛、行为等同纯稀有度
  const res2 = chooseLoadout(cands, [], { slots: 5, minHeal: 1, maxUtility: 1, primary: 5, rules });
  ok(res2.plan[0].rarity === "epic", "未传 petalStats → 不抛、纯稀有度");
}

console.log("⑥ 同稀有度跨候选：数值更强的排在前面（常规场景）");
{
  // 全部 common：5 张输出卡，数值各异 → 按 power 降序
  const stats = statsMap([
    ["rose", "common", { damage: 25, health: 45 }],   // 103
    ["leaf", "common", { damage: 8, health: 12 }],     // 28
    ["basic", "common", { damage: 5, health: 5 }],     // 12
    ["corn", "common", { damage: 15, health: 20 }],    // ~58
    ["web", "common", { damage: 3, health: 3 }],       // ~7
  ]);
  const cands = [
    { name: "web", rarity: "common" },
    { name: "basic", rarity: "common" },
    { name: "corn", rarity: "common" },
    { name: "leaf", rarity: "common" },
    { name: "rose", rarity: "common" },
  ];
  const res = chooseLoadout(cands, [], { slots: 5, minHeal: 1, maxUtility: 1, primary: 5, rules, petalStats: stats });
  const names = res.plan.map((p) => p.name);
  ok(JSON.stringify(names) === JSON.stringify(["rose", "corn", "leaf", "basic", "web"]),
    "全部 common 时严格按真实强度分降序排", names.join(">"));
}

console.log("⑦ scanPetalStats 端到端（依赖注入假件，不碰浏览器/模型）");
{
  // 假的 page / core：记录点击次数；shot 直接给现成的 img（省掉 PNG 解码）
  let clicks = 0;
  const page = { mouse: { click: async () => { clicks += 1; } }, waitForTimeout: async () => {} };
  const core = { at: async (_p, fx, fy) => [fx * 1000, fy * 1000], shot: async () => ({ img: { width: 10, height: 10 } }) };

  const slots = [
    { cx: 100, cy: 200, rel: [0.10, 0.20], name: "rose", rarity: "common" },
    { cx: 110, cy: 200, rel: [0.11, 0.20], name: "leaf", rarity: "common" },   // 这张读不出 → 跳过
    { cx: 120, cy: 200, rel: [0.12, 0.20], name: "corn", rarity: "common" },
  ];
  let closed = 0, savedTo = null, readerCalls = 0;
  const deps = {
    readBackpack: async () => ({ opened: true, slots }),
    closeBackpack: async () => { closed += 1; },
    decodePng: () => ({ width: 10, height: 10 }),
    loadPetalStats: async () => ({}),
    savePetalStats: async (_k, m) => { savedTo = m; },
    readPetalStatsFromImage: async () => {
      const canned = [{ damage: 25, health: 45 }, null, { damage: 15, health: 20 }];
      return canned[readerCalls++] ?? null;   // 第 2 张返回 null（模拟"点开没弹/读不出"）
    },
  };

  const r = await scanPetalStats(page, { game: "florr.io", loadout: { petalStatsBox: [0.1, 0.1, 0.5, 0.6] } }, core, { call() {} }, { model: "x" }, { key: "florr.io", deps });
  ok(r.attempted && r.opened, "扫描启动并打开背包");
  ok(clicks === 3, "每张花瓣都点了一下（plain click，不拖拽）", `clicks=${clicks}`);
  ok(readerCalls === 3, "每张都尝试读了一次");
  ok(r.scanned === 2 && r.saved === 2 && r.updated === 0, "读到 2 张（另 1 张读不出→跳过）", JSON.stringify({ scanned: r.scanned, saved: r.saved, updated: r.updated }));
  ok(r.skipped.length === 1 && /读不出/.test(r.skipped[0]), "读不出的那张记进 skipped", r.skipped[0] || "");
  ok(savedTo && savedTo[petalKey("rose", "common")] && !savedTo[petalKey("leaf", "common")] && savedTo[petalKey("corn", "common")],
    "落盘了读到的两张、没落盘读不出的那张");
  ok(closed === 1, "扫描结束关了背包");

  // 背包没打开 → 不落盘、不点、reason 如实报
  let clicks2 = 0, saved2 = 0, closed2 = 0;
  const page2 = { mouse: { click: async () => { clicks2 += 1; } }, waitForTimeout: async () => {} };
  const r2 = await scanPetalStats(page2, { game: "florr.io" }, core, { call() {} }, { model: "x" }, {
    key: "florr.io",
    deps: { ...deps, readBackpack: async () => ({ opened: false, slots: [], reason: "背包没打开（点击没生效）" }), savePetalStats: async () => { saved2 += 1; }, closeBackpack: async () => { closed2 += 1; } },
  });
  ok(!r2.attempted || (r2.scanned === 0 && !saved2), "背包没打开 → 一张都没扫、不落盘");
  ok(clicks2 === 0 && closed2 === 0, "背包没打开 → 不点击、也不去关（没开过）", `clicks=${clicks2} closed=${closed2}`);

  // ── 真实形态：`readBackpack` **只给坐标、不给名字**（2026-09-24 线上 100% 失效的根因）──
  //    上面那个用例的假件自带 name，比真实实现慷慨，所以这条链在测试里从没走过"没名字"的分支，
  //    线上却是每张都"读到了数值但认不出名字" → petals.json 永远空。这里按**真实契约**再造一次。
  const coordOnly = [
    { cx: 100, cy: 200, rel: [0.10, 0.20] },
    { cx: 110, cy: 200, rel: [0.11, 0.20] },
  ];
  let saved3 = null, rc3 = 0;
  const r3 = await scanPetalStats(page, { game: "florr.io", loadout: { petalStatsBox: [0.1, 0.1, 0.5, 0.6], boxSize: 64 } }, core, { call() {} }, { model: "x" }, {
    key: "florr.io",
    deps: {
      ...deps,
      readBackpack: async () => ({ opened: true, slots: coordOnly }),
      identifyPetals: async () => [{ name: "rose", rarity: "common" }, { name: "leaf", rarity: "common" }],
      savePetalStats: async (_k, m) => { saved3 = m; },
      readPetalStatsFromImage: async () => { rc3++; return { damage: 25, health: 45 }; },
    },
  });
  ok(r3.identified === 2 && r3.identifiedOf === 2, "只给坐标 → 自己认出了 2 个名字", JSON.stringify({ id: r3.identified, of: r3.identifiedOf }));
  ok(r3.scanned === 2, "认到名字后真的落盘了 2 张（不再是 100% 跳过）", `scanned=${r3.scanned} skipped=${JSON.stringify(r3.skipped)}`);
  // ⚠️ 键里的名字是**归一后的规范名**（2026-09-24 改）：`petals.json` 的键是 `名字|稀有度`，
  //    模型每次用的词可能不同（「米/大米」「刺/尖刺」），不归一就会把一张卡存成两条永久碎片键。
  //    所以上面假件报的 "rose" 现在会落成「玫瑰」。
  ok(saved3 && saved3[petalKey("玫瑰", "common")], "落盘键是 名字|稀有度（且名字已归一）");
  ok(saved3 && !saved3[petalKey("rose", "common")],
    "英文别名不再单独开一条碎片键（同一张卡只留一条）");
  ok(/认名 2\/2/.test(r3.reason || ""), "reason 里写明认名 2/2（下次排查一眼能看到）", r3.reason || "");

  // 认不出名字时必须是**如实跳过**，不能假装成功（fail-soft，绝不硬塞）
  const r4 = await scanPetalStats(page, { game: "florr.io", loadout: { boxSize: 64 } }, core, { call() {} }, { model: "x" }, {
    key: "florr.io",
    deps: {
      ...deps,
      readBackpack: async () => ({ opened: true, slots: coordOnly }),
      identifyPetals: async () => [null, null],
      savePetalStats: async () => {},
      readPetalStatsFromImage: async () => ({ damage: 25 }),
    },
  });
  ok(r4.scanned === 0 && r4.skipped.length === 2, "认不出名字 → 如实跳过，不硬塞", `scanned=${r4.scanned} skipped=${r4.skipped.length}`);
  ok(r4.identified === 0, "认名 0 会记出来（不是静默）", String(r4.identified));

  // 名字噪声（真帧实测读到过 "s"）必须丢掉 —— 脏键会**永久占住库**（按 名字|稀有度 存）
  const r5 = await scanPetalStats(page, { game: "florr.io", loadout: { boxSize: 64 } }, core, { call() {} }, { model: "x" }, {
    key: "florr.io",
    deps: {
      ...deps,
      readBackpack: async () => ({ opened: true, slots: [{ cx: 1, cy: 2, rel: [0.1, 0.2] }] }),
      identifyPetals: async () => [{ name: "s", rarity: "rare" }],
      savePetalStats: async () => {},
      readPetalStatsFromImage: async () => ({ damage: 10, health: 250 }),
    },
  });
  ok(r5.scanned === 0 && r5.identified === 0, "单字母噪声名「s」被丢掉，不占库", JSON.stringify({ scanned: r5.scanned, id: r5.identified }));
  // 真名最短 3 个字母，别误伤
  const r6 = await scanPetalStats(page, { game: "florr.io", loadout: { boxSize: 64 } }, core, { call() {} }, { model: "x" }, {
    key: "florr.io",
    deps: {
      ...deps,
      readBackpack: async () => ({ opened: true, slots: [{ cx: 1, cy: 2, rel: [0.1, 0.2] }] }),
      identifyPetals: async () => [{ name: "bee", rarity: "rare" }],
      savePetalStats: async () => {},
      readPetalStatsFromImage: async () => ({ damage: 10 }),
    },
  });
  ok(r6.scanned === 1, "3 字母真名 bee 不受影响", `scanned=${r6.scanned}`);
}

// ── 背包统计的**时机判定**（2026-10-01 用户定：死亡无惩罚 → 不必追"刚复活"）────
console.log("[背包统计时机] bagInventoryDue");
{
  const NOW = 1_700_000_000_000;
  const EVERY = 600000, RETRY = 60000, GRACE = 8000;
  // 🔴 这条就是用户那条要求本身：一条命活了 25 分钟、离上次死亡也远 —— 照样该扫。
  //    旧纪律在这里会因为 lifeMsNow > freshMs 判"不是刚复活，等新的一条命再统计"，
  //    于是 10 分钟的重扫节奏永远撞不上 90 秒的复活窗口（真机 1 扫 41 丢）。
  const longLife = bagInventoryDue({ now: NOW, lastAt: NOW - EVERY, everyMs: EVERY,
    panelSafe: true, deathAt: NOW - 120000 });
  ok(longLife.scan === true && longLife.kind === "due",
    "活了很久（离上次死亡 2 分钟）照样扫 —— 死亡无惩罚，不必等新的一条命",
    `kind=${longLife.kind}`);
  ok(longLife.nextAt === NOW, "扫描后计时器推到 now（旧代码成功路径不推进 → 下一轮立刻重扫）");

  // 节奏没到 → 别混成故障
  const early = bagInventoryDue({ now: NOW, lastAt: NOW - 60000, everyMs: EVERY });
  ok(early.scan === false && early.kind === "not_yet", "没到重扫节奏 → NOT_YET，不是故障");
  // 🔴 2026-10-04 修订：这里**必须**等于原锚点。旧写法返回 lastAt + everyMs（未来时刻），
  //    nextAt 的契约是"调用方写回 lastBagInventoryAt"，写回去等于把"上次扫背包"记成未来
  //    10 分钟后 ⇒ 每 tick 锚点再往前推 10 分钟 ⇒ now 永远追不上 ⇒ 一轮只可能扫 1 次
  //    （现场一整轮 1 扫 + 70 条 not_yet，面板 agoSec 上千秒不动）。not_yet 什么都不该改。
  ok(early.nextAt === NOW - 60000, "NOT_YET 时 nextAt = 原锚点（不许把节奏点写成新锚点，否则锚点漂移）");

  // 刚死 → 死亡页上开不了背包
  const justDied = bagInventoryDue({ now: NOW, lastAt: NOW - EVERY, everyMs: EVERY,
    panelSafe: true, deathAt: NOW - 3000, graceMs: GRACE });
  ok(justDied.scan === false && justDied.kind === "death_page", "死后 3s（< 8s 宽限）→ 不扫");
  ok(justDied.nextAt === NOW - 3000 + GRACE, "宽限到期那一刻就重试，不是再干等 60s");
  const afterGrace = bagInventoryDue({ now: NOW, lastAt: NOW - EVERY, everyMs: EVERY,
    panelSafe: true, deathAt: NOW - 8000, graceMs: GRACE });
  ok(afterGrace.scan === true, "过了 8s 宽限立刻恢复扫描");

  // 危险 → 不开（开背包要站着不动）
  const danger = bagInventoryDue({ now: NOW, lastAt: NOW - EVERY, everyMs: EVERY,
    panelSafe: false, deathAt: 0 });
  ok(danger.scan === false && danger.kind === "danger", "模型说危险 → 不扫");
  ok(danger.nextAt === NOW - EVERY + RETRY, "推迟后走 60s 短重试档");
  ok(/不安全/.test(danger.reason), "拒绝理由点明「不安全」");

  // 死亡优先于危险判定？二者的 nextAt 不同：短的先试
  const both = bagInventoryDue({ now: NOW + 5000, lastAt: NOW, everyMs: EVERY,
    panelSafe: false, deathAt: NOW + 1000, graceMs: GRACE });
  ok(both.scan === false, "既危险又刚死 → 不扫");

  // 决策模型表态
  const plannerNo = bagInventoryDue({ now: NOW, lastAt: NOW - EVERY, everyMs: EVERY,
    panelSafe: true, deathAt: 0, bagWant: false, bagWhy: "在打 Boss" });
  ok(plannerNo.scan === false && plannerNo.kind === "planner", "决策模型本阶段不看背包 → 不扫");
  ok(/在打 Boss/.test(plannerNo.reason), "planner 那条 reason 带上模型的理由");
  const plannerYes = bagInventoryDue({ now: NOW, lastAt: NOW - EVERY, everyMs: EVERY,
    panelSafe: true, deathAt: 0, bagWant: true });
  ok(plannerYes.scan === true, "bag.want=true 不绕过安全闸，但仍然扫得到");

  // 从没死过（deathAt=0）= Infinity，不许被当成"刚死"
  const neverDied = bagInventoryDue({ now: NOW, lastAt: NOW - EVERY, everyMs: EVERY,
    panelSafe: true, deathAt: 0 });
  ok(neverDied.scan === true, "deathAt=0（从没死过）不被误判成刚死 → 会扫");

  // 第一次跑：lastAt=0 且 now 很大 → 立刻扫
  const first = bagInventoryDue({ now: NOW, lastAt: 0, everyMs: EVERY });
  ok(first.scan === true && first.kind === "due", "冷启动（lastAt=0）第一次就扫");

  // 所有分支的 nextAt 都必须有限且 >= 0（写回计时器后不能算出 NaN/负数时间）
  for (const [name, d] of [["due", longLife], ["not_yet", early], ["death_page", justDied],
    ["danger", danger], ["planner", plannerNo]]) {
    ok(Number.isFinite(d.nextAt) && d.nextAt >= 0, `${name} 分支 nextAt 可用（=${d.nextAt}）`);
    ok(typeof d.reason === "string" && d.reason.length > 0, `${name} 分支给人话理由`);
  }

  // 🔴🔴 回归：把调用方的 cadence 循环(每帧调一次、!scan 就把 due.nextAt 写回 lastAt)整段跑出来。
  //    2026-10-04 现场 bug 就藏在这两行的配合里：旧版 not_yet 返回「节奏点」当 nextAt，
  //    写回后锚点每帧 +everyMs，而 now 每秒才走 1 秒 ⇒ due 永不成立 ⇒ 一轮只扫 1 次。
  //    10 分钟档跑 30 分钟：修好后应当扫到 3 次以上（f=0/60/120/180 四帧到点）。
  {
    const T0 = 1_700_000_000_000, EVERY2 = 600000;
    let lastAt = 0, scans = 0, notYet = 0;
    for (let f = 0; f < 180; f++) {          // 30 分钟，每 10 秒一帧
      const now = T0 + f * 10000;
      const due = bagInventoryDue({ now, lastAt, everyMs: EVERY2, retryMs: 60000,
        panelSafe: true, deathAt: 0 });
      if (due.scan) { lastAt = due.nextAt; scans++; }
      else { if (due.kind === "not_yet") notYet++; lastAt = due.nextAt; }
    }
    ok(scans >= 3, "30 分钟里按 10 分钟档应扫到 3 次以上（旧行为因锚点漂移只扫 1 次）", `scans=${scans}`);
    ok(notYet > 0, "中途确实走过 not_yet 分支（这次回归测的就是 not_yet 不写坏锚点）", `notYet=${notYet}`);
  }

  // 🔴🔴 回归 2：规划层**持续**拒绝（同一份 plan 在刷新周期里被反复读到），不许把统计饿死。
  //    旧行为：推迟档 nextAt = now - everyMs + retryMs 写回锚点 ⇒ 每拒绝一次到点后移 60s，
  //    而拒绝每 60~70s 就来一次 ⇒ 实测 50 分钟 0 扫。修法：连续拒绝超过 BAG_REFUSAL_CAP 次后
  //    抬掉规划层这道闸（安全 / 死亡页那两道物理闸照旧拦得住）。
  {
    const T0 = 1_700_000_000_000, EVERY3 = 600000;
    let lastAt = 0, refusals = 0, scans = 0;
    for (let f = 0; f < 300; f++) {              // 轮询 50 分钟，每 10 秒一帧
      const now = T0 + (f + 1) * 10000;
      const due = bagInventoryDue({ now, lastAt, everyMs: EVERY3, retryMs: 60000,
        panelSafe: true, deathAt: 0, bagWant: false, bagWhy: "在打 Boss", refusals });
      if (due.scan) { lastAt = due.nextAt; refusals = 0; scans++; }
      else { if (due.kind === "planner") refusals++; lastAt = due.nextAt; }
    }
    ok(scans >= 2, "规划层每 60s 连着拒绝时，50 分钟内仍要扫到 2 次以上（不许被饿死）", `scans=${scans}`);
    // 但安全闸不能被这一条顺手抬掉：连着拒绝 + 危险 → 仍然不扫
    const refuseds = bagInventoryDue({ now: T0, lastAt: 0, everyMs: EVERY3, retryMs: 60000,
      panelSafe: false, deathAt: 0, bagWant: false, refusals: 99 });
    ok(refuseds.scan === false, "抬掉规划层那道闸后，危险闸照样拦得住（不许顺手把安全闸也抬掉）");
  }

  // 🔴🔴 回归 3：**anchor 契约**。nextAt 是「下次该问」的时刻，anchor 是「上次真读到」的时刻，
  //    调用方（daemon.mjs）写回的是 anchor。所有推迟 / 失败分支都**不许动 anchor**。
  //    2026-10-04 现场第三次踩：起轮那次扫描 r.attempted=false（背包没开），而旧代码
  //    无条件把锚点写成 due.nextAt=now ⇒ 这一次失败被记成一次成功 ⇒ 之后整整 10 分钟
  //    一条 bag 事件都没有，面板上「背包统计停了」，日志里却连个错字都没有。
  {
    const T0 = 1_700_000_000_000, EVERY4 = 600000, RETRY = 60000;
    const cases = [
      ["not_yet",     { now: T0 + EVERY4 - 1000, lastAt: T0, everyMs: EVERY4, retryMs: RETRY }],
      ["planner",     { now: T0 + EVERY4, lastAt: T0, everyMs: EVERY4, retryMs: RETRY, bagWant: false, refusals: 0 }],
      ["danger",      { now: T0 + EVERY4, lastAt: T0, everyMs: EVERY4, retryMs: RETRY, panelSafe: false }],
      ["death_page",  { now: T0 + EVERY4, lastAt: T0, everyMs: EVERY4, retryMs: RETRY, deathAt: T0 + EVERY4 }],
    ];
    for (const [name, args] of cases) {
      const d2 = bagInventoryDue(args);
      ok(d2.scan === false && d2.anchor === args.lastAt,
        `${name} 分支：推迟不动锚点（anchor 仍是上次真读到的时刻）`, `anchor=${d2.anchor} nextAt=${d2.nextAt}`);
    }
    const dueHit = bagInventoryDue({ now: T0 + EVERY4, lastAt: T0, everyMs: EVERY4, retryMs: RETRY });
    ok(dueHit.scan === true && dueHit.anchor === T0 + EVERY4, "到点分支：anchor = now（这次真的会去扫）");

    // 重试退避：上次没读到 → retryMs 内只说"再等等"，超过就恢复
    const failed = bagInventoryDue({ now: T0 + EVERY4, lastAt: T0, everyMs: EVERY4, retryMs: RETRY,
      lastFailAt: T0 + EVERY4, panelSafe: true, bagWant: true });
    ok(failed.scan === false && failed.kind === "retry_wait" && failed.anchor === T0
      && failed.nextAt === T0 + EVERY4 + RETRY,
      "扫了没读到 → retry_wait 退避，且锚点绝不动（不再静默一整个节奏）");
    const afterRetry = bagInventoryDue({ now: T0 + EVERY4 + RETRY + 1, lastAt: T0, everyMs: EVERY4,
      retryMs: RETRY, lastFailAt: T0 + EVERY4, panelSafe: true, bagWant: true });
    ok(afterRetry.scan === true, "退避期满 → 立刻恢复扫描（失败不该顺延一整个 10 分钟）");

    // 整段调用方循环：起轮失败 → 退避重试 → 拿到数据
    {
      let lastAt = 0, lastFailAt = 0, scans = 0, firstScanAt = null;
      for (let f = 0; f < 180; f++) {          // 30 分钟 / 10 秒一帧
        const now = T0 + (f + 1) * 10000;
        const due2 = bagInventoryDue({ now, lastAt, everyMs: EVERY4, retryMs: RETRY,
          panelSafe: true, deathAt: 0, bagWant: true, lastFailAt });
        if (due2.scan) { lastAt = due2.anchor; scans++; }          // 真读到
        else {
          lastAt = due2.anchor;                                     // 推迟：锚点不动
          if (due2.kind === "retry_wait") continue;
          // 调用方"去扫了但没读到" → 只推失败计时器，锚点仍不动
          lastFailAt = now; lastAt = due2.anchor;
        }
        if (firstScanAt === null) firstScanAt = now;
      }
      ok(scans >= 3, "起轮失败后不静默：30 分钟内照旧扫到 3 次以上", `scans=${scans}`);
      ok(firstScanAt !== null && firstScanAt - T0 < 120000,
        "第一次成功扫描在起轮 2 分钟内发生（旧行为要等满 10 分钟）",
        `${Math.round((firstScanAt - T0) / 1000)}s`);
    }
  }
}

console.log(`\n结果: test-petalstats ${pass} passed, ${fail} failed ${fail === 0 ? "✅ 全部通过" : "❌"}`);
process.exit(fail === 0 ? 0 : 1);
