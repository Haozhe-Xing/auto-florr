// ego-game-daemon / zonenav.mjs
//
// 2026-10-07：「区域迁移导航」—— 让 bot **真的走出**当前区域，而不只是"知道该走"。
//
// 背景（为什么要这个模块）：
//   决策层（zones.mjs 的 buildZoneBlock / buildZoneHint + focus 强推 level）已经能正确判出
//   「在 29 级的花园是 overleveled、该搬到沙漠」。但 3B 操控层**走不出去**：实测 4 次重启 +
//   4 种提示措辞，bot 始终 `zone_enter` 只有花园、xpPct 恒 0.424 不涨。
//
//   根因（读 daemon.mjs 的移动实现得出）：
//     · 移动是**鼠标跟随**：`action.aim` → `core.at()` → `page.mouse.move()`，角色朝准星走。
//     · 模型有极强的"原地待机"倾向（实测连续 21 步全给 [0.5,0.5]）。
//     · 现有的 anti-idle（daemon.mjs:3547）只在**贴中心**时才改向，且半径只有 **0.32**、
//       方向**每步随机**（`Math.random()*2π`）⇒ 在中心附近打转，**永远到不了地图边缘**。
//
//   所以这里补一层：进入"迁移行走"状态后，**连续多步强制把 aim 顶到地图边缘的同一方向**，
//   让角色一路走出去，直到 `zoneCurrent` 变了（= 穿过边界）才收工。
//
// 设计约束：
//   · 纯函数、无副作用、不碰浏览器 —— 逻辑全可离线测（test-zonenav.mjs）。
//   · 只在**确实 overleveled** 时才启动（复用 zones.mjs 的判定，口径与决策层完全一致）。
//   · 有兜底：步数上限、危险度上限、非 ingame 立刻放弃，绝不能把 bot 困在"一直往外走"。
//   · 方向按 attempt 轮转（8 个罗盘方向）：一个方向走不通，下一次换另一个方向重试。

import { isOverleveledForZone, isConcreteZone, nearestFitZone, normalizeZoneName, zoneById } from "./zones.mjs";

/** 8 个罗盘方向：attempt 递增时依次尝试，保证重试能覆盖不同的地图边缘。 */
export const EXIT_DIRS = [
  { key: "E", label: "右", ang: 0 },
  { key: "SE", label: "右下", ang: Math.PI / 4 },
  { key: "S", label: "下", ang: Math.PI / 2 },
  { key: "SW", label: "左下", ang: (3 * Math.PI) / 4 },
  { key: "W", label: "左", ang: Math.PI },
  { key: "NW", label: "左上", ang: (5 * Math.PI) / 4 },
  { key: "N", label: "上", ang: (3 * Math.PI) / 2 },
  { key: "NE", label: "右上", ang: (7 * Math.PI) / 4 },
];

export const NAV_DEFAULTS = {
  // 一个方向最多走多少步。决策间隔中位 ~10s ⇒ 90 步 ≈ 15 分钟，足够横穿一片区。
  maxSteps: 90,
  // aim 顶到**离中心多远**（归一化距离：**最大值 0.5 = 屏幕边缘**）。
  // 0.45 = 贴着边缘走（到边距离的 90%）—— 必须明显大于 anti-idle 的 0.32，
  // 否则还是在中心附近打转、到不了边界。
  // 🔴 不能取 0.5：正贴边角会点进 UI（面板/小地图），且光标会被夹在视口里。
  radius: 0.45,
  // 危险度上限：仅对"非 overleveled 的兜底"有意义。overleveled 迁移计划带 ignoreDanger=true，
  // shouldAbort 会跳过这一档（见下方说明），否则 bot 一走到区边缘（危险度飙到 0.9~1.0）就被卡在
  // 边界内、永远跨不过去，结果卡在 0-XP 区里 8+ 小时不升级。
  dangerAbort: 0.85,
};

const clamp01 = (v) => Math.min(0.97, Math.max(0.03, Number(v) || 0));

/**
 * 规划一次"离开当前区域"的行走。
 *
 * @returns 迁移计划；不需要迁移 / 条件不足 → null（调用方据此不动 aim，保持原行为）。
 */
