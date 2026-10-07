// ego-game-daemon / test-leveling-bias.mjs
//
// 2026-10-04：「优先让 rsi 迭代（升级更快）」的回归测试。
//
// 背景：bot 在 28~30 级长期蹲花园/沙漠（这两片 attackMax 分别是 14 / 29，已 overleveled → 平凡怪、
// 经验极低），而大量 fit 区（下水道/金字塔/海洋/工厂/丛林/火蚁地狱，attackMax:null）经验更高却不去，
// 升级极慢。本套件钉死三件事：
//   ① bestFitZone(level)：返回当前等级**经验效率最高**的 fit 区（recMin 最高那片）。
//   ② buildZoneBlock：等级过高时**点名**要立刻离开去的首选冲级区；fit 区按经验从多到少排序、首选加粗。
//   ③ buildZoneHint（每步注入 3B）：等级过高时**每步**点名具体去向（沿边缘找传送门离开去某区）。
//   ④ focus.recommendFocus / buildFocusBlock：当前区域 overleveled 时**强推** focus="level"（不靠 stalled）。
//
// 跑法：node test-leveling-bias.mjs（纯 Node，无模型、无浏览器）

import {
  bestFitZone, nearestFitZone, isOverleveledForZone, buildZoneBlock, buildZoneHint,
} from "./zones.mjs";
import { recommendFocus, buildFocusBlock } from "./focus.mjs";

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? "  " + extra : ""}`); }
}

// ──────────────────────────────────────────────────────────── ① bestFitZone
console.log("\n== ① bestFitZone：当前等级经验效率最高的 fit 区 ==");

check("① 28 级：首选冲级区 = 丛林（fit 里 recMin 最高 25）",
  bestFitZone(28)?.id === "jungle");
check("① 30 级：沙漠已 overleveled(>29)，首选仍是丛林",
  bestFitZone(30)?.id === "jungle");
check("① 14 级：花园 overleveled(>14)，首选 = 蚂蚁地狱（recMin 10，目录在下水道之前）",
  bestFitZone(14)?.id === "anthell");
check("① 5 级：新手期首选 = 花园（recMin 1）",
  bestFitZone(5)?.id === "garden");
check("① 35 级：首选 = 白蚁地狱（recMin 35，elite 区经验最多）",
  bestFitZone(35)?.id === "termitehell");
check("① 等级缺失 → null（不猜区）",
  bestFitZone(null) === null);

// ──────────────────────────────────────────────────────────── ①b nearestFitZone（可达性）
console.log("\n== ①b nearestFitZone：一步可达的 fit 区（避免朝没门的墙走）==");

check("①b 29 级在花园：一步可达的 fit 区 = 沙漠（garden→desert 仍 fit，recMin 15 最高）",
  nearestFitZone(29, "花园")?.id === "desert");
check("①b 29 级在花园：绝不推荐一步到不了的丛林（reachability 优先）",
  nearestFitZone(29, "花园")?.id !== "jungle");
check("①b 20 级在沙漠：一步可达 = 海洋（desert→ocean/factory，recMin 20）",
  nearestFitZone(20, "沙漠")?.id === "ocean");
check("①b 35 级在丛林：一步可达 = 火蚁地狱（jungle→fireanthell，recMin 25）",
  nearestFitZone(35, "丛林")?.id === "fireanthell");
check("①b 当前区缺失 → 退化为 bestFitZone（29 → jungle）",
  nearestFitZone(29, null)?.id === "jungle");
check("①b 当前区不在邻接表 → 退化 bestFitZone（29 → jungle）",
  nearestFitZone(29, "冥界")?.id === "jungle");
check("①b 14 级在花园（overleveled）：一步可达 fit = 下水道",
  nearestFitZone(14, "花园")?.id === "sewers");

// ──────────────────────────────────────────────────────────── ② buildZoneBlock
console.log("\n== ② buildZoneBlock：overleveled 时点名离开 + fit 区排序 ==");

const zb29g = buildZoneBlock({ level: 29, currentRaw: "花园" });
check("② 29 级在花园：含「立刻离开」指令", zb29g.includes("立刻"));
check("② 29 级在花园：点名去一步可达的「沙漠」（不是没门的丛林）", zb29g.includes("沙漠"));
check("② 29 级在花园：标出「首选冲级区」", zb29g.includes("首选冲级区"));
check("② 29 级在花园：fit 区按经验从多到少、丛林(25+) 在 金字塔(20+) 之前",
  zb29g.indexOf("丛林(25+)") > -1 && zb29g.indexOf("丛林(25+)") < zb29g.indexOf("金字塔(20+)"));
check("② 29 级在花园：首选（一步可达）沙漠 加粗（**沙漠(15+)**）",
  zb29g.includes("**沙漠(15+)**"));

const zbOk = buildZoneBlock({ level: 20, currentRaw: "下水道" });
check("② 20 级在下水道（fit）：不含「立刻离开」（没在 overleveled 区）",
  !zbOk.includes("立刻离开"));
check("② 20 级在下水道：仍标出首选冲级区 + 加粗",
  zbOk.includes("首选冲级区") && zbOk.includes("**"));

// ──────────────────────────────────────────────────────────── ③ buildZoneHint（每步注入 3B）
console.log("\n== ③ buildZoneHint：每步点名具体去向 ==");

const zh29 = buildZoneHint({ level: 29, currentRaw: "花园" });
check("③ 29 级在花园（overleveled）：每步点名一步可达的「沙漠」",
  zh29.includes("沙漠"));
check("③ 29 级在花园：明确「走到地图边缘继续往外走」离开",
  zh29.includes("地图边缘"));
check("③ 29 级在花园：说明几乎没经验", zh29.includes("几乎没经验"));

const zhOk = buildZoneHint({ level: 20, currentRaw: "下水道" });
check("③ 20 级在下水道（fit）：不点名搬家、不报几乎没经验",
  !zhOk.includes("几乎没经验") && !zhOk.includes("传送门离开"));

// ──────────────────────────────────────────────────────────── ④ focus 强推 level
console.log("\n== ④ recommendFocus / buildFocusBlock：overleveled 强推 level ==");

const fOver = recommendFocus({ level: 29, currentOverleveled: true });
check("④ 当前 overleveled：focus 强制 = level", fOver.focus === "level");
check("④ 当前 overleveled：levelScore 足够高（>=4）", fOver.levelScore >= 4);
check("④ 当前 overleveled：理由含「等级过高」", fOver.reason.includes("等级过高"));

const fNoOver = recommendFocus({ level: 29, currentOverleveled: false, stalled: false });
check("④ 非 overleveled 且未 stalled：focus 不被 overleveled 强行拉成 level",
  fNoOver.focus !== "level" || fNoOver.levelScore < 4);

const fbOver = buildFocusBlock({ level: 29, currentOverleveled: true });
check("④ buildFocusBlock（overleveled）：含「等级过高」下令搬家",
  fbOver.includes("等级过高") && fbOver.includes("level"));

console.log(`\n==== 测试完成：pass=${pass} fail=${fail} ====`);
if (fail > 0) process.exit(1);
