// petal-census / test-petal-census.mjs —— 全花瓣数量统计的回归测试。
//
// 覆盖：
//   ① censusOf 计数口径（"名字 × 稀有度"合并、装备/背包分列、total 不丢）
//   ② 排序（稀有度高 → 张数多 → 名字）与汇总（byRarity / byRole / guard）
//   ③ 脏输入容错（null / 缺 name / 缺 rarity / where 非法）
//   ④ ensureInGame 三页前置（局内直接过 / 死亡页先复活 / 标题页先点开始 / 加载页等超时）
//      —— **④是 2026-09-23 线上踩出来的**，见下面那段注释。
//   ⑤ 接线自检（为什么必须用 ego-browser nodejs 跑、key 为什么退到 ~/.zshrc）
//
// ⚠️ 全是不碰浏览器、不调模型的纯函数/注入依赖测试，所以能进 regress-gate.sh。
//    真帧那条链（开背包 → 认格子 → 认卡组）属于 live 验证，故意不进。

import { censusOf, ensureInGame, canonName, ZH_NAME } from "./petal-census.mjs";
import { readFileSync } from "node:fs";

const HOME = process.env.HOME || "";
const __SKILLS_SELF = decodeURIComponent(new URL("../..", import.meta.url).pathname.replace(/\/$/, ""));   // 技能目录：相对自身定位，不再拼 ~/.workbuddy/skills
const S = `__SKILLS_SELF`;
const { roleOf } = await import(`${S}/ego-game-daemon/scripts/loadout.mjs`);

let pass = 0, fail = 0;
const ok = (cond, label, detail = "") => {
  if (cond) { pass++; console.log(`  ✓ ${label}${detail ? "  " + detail : ""}`); }
  else { fail++; console.log(`  ✗ ${label}${detail ? "  " + detail : ""}`); }
};

// ---------------------------------------------------------------- ① 计数口径
console.log("① censusOf 计数口径");
{
  const rows = [
    { name: "玫瑰", rarity: "rare", where: "equipped" },
    { name: "玫瑰", rarity: "rare", where: "bag" },
    { name: "玫瑰", rarity: "rare", where: "bag" },
    { name: "叶子", rarity: "common", where: "equipped" },
  ];
  const c = censusOf(rows);
  ok(c.kinds === 2, "2 种（玫瑰 / 叶子）", `kinds=${c.kinds}`);
  ok(c.total === 4, "合计 4 张", `total=${c.total}`);
  ok(c.equipped === 2 && c.bag === 2, "装备 2 / 背包 2", `eq=${c.equipped} bag=${c.bag}`);
  const rose = c.items.find((it) => it.name === "玫瑰");
  ok(rose.equipped === 1 && rose.bag === 2 && rose.total === 3, "玫瑰 1 装备 + 2 背包 = 3");
}

console.log("\n② 同名不同稀有度算两种");
{
  // 为什么必须这样：florr 里「玫瑰」普通/稀有/史诗是三张**完全不同的卡**，
  // 强度差好几倍。合并成一行会让"我有几张能用的"这个数直接失真。
  const c = censusOf([
    { name: "玫瑰", rarity: "common", where: "bag" },
    { name: "玫瑰", rarity: "epic", where: "equipped" },
    { name: "玫瑰", rarity: "epic", where: "equipped" },
  ]);
  ok(c.kinds === 2, "普通玫瑰 与 史诗玫瑰 分开记", `kinds=${c.kinds}`);
  ok(c.total === 3, "总数仍是 3（拆分不丢张数）", `total=${c.total}`);
  ok(c.items[0].rarity === "epic", "史诗排在前面", `first=${c.items[0].rarity}`);
}

