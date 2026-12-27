// 游戏就绪门禁（纯函数，零 token，可单测）。
// 目的：区分"页面还没进入可玩状态"与"模型不出动作"——上一轮 8 步空动作
// 实际是 matchmaking 加载屏，模型正确选择等待，不是解码故障。
export const DEFAULT_READY = {
  enabled: true,
  timeoutMs: 120000,
  pollMs: 1500,
  minCanvas: 1,
  // 任一命中即认为仍在加载/匹配（默认覆盖 shellshock 的"正在炒蛋…"等轮播文案）
  textGone: [
    "正在[^。\\n]{0,12}[…\\.]",
    "\\b(loading|matchmaking|connecting|please wait)\\b",
    "加载中",
  ],
  // 配置了则必须任一命中才放行（例：["WASD|ammo|score|kill"]）
  textHas: [],
  // 需要连续两帧截图不同（画面在动），防止静态菜单被误判为对局
  requireCanvasMotion: true,
  stableFrames: 2,
};

const re = (p) => new RegExp(p, "i");

/**
 * @param snap { text, canvas, hash, prevHash }
 * @param cfg  覆盖 DEFAULT_READY 的字段
 * @returns { ready:boolean, reason:string }
 */
export function evaluateReady(snap, cfg = {}) {
  const c = { ...DEFAULT_READY, ...cfg };
  if (!c.enabled) return { ready: true, reason: "disabled" };
  const text = String(snap?.text || "");
  const bad = [];

  if (Number(c.minCanvas) > 0 && Number(snap?.canvas || 0) < c.minCanvas) {
    bad.push("no-canvas");
  }
  const loading = (c.textGone || []).filter((p) => re(p).test(text));
  if (loading.length) bad.push("loading-text:" + loading.join(","));
  const has = c.textHas || [];
  if (has.length && !has.some((p) => re(p).test(text))) bad.push("no-hud-text");

  const motionKey = c.requireFrameChange ?? c.requireCanvasMotion;
  if (motionKey && snap?.hash && snap.hash === snap.prevHash) {
    bad.push("static-frame");
  }

  if (bad.length) return { ready: false, reason: bad.join("|") };
  return { ready: true, reason: "ok" };
}

/** 连续稳定计数：避免单帧偶然满足条件就放行。 */
export function makeStableGate(cfg = {}) {
  const need = Math.max(1, Number(cfg.stableFrames || DEFAULT_READY.stableFrames));
  let streak = 0;
  return (snap) => {
    const r = evaluateReady(snap, cfg);
    streak = r.ready ? streak + 1 : 0;
    return { ...r, ready: r.ready && streak >= need, streak, need };
  };
}
