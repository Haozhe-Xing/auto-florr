// 整页重载的限流闸门。
//
// 为什么需要它：曾经 loading 分支只要连续 12 次读到「连接中」就整页 reload，于是服务端
// 繁忙/不可达时变成"每 ~9 分钟刷一次、一小时刷 5 次"的重启风暴 —— 一夜 7 轮刷了 **35 次**、
// 一次都没进去，而真正的原因（证书链残缺）被满屏 restart 淹没，信噪比极差。
//
// 反复刷新既解决不了"服务端繁忙"，也不会让服务端更快好起来，所以统一收口到这道闸：
//   - **首次立即放行**：第一次重载通常是对的（能救回真正卡住的页面，也是"页面主线程挂死"
//     的唯一解法），所以不惩罚它。
//   - **其后指数退避**：firstDelay → ×2 → … → maxDelay 封顶。默认 5/10/20/40/60/60…
//     分钟，即一段长时间故障里最终稳定在"每小时最多刷一次"。
//   - **取得进展就归零**：重新回到对局（或任何"真的推进了"的信号）后 reset()，
//     让下一次故障重新从最短间隔开始，避免把上一次故障的惩罚带到新故障上。
//
// 时钟可注入，纯逻辑无副作用 —— 所以可以离线单测（见 test-daemon.mjs）。

// 间隔取值的脏值语义：null / undefined / "" / NaN / 负数 → **退回默认值**，绝不退化成
// "不限流"（比 0 大的一律照用；0 是显式的"不等待"，只在调试时才该出现）。
const delayNum = (v, dflt) => {
  if (v === undefined || v === null || v === "") return dflt;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
};

export class ReloadGate {
  /**
   * @param {object} [opts]
   * @param {number} [opts.firstDelayMs] 第一次重载之后要等多久才允许下一次（默认 5 分钟）
   * @param {number} [opts.maxDelayMs]   退避上限（默认 60 分钟）
   * @param {() => number} [opts.clock]  取当前时间的函数（测试用）
   */
  constructor({ firstDelayMs = 300000, maxDelayMs = 3600000, clock = Date.now } = {}) {
    this.firstDelayMs = delayNum(firstDelayMs, 300000);
    this.maxDelayMs = Math.max(this.firstDelayMs, delayNum(maxDelayMs, 3600000));
    this.clock = clock;
    this.used = 0;          // 已经放行过多少次重载
    this.nextAllowedAt = 0; // 0 = 立刻放行
    this.lastDelayMs = 0;   // 上一次放行后设定的间隔（供日志/面板展示）
  }

  /** 现在能不能重载。不能的话 waitMs 是还要等多久。 */
  check(now = this.clock()) {
    const waitMs = this.nextAllowedAt - now;
    if (waitMs > 0) return { allowed: false, waitMs, used: this.used };
    return { allowed: true, waitMs: 0, used: this.used };
  }

  /**
   * 记一次"刚刚放行并执行了重载"，返回本次之后到下一次放行要等多久。
   * 间隔序列：firstDelay, firstDelay×2, firstDelay×4, … 直到 maxDelay 封顶。
   */
  recordUse(now = this.clock()) {
    this.used += 1;
    const delay = Math.min(this.firstDelayMs * 2 ** (this.used - 1), this.maxDelayMs);
    this.lastDelayMs = delay;
    this.nextAllowedAt = now + delay;
    return delay;
  }

  /** 取得进展（回到对局等）→ 全部归零，下次故障重新从最短间隔开始。 */
  reset() {
    const had = this.used;
    this.used = 0;
    this.nextAllowedAt = 0;
    this.lastDelayMs = 0;
    return had;
  }

  /** 给日志/事件用的快照。 */
  stats() {
    return { used: this.used, nextInMs: Math.max(0, this.nextAllowedAt - this.clock()), lastDelayMs: this.lastDelayMs };
  }
}

/**
 * 从「连续读了几次 loading」与「每次等多久」推出"该不该考虑刷新"的耐心门槛。
 * 保留老语义（loadingRestartAfter × loadingWaitMs）但抽成函数，便于单测与覆盖。
 *
 * 脏值语义（踩过一次：显式传 null 时整条门槛退化成 0，于是"耐心"消失、立刻开刷）：
 *   - null / undefined / "" / NaN → **用默认值**（视为"没配"）
 *   - 0 → 真的是 0（= 不攒耐心，但仍要过闸门的退避）
 *   - 负数 → 夹到 0
 */
const patienceNum = (v, dflt) => {
  if (v === undefined || v === null || v === "") return dflt;
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, n) : dflt;
};

export function loadingKickoffMs({ loadingRestartAfter = 12, loadingWaitMs = 45000 } = {}) {
  return patienceNum(loadingRestartAfter, 12) * patienceNum(loadingWaitMs, 45000);
}