console.log("\n③ 排序：稀有度高 → 张数多 → 名字");
{
  const c = censusOf([
    { name: "甲", rarity: "common", where: "bag" },
    { name: "乙", rarity: "common", where: "bag" },
    { name: "乙", rarity: "common", where: "bag" },
    { name: "丙", rarity: "legendary", where: "bag" },
    { name: "丁", rarity: "rare", where: "bag" },
  ]);
  const order = c.items.map((it) => `${it.name}:${it.rarity}:${it.total}`).join(" | ");
  ok(c.items[0].name === "丙", "传说排最前", order);
  ok(c.items[1].name === "丁", "其次稀有", order);
  ok(c.items[2].name === "乙" && c.items[2].total === 2, "同为普通时张数多的在前", order);
  ok(c.items[3].name === "甲", "张数相同时按名字", order);
  // 稳定可复现：换输入顺序，输出不变
  const c2 = censusOf([
    { name: "丁", rarity: "rare", where: "bag" },
    { name: "甲", rarity: "common", where: "bag" },
    { name: "乙", rarity: "common", where: "bag" },
    { name: "乙", rarity: "common", where: "bag" },
    { name: "丙", rarity: "legendary", where: "bag" },
  ]);
  ok(JSON.stringify(c2.items) === JSON.stringify(c.items), "打乱输入顺序 → 输出完全一致（报表不会跳）");
}

console.log("\n④ 汇总（byRarity / byRole / guard）");
{
  const rules = null;   // censusOf 不依赖 rules，role 由调用方填
  const c = censusOf([
    { name: "玫瑰", rarity: "rare", role: "offense", where: "equipped" },
    { name: "玫瑰", rarity: "rare", role: "offense", where: "bag" },
    { name: "叶子", rarity: "common", role: "heal", where: "equipped" },
    { name: "甲壳", rarity: "epic", role: "defense", where: "bag" },
    { name: "磁铁", rarity: "rare", role: "utility", where: "bag" },
  ], rules);
  ok(c.byRarity.rare === 3 && c.byRarity.common === 1 && c.byRarity.epic === 1,
    "按稀有度汇总正确", JSON.stringify(c.byRarity));
  ok(c.byRole.offense === 2 && c.byRole.heal === 1 && c.byRole.utility === 1,
    "按角色汇总正确", JSON.stringify(c.byRole));
  ok(c.guard === 2, "保命卡（治疗+防御）合计 2", `guard=${c.guard}`);
  // 玫瑰出现两次（装备+背包）→ 合并成 1 种；五张卡共 4 种
  ok(c.total === 5 && c.kinds === 4, "总数 5 / 种类 4（同名同稀有度合并）", `total=${c.total} kinds=${c.kinds}`);
  // role 用真 roleOf 也算得通（防止 censusOf 与 loadout 的 role 口径分家）
  ok(roleOf("叶子") === "heal" || roleOf("leaf") === "heal", "roleOf 与 census 的角色口径同源");
}

console.log("\n⑤ 脏输入容错");
{
  const c = censusOf([null, undefined, {}, { name: "  ", rarity: "rare" }, { name: "玫瑰" }, { name: "叶子", where: "equipped" }]);
  ok(c.kinds === 2, "null / 空对象 / 空名字 全部跳过", `kinds=${c.kinds}`);
  ok(c.total === 2, "合法行不丢", `total=${c.total}`);
  ok(c.byRarity.unknown === 2, "稀有度缺失 → 归 unknown 而不是崩", JSON.stringify(c.byRarity));
  ok(c.byRole.unknown === 2, "角色缺失 → 归 unknown", JSON.stringify(c.byRole));
  const leaf = c.items.find((it) => it.name === "叶子");
  ok(leaf.equipped === 1 && leaf.bag === 0, "role 缺失也能正常计数");
  ok(censusOf([]).total === 0 && censusOf().total === 0, "空输入 / 不传参数 → 全 0 不抛异常");
  // where 非法：不丢张数（算进背包），而不是静默消失
  const c3 = censusOf([{ name: "甲", rarity: "rare", where: "???" }]);
  ok(c3.total === 1 && c3.bag === 1, "where 非法 → 记进背包、绝不丢张", `total=${c3.total} bag=${c3.bag}`);
}

