// ego-game-daemon / test-xp.mjs —— 经验曲线（xp.mjs）的回归测试。
//
// 为什么要有：经验条读数 `pct` 是"本级内的进度"，而**不同等级升一级要的经验差 120 倍**
// （28 级 2600、100 级 313075）。换算表抄错一格，或者跨级时把级内进度算成了
// +1 而不是 −0.88，奖励函数会静默地算错 —— 不会报错，只会让 RSI 学歪。
// 所以用答案已知的数据把它钉死，纯 Node 就能跑，进 regress-gate 部署前必过。
//
// 跑法：node test-xp.mjs
//
// 设计不变量（被下面断言钉死）：
//   · `levels === levelGain + pctGain`（完整级当量 = 整数级跳变 + 级内小数进度）；
//   · 跨级时 `pctGain` 为**负**是正确的（进度条归零），不是 bug；
//   · 任何非法输入只返回 null / 0，**绝不返回 NaN 或 Infinity**（进了 Q 表就是灾难）。

import {
  XP_TO_NEXT, XP_TABLE_MAX_LEVEL, XP_TAIL_RATIO, XP_LEVEL_CAP,
  xpToNext, xpAt, xpAbs, levelCoord, xpDelta, xpRate, xpEtaMs,
} from "./xp.mjs";

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}
const near = (a, b, eps = 1e-6) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= eps;

console.log("[1] 表的形状（抄错一格会在相邻比值上显毛刺，这里把形状钉死）");
check("need 数组下标 = 当前等级，need[28] = 2600（实测正在打的那一级）", XP_TO_NEXT[28] === 2600, String(XP_TO_NEXT[28]));
check("need[0] 是占位 0（没有 0 级）", XP_TO_NEXT[0] === 0);
check("表长 = XP_TABLE_MAX_LEVEL + 1", XP_TO_NEXT.length === XP_TABLE_MAX_LEVEL + 1,
  `${XP_TO_NEXT.length} vs ${XP_TABLE_MAX_LEVEL + 1}`);
check("全程单调递增（升一级永远更贵）",
  XP_TO_NEXT.slice(1).every((v, i) => i === 0 || v > XP_TO_NEXT[i]));
// 13 级以上相邻比值必须落在平滑区间。1~12 级本来就陡（25→50→75→100），不在校验范围。
const ratios = [];
for (let L = 13; L < XP_TABLE_MAX_LEVEL; L++) ratios.push(XP_TO_NEXT[L + 1] / XP_TO_NEXT[L]);
check("13 级以上相邻比值全在 1.02~1.15（抄错数会显毛刺）",
  ratios.every((r) => r >= 1.02 && r <= 1.15),
  `min=${Math.min(...ratios).toFixed(4)} max=${Math.max(...ratios).toFixed(4)}`);
check("末段比值 ≈ XP_TAIL_RATIO（外推用的就是这个比值）",
  near(XP_TO_NEXT[XP_TABLE_MAX_LEVEL] / XP_TO_NEXT[XP_TABLE_MAX_LEVEL - 1], XP_TAIL_RATIO, 0.002),
  (XP_TO_NEXT[XP_TABLE_MAX_LEVEL] / XP_TO_NEXT[XP_TABLE_MAX_LEVEL - 1]).toFixed(4));

console.log("[2] xpToNext / xpAt（查表 + 外推 + 兜底）");
check("xpToNext(60) = 26675", xpToNext(60) === 26675, String(xpToNext(60)));
check("xpToNext(100) = 313075（与 28 级差 120 倍，这就是为什么必须换算）",
  xpToNext(100) === 313075, String(xpToNext(100)));
check("xpAt(28) = 22800（升到 28 级的累计经验）", xpAt(28) === 22800, String(xpAt(28)));
check("xpAt(L+1) − xpAt(L) === xpToNext(L)（累计与单级自洽）",
  [1, 28, 60, 100, 150].every((L) => xpAt(L + 1) - xpAt(L) === xpToNext(L)));
// 表外外推：必须给出"量级对"的数，不能是 NaN/Infinity（那会把奖励函数打穿）
const ext = xpToNext(XP_TABLE_MAX_LEVEL + 40);
check("表外按几何比值外推，仍然是有限正数", Number.isFinite(ext) && ext > 0, String(ext));
check("外推单调递增且不超过等级上限太多（上限 311 级）",
  xpToNext(XP_LEVEL_CAP) > xpToNext(XP_TABLE_MAX_LEVEL) && Number.isFinite(xpToNext(XP_LEVEL_CAP)));
check("非法等级（0 / 负 / NaN / undefined）→ 0，不是 NaN",
  xpToNext(0) === 0 && xpToNext(-5) === 0 && xpToNext(NaN) === 0 && xpToNext(undefined) === 0);
check("小数等级按 floor 取（28.9 级仍按 28 级算需求）", xpToNext(28.9) === xpToNext(28));

console.log("[3] levelCoord / xpAbs（级坐标与绝对经验）");
check("levelCoord(28@0.31) = 28.31", near(levelCoord({ level: 28, pct: 0.31 }), 28.31));
check("pct 越界被夹到 0..1（−0.5 → 0，1.7 → 1）",
  near(levelCoord({ level: 28, pct: -0.5 }), 28) && near(levelCoord({ level: 28, pct: 1.7 }), 29));
