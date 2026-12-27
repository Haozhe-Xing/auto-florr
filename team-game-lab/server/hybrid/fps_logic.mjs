// FPS 动作块规划：纯函数，零 token、无浏览器依赖，便于单测。
// 模型一次推理产出 200ms（6×33ms）的动作；本地 MLX 实际 4~11s/步。
// 把这块动作重复铺满到下一段观测，射击/移动由宿主补齐。
export const FPS_DEFAULTS = {
  blockRepeatMs: 3000,
  chunkMs: 33,
  aimScale: 0.25,
  autoFire: true,
  fireEveryMs: 160,
  autoMove: "strafe",     // strafe | forward | none
  moveMs: 90,
};

export function cfgOf(user = {}) {
  return { ...FPS_DEFAULTS, ...(user || {}) };
}

/** 一轮动作块的执行计划；round 从 0 开始，rounds 为本步总轮数。 */
export function planBlock(action, userCfg, round, rounds) {
  const c = cfgOf(userCfg);
  const m = action?.mouse || {};
  const dx = Math.trunc(Number(m.dx) || 0);
  const dy = Math.trunc(Number(m.dy) || 0);
  const wheel = Math.trunc(Number(m.wheel) || 0);
  const slices = Array.isArray(action?.keys_33ms) ? action.keys_33ms.slice(0, 6) : [];
  // 6 切片循环播放：模型真出了键，就在重复块里按原节奏轮播。
  const ownKeys = (slices[round % Math.max(1, slices.length)] || []).slice();
  const fireEvery = Math.max(1, Math.round(Number(c.fireEveryMs) / c.chunkMs));
  let move = null;
  if (c.autoMove === "strafe") move = round % 2 === 0 ? "a" : "d";
  else if (c.autoMove === "forward") move = "w";
  return {
    round,
    rounds,
    delta: { dx: Math.round(dx * Number(c.aimScale)), dy: Math.round(dy * Number(c.aimScale)) },
    wheel: round === 0 ? wheel : 0,           // 滚轮只发一次，避免重复缩放
    fire: !!c.autoFire && round % fireEvery === 0,
    move,
    moveMs: Number(c.moveMs),
    ownKeys,
  };
}

/** 一步内的累计宿主位移，用于审计"缩放后总共移动了多少"。 */
export function accumulatedDelta(action, userCfg, rounds) {
  const c = cfgOf(userCfg);
  const m = action?.mouse || {};
  const f = Number(c.aimScale);
  return {
    dx: Math.round(Number(m.dx || 0) * f * rounds),
    dy: Math.round(Number(m.dy || 0) * f * rounds),
    rounds,
  };
}

/** 把 6 切片键序列摊平成带切片的键事件（供执行器调用）。 */
export function flattenSlices(action) {
  const slices = Array.isArray(action?.keys_33ms) ? action.keys_33ms.slice(0, 6) : [];
  const out = [];
  slices.forEach((keys, slice) => (keys || []).forEach((k) => out.push({ key: k, slice })));
  return out;
}