// ---------------------------------------------------------------- ③b 名字归一
//
// ⚠️ 为什么要有这一段：2026-09-23 第一次出数时，「基本」和「basic」被算成**两种卡**
//    —— 模型同一批格子有时答中文、有时答英文。这种失真不报错、看起来完全正常。
console.log("\n⑤b 名字归一（中 → 英）");
{
  ok(canonName("基本") === "basic", "「基本」→ basic", canonName("基本"));
  ok(canonName("玫瑰") === "rose", "「玫瑰」→ rose", canonName("玫瑰"));
  ok(canonName("大米") === "rice" && canonName("米") === "rice", "「米/大米」都归到 rice");
  ok(canonName("刺") === "stinger" && canonName("尖刺") === "stinger", "「刺/尖刺」都归到 stinger");
  ok(canonName("BASIC") === "basic" && canonName(" Rose ") === "rose", "大小写 / 空格不敏感");
  ok(canonName("basic") === "basic", "英文名原样保留（不二次映射）");
  // 噪声：模型答不出来时会塞这些"看起来像名字"的东西，不滤掉报表里就多一行
  for (const junk of ["unknown", "unspecified", "null", "none", "?", "未知", "", null, undefined]) {
    ok(canonName(junk) === null, `噪声名 ${JSON.stringify(junk)} → null（不进统计）`);
  }
  // 短名 = 数量角标「xN」被认成名字（真花瓣名最短 3 个字母）
  ok(canonName("n") === null && canonName("x2") === null, "过短的名字（数量角标误读）→ null");
  ok(canonName("bee") === "bee" && canonName("米") === "rice", "3 字母以上的真名不受影响");
  // 归一之后必须真的合并成一行的端到端验证
  const c = censusOf([
    { name: "基本", rarity: "rare", where: "bag" },
    { name: "basic", rarity: "rare", where: "equipped" },
  ].map((r) => ({ ...r, name: canonName(r.name) })));
  ok(c.kinds === 1 && c.total === 2, "中文名 + 英文名 → 合并成一种、2 张", `kinds=${c.kinds} total=${c.total}`);
}

