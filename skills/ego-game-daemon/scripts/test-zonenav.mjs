// ego-game-daemon / test-zonenav.mjs
//
// 2026-10-07：区域迁移导航（zonenav.mjs）的回归套件。
// 钉死四件事：
//   ① planExit 的**闸门**：认不出区域 / 不 overleveled / 没目标 → 一律 null（绝不瞎走）。
//   ② exitAim：连续多步**同一个方向的远点**（这是 anti-idle 做不到的关键）。
//   ③ advance：区域变成另一个具体区 = 到达；走到步数上限 = 超时换方向。
//   ④ shouldAbort：不在局内 / 危险过高 → 放弃，绝不把 bot 困在"一直往外走"。
//
// 跑法：node test-zonenav.mjs（纯 Node，无模型、无浏览器）

import { planExit, exitAim, advance, shouldAbort, EXIT_DIRS, NAV_DEFAULTS } from "./zonenav.mjs";

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? "  " + extra : ""}`); }
}

// ─────────────────────────────────── ① 闸门：不迁移就绝不动 aim
console.log("\n== ① planExit 闸门 ==");

check("① 等级缺失 → null", planExit({ level: null, zoneRaw: "花园" }) === null);
check("① 区域缺失 → null", planExit({ level: 29, zoneRaw: null }) === null);
check("① 匿名记账名（区域#3）→ null（不能拿它迁移）",
  planExit({ level: 29, zoneRaw: "区域#3" }) === null);
check("① 未 overleveled（5 级在花园）→ null",
  planExit({ level: 5, zoneRaw: "花园" }) === null);
check("① attackMax=null 的区永远不 overleveled（35 级在丛林）→ null",
  planExit({ level: 35, zoneRaw: "丛林" }) === null);

// ─────────────────────────────────── ② 该迁移：目标与方向
console.log("\n== ② planExit 目标与方向 ==");

const p29 = planExit({ level: 29, zoneRaw: "花园" });
check("② 29 级在花园 → 产出计划", !!p29);
check("② 目标 = 一步可达的沙漠（不是够不到的丛林）",
  p29?.target?.id === "desert", `实际=${p29?.target?.id}`);
check("② fromId 正确归一为 garden", p29?.fromId === "garden", `实际=${p29?.fromId}`);
check("② attempt=0 → 第一个罗盘方向（右）", p29?.dirKey === "E" && p29?.dirLabel === "右");
check("② 不同 attempt → 换方向（重试覆盖别的边缘）",
  planExit({ level: 29, zoneRaw: "花园", attempt: 2 })?.dirKey === "S");
check("② attempt 越界取模回绕（attempt=8 → 回到 E）",
  planExit({ level: 29, zoneRaw: "花园", attempt: 8 })?.dirKey === "E");
check("② 方向表共 8 个罗盘方向", EXIT_DIRS.length === 8);

// ─────────────────────────────────── ③ exitAim：同一方向的远点
console.log("\n== ③ exitAim 朝外且连续一致 ==");

const a1 = exitAim(p29);
const a2 = exitAim({ ...p29, step: 5 });
check("③ 返回二维坐标", Array.isArray(a1) && a1?.length === 2);
// 🔴 这里钉的是"必须比 anti-idle 更朝外"：daemon.mjs 的空转保护只把 aim 顶到 0.32
//    （且每步随机换方向）—— 那是在中心附近打转，到不了边界。本模块必须明显更靠外。
const R = Math.hypot(a1[0] - 0.5, a1[1] - 0.5);
check("③ 明显比 anti-idle(0.32) 更朝外，贴边走",
  R > 0.4, `实际半径=${R.toFixed(2)}`);
check("③ 坐标被夹在视口内（不贴死 1.0 边角）",
  a1[0] >= 0.03 && a1[0] <= 0.97 && a1[1] >= 0.03 && a1[1] <= 0.97,
  `实际=${JSON.stringify(a1)}`);
check("③ 连续多步方向一致（这才是能走出边界的关键）",
  Math.abs(a1[0] - a2[0]) < 1e-9 && Math.abs(a1[1] - a2[1]) < 1e-9);
check("③ 计划已结束（active=false）→ 不再给 aim",
  exitAim({ ...p29, active: false }) === null);

// ─────────────────────────────────── ④ advance：到达 / 超时
console.log("\n== ④ advance 推进与收工 ==");

const adv1 = advance(p29, { zoneRaw: "花园" });
check("④ 同区 → 步数 +1，未到达未超时",
  adv1.plan?.step === 1 && !adv1.arrived && !adv1.timedOut);
check("④ 区域变成沙漠 → arrived", advance(p29, { zoneRaw: "沙漠" }).arrived === true);
check("④ 匿名记账名不算到达（OCR 抖动不能误判出去）",
  advance(p29, { zoneRaw: "区域#7" }).arrived === false);
check("④ 区域为 null 不算到达", advance(p29, { zoneRaw: null }).arrived === false);

const short = planExit({ level: 29, zoneRaw: "花园", opts: { maxSteps: 3 } });
let cur = short, timed = false;
for (let k = 0; k < 3; k++) {
  const r = advance(cur, { zoneRaw: "花园" });
  cur = r.plan;
  if (r.timedOut) timed = true;
}
check("④ 走到步数上限 → timedOut（换方向重试）", timed);

// ─────────────────────────────────── ⑤ shouldAbort：兜底
console.log("\n== ⑤ shouldAbort 兜底 ==");

check("⑤ 局内 + 低危 → 不放弃",
  shouldAbort(p29, { danger: 0.1, screen: "ingame" }) === false);
check("⑤ 不在局内（死了/menu/loading）→ 放弃",
  shouldAbort(p29, { danger: 0, screen: "dead" }) === true);
check("⑤ 危险过高 → 先保命",
  shouldAbort(p29, { danger: 0.9, screen: "ingame" }) === true);
check("⑤ 危险阈值取自 NAV_DEFAULTS",
  shouldAbort(p29, { danger: NAV_DEFAULTS.dangerAbort - 0.01, screen: "ingame" }) === false);
check("⑤ 计划已结束 → 不谈放弃",
  shouldAbort({ ...p29, active: false }, { danger: 1, screen: "dead" }) === false);

// 🔴 2026-10-09 修正：overleveled 迁移计划 ignoreDanger=true，边缘假高危险不应让 bot 卡在边界内
check("⑤ 迁移计划 ignoreDanger：危险飙到 0.9 也不放弃（否则永远跨不过区边界）",
  shouldAbort(p29, { danger: 0.9, screen: "ingame", ignoreDanger: p29.ignoreDanger }) === false);
check("⑤ 迁移计划 ignoreDanger：危险到 1.0 仍不放弃",
  shouldAbort(p29, { danger: 1.0, screen: "ingame", ignoreDanger: p29.ignoreDanger }) === false);
check("⑤ 但屏幕非 ingame 仍放弃（真死了要保命）",
  shouldAbort(p29, { danger: 0.95, screen: "dead", ignoreDanger: p29.ignoreDanger }) === true);
check("⑤ 显式 ignoreDanger 选项同样生效",
  shouldAbort(p29, { danger: 0.95, screen: "ingame", ignoreDanger: true }) === false);

// ─────────────────────────────────── ⑥ 2026-10-09 强制搬迁（区域名识别失效兜底）
console.log("\n== ⑥ 强制搬迁（force）：区域名失效时按等级走出去 ==");

check("⑥ 等级缺失 + force → null（等级是强制搬迁唯一硬依据）",
  planExit({ level: null, zoneRaw: null, opts: { force: true } }) === null);
check("⑥ 匿名区 + force → 产出计划（不再因 zoneRaw 非具体而 null）",
  !!planExit({ level: 29, zoneRaw: "区域#3", opts: { force: true } }));
const pf = planExit({ level: 29, zoneRaw: null, opts: { force: true } });
check("⑥ 等级 29 + 区域缺失 + force → 产出计划", !!pf);
check("⑥ 强制计划 target 是具体 fit 区（nearestFitZone(level,null)）",
  pf && typeof pf.target?.id === "string" && pf.target.id.length > 0 && pf.target.id !== "unknown",
  `target=${pf?.target?.id}`);
check("⑥ 强制计划 forced=true / ignoreDanger=true",
  pf && pf.forced === true && pf.ignoreDanger === true);
check("⑥ 强制计划 fromId 回退为 unknown（区域名缺失）",
  pf && pf.fromId === "unknown" && pf.fromZone === "未知区域");
check("⑥ 认得出且没 overleveled 的区（29 级在丛林）→ 不强制搬（保住正常路径语义）",
  planExit({ level: 29, zoneRaw: "丛林", opts: { force: true } }) === null);

// 到达信号改用 XP 上涨（不依赖区域名变化）
const advG = advance(pf, { zoneRaw: "区域#9", xpGaining: true });
check("⑥ 强制计划：XP 开始涨 → arrived（不依赖区域名）", advG.arrived === true);
const advNo = advance(pf, { zoneRaw: "区域#9", xpGaining: false });
check("⑥ 强制计划：XP 仍冻结 → 未到达未超时（继续走）",
  advNo.arrived === false && advNo.timedOut === false && advNo.plan?.step === 1);
check("⑥ 强制计划走到具体区（沙漠≠未知区域）→ arrived（正常路径也生效）",
  advance(pf, { zoneRaw: "沙漠" }).arrived === true);

console.log(`\n==== 测试完成：pass=${pass} fail=${fail} ====`);
if (fail > 0) process.exitCode = 1;