check("levelCoord 缺等级 → null（不返回 NaN）", levelCoord({ pct: 0.3 }) === null && levelCoord({}) === null);
check("xpAbs(28@0) = xpAt(28) = 22800", xpAbs({ level: 28, pct: 0 }) === 22800, String(xpAbs({ level: 28, pct: 0 })));
check("xpAbs(28@1) = xpAt(29) = 25400（本级满 = 下一级起点）",
  xpAbs({ level: 28, pct: 1 }) === 25400, String(xpAbs({ level: 28, pct: 1 })));
check("xpAbs(28@0.5) = 22800 + 1300 = 24100", xpAbs({ level: 28, pct: 0.5 }) === 24100);
check("xpAbs 非法等级 → null", xpAbs({ level: 0, pct: 0.5 }) === null && xpAbs({}) === null);

console.log("[4] xpDelta：完整级当量 = 整数级跳变 + 级内进度");
const same = xpDelta({ level: 28, pct: 0.3038 }, { level: 28, pct: 0.31646 });
check("同级：levels === pctGain（0.01266）", same.ok && near(same.levels, 0.01266, 1e-9), String(same.levels));
check("同级：xp 用曲线换算（0.01266 级 × 2600 = 32.916）", near(same.xp, 32.916, 0.01), String(same.xp));
// 🔴 最容易被写错的一处：跨级时 pct 从 0.9 归零到 0.02，
//    级内那一段是 −0.88，加上整数级 +1 才是真的 +0.12。
const up = xpDelta({ level: 28, pct: 0.9 }, { level: 29, pct: 0.02 });
check("跨级：levelGain = 1", up.levelGain === 1);
check("跨级：pctGain = −0.88（进度条归零，**负数是正确的**）", near(up.pctGain, -0.88, 1e-9), String(up.pctGain));
check("跨级：levels = 0.12（= levelGain + pctGain）", near(up.levels, 0.12, 1e-9), String(up.levels));
check("不变量 levels === levelGain + pctGain（对所有用例）",
  [same, up].every((d) => near(d.levels, d.levelGain + d.pctGain, 1e-9)));
check("跨级：xp 用两端绝对经验算（25140 → 25456.5，差 316.5）", near(up.xp, 316.5, 1e-6), String(up.xp));
check("连升两级：levels = 1.2（28@0.9 → 30@0.1）",
  near(xpDelta({ level: 28, pct: 0.9 }, { level: 30, pct: 0.1 }).levels, 1.2, 1e-9));
check("没读数（任一端缺 level/pct）→ ok=false 且各分量归零，不返回 NaN",
  [xpDelta({}, { level: 28, pct: 0.3 }), xpDelta({ level: 28, pct: 0.3 }, {}), xpDelta({}, {})]
    .every((d) => d.ok === false && d.levels === 0 && d.xp === 0 && Number.isFinite(d.levels)));

console.log("[5] xpRate / xpEtaMs（速率与预估，不能产出 Infinity）");
// 实测口径：3.25 小时涨 0.01266 级（RSI 那台机器的真实速率）
const r1 = xpRate(same, 3.25 * 3600000);
check("速率：级/小时 = levels ÷ 小时", near(r1.levelsPerHour, 0.01266 / 3.25, 1e-9), String(r1.levelsPerHour));
check("速率：经验/小时 = xp ÷ 小时（≈10）", near(r1.xpPerHour, 32.916 / 3.25, 1e-6), String(r1.xpPerHour));
check("ms ≤ 0 不给速率（返回 null，而不是 Infinity —— Infinity 进 Q 表会洗掉整条臂）",
  xpRate(same, 0).levelsPerHour === null && xpRate(same, -100).xpPerHour === null);
check("增量无效 → 速率为 null", xpRate({ ok: false }, 3600000).levelsPerHour === null);
check("ETA：剩 0.69 级 ÷ 0.0194 级/小时 ≈ 35.6 小时",
  near(xpEtaMs({ level: 28, pct: 0.31, levelsPerHour: 0.0194 }) / 3600000, 35.567, 0.01),
  String(xpEtaMs({ level: 28, pct: 0.31, levelsPerHour: 0.0194 })));
check("速率为 0 / 负 / 缺 → ETA 为 null（不能打成\"还有 0 秒升级\"这种假信号）",
  xpEtaMs({ level: 28, pct: 0.31, levelsPerHour: 0 }) === null &&
  xpEtaMs({ level: 28, pct: 0.31, levelsPerHour: -1 }) === null &&
  xpEtaMs({ level: 28, pct: 0.31 }) === null);

console.log("[6] 实战口径：不同等级同样的 Δpct，经验点数差两个数量级");
const a28 = xpDelta({ level: 28, pct: 0.30 }, { level: 28, pct: 0.31 }).xp;
const a100 = xpDelta({ level: 100, pct: 0.30 }, { level: 100, pct: 0.31 }).xp;
check("同级 Δpct=0.01：28 级 = 26 经验，100 级 = 3130.75 经验",
  near(a28, 26, 1e-6) && near(a100, 3130.75, 1e-6), `${a28} / ${a100}`);
check("两者 levels 相同（级当量才是可横向比的口径）",
  near(xpDelta({ level: 28, pct: 0.30 }, { level: 28, pct: 0.31 }).levels,
       xpDelta({ level: 100, pct: 0.30 }, { level: 100, pct: 0.31 }).levels, 1e-12));

console.log(`\n通过 ${pass} / 失败 ${fail}`);
process.exit(fail ? 1 : 0);