console.log("\n⑤c 归一表与 loadout.mjs 识别提示词同源");
{
  // 两边漂移 = 报表里又出现"同一种卡两行"。把提示词里的对照表抠出来逐条对一遍。
  const src = readFileSync(`${S}/ego-game-daemon/scripts/loadout.mjs`, "utf8");
  // ⚠️ 那段提示词是**多个字符串字面量拼接**的（中间夹着 `' + '`），所以不能用 `[^']+`
  //    去抠 —— 那样只能拿到第一个字面量里的一半对照表（实测只抠到 7 条）。
  //    取到「**注意」为止，再去掉每个词条前面残留的 `' + '` 片段。
  const m = src.match(/常见中文名对照：([\s\S]{0,600}?)\*\*注意/);
  ok(!!m, "在 loadout.mjs 里找到「常见中文名对照」表");
  if (m) {
    const pairs = m[1].split("、").flatMap((seg) => {
      const [rawZh, en] = seg.split("=");
      if (!rawZh || !en) return [];
      const zh = rawZh.replace(/^[\s\S]*'/, "").trim();
      return zh.split("/").map((z) => [z.trim(), en.replace(/[^a-z]/g, "")]);
    });
    ok(pairs.length >= 10, `抠出 ${pairs.length} 条对照`);
    const bad = pairs.filter(([zh, en]) => canonName(zh) !== en);
    ok(bad.length === 0, "提示词里的每一条在归一表里都对得上",
      bad.length ? "不一致: " + JSON.stringify(bad) : `${pairs.length} 条全对`);
    const missing = pairs.filter(([zh]) => !(zh in ZH_NAME));
    ok(missing.length === 0, "归一表没漏掉提示词里的词条", JSON.stringify(missing));
  }
}

// ---------------------------------------------------------------- ④ ensureInGame
//
// ⚠️ 这段是**线上事故**钉死：2026-09-23 第一次跑统计报「背包没打开（点击没生效）」，
//    查下去发现根本不是点击失效 —— 挂机一停页面自己回到**标题页**，标题页上压根没有背包。
//    老代码的前置只处理了死亡页。这三页必须都认，少认一页就是"看起来像 bug 的假故障"。
console.log("\n⑥ ensureInGame 三页前置（注入依赖，不碰浏览器）");
{
  // 帧：用 hud 字段模拟"底部花瓣栏占比"，menu / dead 模拟两颗按钮是否出现
  const frame = (o = {}) => ({ width: 100, height: 100, hud: o.hud ?? 0, menu: !!o.menu, dead: !!o.dead });
  const mkDeps = (frames) => {
    let i = 0;
    const clicks = [];
    return {
      clicks,
      deps: {
        core: {
          shot: async () => ({ screenshot: "/dev/null" }),
          clickAt: async (_p, x, y, label) => { clicks.push([label, x, y]); },
        },
        pixels: { decodePng: () => frames[Math.min(i++, frames.length - 1)] },
        mon: {
          detectDeathRespawn: (img) => (img.dead ? { found: true, at: [0.5, 0.61] } : { found: false }),
          detectMenuStart: (img) => (img.menu ? { found: true, at: [0.5576, 0.5422], source: "pixel-menu" } : { found: false }),
        },
        fs: { readFile: async () => Buffer.alloc(0) },
        hudBarFrac: (img) => (img && img.hud) || 0,
      },
    };
  };
  const fakePage = { waitForTimeout: async () => {} };

  // A. 已经在局内 → 一次都不点
  {
    const { deps, clicks } = mkDeps([frame({ hud: 0.09 })]);
    const r = await ensureInGame(fakePage, "florr.io", {}, deps, { enterMs: 1000 });
    ok(r.ok && clicks.length === 0, "局内帧 → 直接放行、不乱点", `clicks=${clicks.length}`);
  }
  // B. 死亡页 → 先点复活，再确认进局
  {
    const { deps, clicks } = mkDeps([frame({ dead: true }), frame({ hud: 0.08 })]);
    const r = await ensureInGame(fakePage, "florr.io", {}, deps, { enterMs: 1000 });
    ok(r.ok, "死亡页 → 复活后进局", `ok=${r.ok}`);
    ok(clicks.length === 1 && clicks[0][0] === "复活", "只点了一次复活", JSON.stringify(clicks));
    ok(r.notes.some((n) => /死亡/.test(n)), "notes 里写清了原因", JSON.stringify(r.notes));
  }
  // C. 标题页 → 点开始，然后**轮询**等花瓣栏出现（不是睡固定秒）
  {
    const { deps, clicks } = mkDeps([frame({ menu: true }), frame({ hud: 0 }), frame({ hud: 0.085 })]);
    const r = await ensureInGame(fakePage, "florr.io", {}, deps, { enterMs: 10000 });
    ok(r.ok, "标题页 → 点开始后进局", `ok=${r.ok}`);
    ok(clicks.length === 1 && clicks[0][0] === "开始", "点的是「开始」", JSON.stringify(clicks));
    ok(Math.abs(clicks[0][1] - 0.5576) < 1e-6, "坐标取像素给的按钮中心，不是瞎猜", `${clicks[0][1]}`);
    ok(r.notes.some((n) => /进入对局/.test(n)), "等到真正进局才返回", JSON.stringify(r.notes));
  }
  // D. 加载页（三样都没有）→ 等，等不到就如实报失败，不许硬开背包
  {
    const { deps, clicks } = mkDeps([frame({})]);
    const r = await ensureInGame(fakePage, "florr.io", {}, deps, { enterMs: 0 });
    ok(!r.ok, "加载页一直没进局 → ok=false（上层因此不会去开背包）");
    ok(clicks.length === 0, "不知道在哪一页 → 一个点都不点", JSON.stringify(clicks));
  }
  // E. 标题页但像素没找到按钮 → 退回注册表坐标，别直接放弃
  {
    const { deps, clicks } = mkDeps([frame({})]);
    deps.mon.detectMenuStart = () => ({ found: true, at: null });
    const r = await ensureInGame(fakePage, "florr.io", { menuStartAt: [0.5576, 0.5422] }, deps, { enterMs: 0 });
    ok(clicks.length === 1 && Math.abs(clicks[0][1] - 0.5576) < 1e-6,
      "按钮坐标缺失 → 用 def.menuStartAt 兜底", JSON.stringify(clicks));
    ok(!r.ok, "点了但没进局 → 仍然如实报失败");
  }
}

// ---------------------------------------------------------------- ⑤ 接线自检
console.log("\n⑦ 接线自检（这几条是踩过的坑，别再踩）");
{
  const src = readFileSync(`${S}/petal-census/scripts/petal-census.mjs`, "utf8");
  const sh = readFileSync(`${S}/petal-census/scripts/petal-census.sh`, "utf8");
  ok(/export function censusOf\(/.test(src), "导出了 censusOf（纯函数，可单测）");
  ok(/export async function ensureInGame\(/.test(src), "导出了 ensureInGame");
  ok(/await ensureInGame\(/.test(src), "runOnce 真的调用了 ensureInGame（只定义不接线 = 没改）");
  const iEnsure = src.indexOf("await ensureInGame(");
  const iBackpack = src.indexOf("readBackpack(");
  ok(iEnsure > 0 && iBackpack > 0 && iEnsure < iBackpack, "ensureInGame 排在开背包**之前**", `${iEnsure} < ${iBackpack}`);
  // 三页判据一个都不能少（少一个就是"假故障"）
  ok(/hudBarFrac\(img\)/.test(src), "前置用 hudBarFrac 判局内");
  ok(/detectDeathRespawn\(img\)/.test(src), "前置认死亡页");
  ok(/detectMenuStart\(img\)/.test(src), "前置认标题页（2026-09-23 就漏了这条）");
  ok(/closeBackpack\(/.test(src) && /finally/.test(src), "finally 里关背包（人物不能一直站着）");
  // 为什么必须用 ego-browser nodejs（裸 node 会 taskSpace is not defined）
  ok(/ego-browser nodejs -e/.test(sh), "petal-census.sh 用 ego-browser nodejs -e 包一层");
  // 只看**非注释行**：注释里为了解释坑，本身就写着 `node petal-census.mjs` 这几个字，
  //  直接全文匹配恒为真 → 这条断言等于没写（实测踩到）。
  const codeLines = sh.split("\n").filter((l) => l.trim() && !l.trim().startsWith("#"));
  ok(!codeLines.some((l) => /^\s*(exec\s+)?\S*node\s+.*petal-census\.mjs/.test(l)),
    "没有任何一行代码用裸 node 跑 .mjs（会报 taskSpace undefined）");
  ok(codeLines.some((l) => /ego-browser nodejs -e/.test(l)), "真正的执行行就是 ego-browser nodejs -e 那条");
  // key 的来源：ego-browser 子进程不继承 env，必须退到 ~/.zshrc
  ok(/LOCAL_API_KEY/.test(src) && /\.zshrc/.test(src), "API key 退到 ~/.zshrc 兜底");
  ok(/不自动执行|只导出函数/.test(src), "mjs 只导出函数、不自动执行");
}

console.log(`\n结果: test-petal-census ${pass} passed, ${fail} failed ${fail === 0 ? "✅ 全部通过" : "❌"}`);
process.exit(fail === 0 ? 0 : 1);