export function planExit({ level, zoneRaw, attempt = 0, opts = {} } = {}) {
  const maxSteps = opts.maxSteps ?? NAV_DEFAULTS.maxSteps;
  const radius = opts.radius ?? NAV_DEFAULTS.radius;

  if (level == null) return null;

  const concrete = isConcreteZone(zoneRaw);

  if (!opts.force) {
    // 正常路径：必须认得出具体区域 + 确实 overleveled（2026-10-04 闸门，保住 hazard 不失效）
    if (!concrete) return null;
    if (!isOverleveledForZone(level, zoneRaw)) return null;
  } else {
    // 强制路径（2026-10-09）：区域识别彻底失效（只剩匿名 区域#N）、zoneCurrent 永远为 null，
    // 但 betterflorr 等级 + run.xpPct 冻结证明 bot 卡在 0-XP 区。此时不依赖区域名：
    // · 认得出区域且明明没 overleveled → 不该强制搬（保住正常路径语义）；
    // · 其余（认不出 / 认得出但 overleveled）→ 按等级直接挑"当前等级最适合的区"作去向。
    if (concrete && !isOverleveledForZone(level, zoneRaw)) return null;
  }

  const fromId = normalizeZoneName(zoneRaw);   // 匿名/缺失 → null（nearestFitZone 退化为全局最佳）
  const target = nearestFitZone(level, fromId);
  // 没有可去的适配区，或"最适合的区就是脚下这片" → 不必走。
  if (!target || target.id === fromId) return null;

  const k = ((Number(attempt) || 0) % EXIT_DIRS.length + EXIT_DIRS.length) % EXIT_DIRS.length;
  const dir = EXIT_DIRS[k];
  const from = zoneById(fromId);

  return {
    active: true,
    step: 0,
    attempt: Number(attempt) || 0,
    fromZone: String(zoneRaw ?? "未知区域"),
    fromId: fromId ?? "unknown",
    fromName: from?.name ?? String(zoneRaw ?? "未知区域"),
    target: { id: target.id, name: target.name },
    dirKey: dir.key,
    dirLabel: dir.label,
    angle: dir.ang,
    radius,
    maxSteps,
    forced: !!opts.force,
    // 🔴 迁移计划全部来自 overleveled / 强制搬迁（卡在 0-XP 区 = 边缘危险是假高）。
    // 带 ignoreDanger=true，让 shouldAbort 跳过危险度检查，否则 bot 永远跨不过区边界。
    ignoreDanger: true,
  };
}

/**
 * 当前这一步该把准星顶到哪 —— 一个**固定方向上的远点**。
 * 连续多步返回同一个点，角色才会一路朝那个方向走出去（这正是 anti-idle 做不到的地方：
 * 它每步随机换方向）。
 */
export function exitAim(plan) {
  if (!plan?.active) return null;
  return [
    clamp01(0.5 + plan.radius * Math.cos(plan.angle)),
    clamp01(0.5 + plan.radius * Math.sin(plan.angle)),
  ];
}

/**
 * 走完一步后推进状态。
 * @returns { plan, arrived, timedOut }
 *   arrived  —— zoneCurrent 变成了**另一个具体区域** ⇒ 穿过边界了，收工。
 *   timedOut —— 这个方向走到步数上限还没出去 ⇒ 换下一个方向重试。
 */
export function advance(plan, { zoneRaw = null, xpGaining = false } = {}) {
  if (!plan?.active) return { plan: null, arrived: false, timedOut: false };
  const next = { ...plan, step: plan.step + 1 };

  // 强制路径（区域名失效）：到达信号改为"XP 开始涨"（betterflorr 等级 + run.xpPct 权威），
  // 不再依赖区域名变化（匿名 区域#N 永远变不出具体名）。至少走 1 步才判定，
  // 避免首帧陈旧读数把"本就在 farm 区"误判成刚到达而立刻收工。
  if (xpGaining && next.step >= 1) {
    return { plan: { ...next, active: false }, arrived: true, timedOut: false };
  }
  // 正常路径：只在"具体区域名"上判定到达（与 zoneCurrent 的推进口径一致）：
  // 匿名记账名（区域#N）不能算到达，否则 OCR 一抖就误判"已经出去了"。
  if (isConcreteZone(zoneRaw) && String(zoneRaw) !== String(plan.fromZone)) {
    return { plan: { ...next, active: false }, arrived: true, timedOut: false };
  }
  if (next.step >= plan.maxSteps) {
    return { plan: { ...next, active: false }, arrived: false, timedOut: true };
  }
  return { plan: next, arrived: false, timedOut: false };
}

/**
 * 是否该放弃这次迁移。绝不能让 bot 卡在"一直往外走"：
 *   · 不在局内（死了 / loading / menu）→ 放弃；
 *   · 危险度过高 → 先保命（**除非 plan.ignoreDanger**：overleveled 迁移时边缘危险是假高，跳过）。
 *
 * @param ignoreDanger 显式覆盖：为 true 时只按"非 ingame"兜底，不因为危险度放弃。
 *   调用方（daemon.mjs）传入 plan.ignoreDanger 即可——所有迁移计划都 overleveled，故恒为 true。
 */
export function shouldAbort(plan, { danger = 0, screen = "", ignoreDanger = false } = {}) {
  if (!plan?.active) return false;
  if (screen && String(screen) !== "ingame") return true;
  if (ignoreDanger) return false; // overleveled 迁移：不因为边缘假高危险放弃（由调用方显式传入）
  if (Number(danger) >= NAV_DEFAULTS.dangerAbort) return true;
  return false;
}
