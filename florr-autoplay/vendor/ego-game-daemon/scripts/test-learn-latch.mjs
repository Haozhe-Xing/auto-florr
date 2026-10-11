// 集成测试：周期学习闩锁（daemon.mjs 主循环内的「周期性强化学习」块）
// 直接复用 rl.mjs + xp.mjs 的真实实现，并逐字镜像 daemon.mjs 里的 learn 块逻辑，
// 证明：① 经验条增量≥噪声门槛时发出 rl_reward kind=learn 并推进 Q；
//       ② 滚动基线在每次计奖后推进；③ 与 rlOnLifeEnd 不重复计奖；④ 噪声/OCR 抖动被门槛挡住。
import * as rl from "./rl.mjs";
import * as xpCurve from "./xp.mjs";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("  ✓", m); } else { fail++; console.log("  ✗", m); } };

// ---- 镜像 daemon.mjs 的 learn 块（保持逐字一致，仅把全局变量换成闭包内变量）----
function makeHarness() {
  const rlLr = 0.3;
  const rlWeights = { alpha: 1, beta: 1, gamma: null };
  let activeMode = "farm";
  let rlState = { Q: { farm: 0, explore: 0 }, n: { farm: 0, explore: 0 } };
  let xpLifeStartLevel = null, xpLifeStartPct = null;
  let run = { lastLevel: null, xpPct: null };
  let lastRlLearnAt = 0;
  let learnEveryMs = 0; // 测试里让节奏闸门恒开，专测块体逻辑
  const events = [];
  const emit = async (e) => { events.push(e); };
  const persistRl = async () => {};

  // 与 daemon.mjs:3455-3477 逐字对应
  async function learnTick() {
    try {
      if (Date.now() - lastRlLearnAt >= learnEveryMs) {
        lastRlLearnAt = Date.now();
        const baseOk = Number.isFinite(xpLifeStartLevel) && Number.isFinite(xpLifeStartPct);
        const curOk = Number.isFinite(run.lastLevel) && Number.isFinite(run.xpPct);
        if (baseOk && curOk) {
          const xd = xpCurve.xpDelta(
            { level: xpLifeStartLevel, pct: xpLifeStartPct },
            { level: run.lastLevel, pct: run.xpPct });
          if (xd.ok && Math.abs(Number(xd.levels) || 0) >= 0.0005) {
            const R = rl.lifeReward(
              { levelGain: xd.levels, xpGain: 0, effGain: 0, deaths: 0 },
              { ...rlWeights });
            rlState = rl.updateQ(rlState, activeMode, R, rlLr);
            await emit(rl.rewardEvent("learn", activeMode, R, { xpGain: xd.levels }, rlState, {}));
            await persistRl();
            xpLifeStartLevel = run.lastLevel;
            xpLifeStartPct = run.xpPct;
          }
        }
      }
    } catch (err) {
      await emit({ event: "rl_learn_tick_fail", error: String((err && err.message) || err).slice(0, 200) });
    }
  }

  // 镜像 rlOnLifeEnd 的奖励结算（仅取与 learn 块共享的滚动基线部分）
  async function lifeEnd(level, levelStart, died) {
    const haveStart = Number.isFinite(Number(levelStart));
    const xd = xpCurve.xpDelta(
      { level: xpLifeStartLevel, pct: xpLifeStartPct },
      { level: run.lastLevel, pct: run.xpPct });
    const lg = haveStart ? (Number(level) || 0) - Number(levelStart) : (xd.ok ? xd.levelGain : 0);
    const gamma = rl.deathGamma({ downtimeMs: 60000 });
    const R = rl.lifeReward(
      { levelGain: xd.ok ? xd.levels : lg, xpGain: 0, effGain: 0, deaths: died ? 1 : 0 },
      { ...rlWeights, gamma });
    rlState = rl.updateQ(rlState, activeMode, R, rlLr);
    await persistRl();
    xpLifeStartLevel = run.lastLevel;
    xpLifeStartPct = run.xpPct;
    return R;
  }

  return {
    setBaseline: (l, p) => { xpLifeStartLevel = l; xpLifeStartPct = p; },
    setRun: (l, p) => { run.lastLevel = l; run.xpPct = p; },
    setActiveMode: (m) => { activeMode = m; },
    setGate: (ms, lastAt) => { learnEveryMs = ms; lastRlLearnAt = lastAt; },
    learnTick, lifeEnd, events,
    getQ: () => rlState.Q, getN: () => rlState.n,
    getBaseline: () => ({ l: xpLifeStartLevel, p: xpLifeStartPct }),
  };
}

(async () => {
  console.log("== 周期学习闩锁集成测试 ==");

  // ① 经验条增量≥门槛 → 发 learn + 推进 Q + 推进滚动基线
  {
    const h = makeHarness();
    h.setBaseline(29, 0.0);
    h.setRun(29, 0.5);            // 0.5 级当量增量
    h.setActiveMode("farm");
    await h.learnTick();
    const learns = h.events.filter(e => e && e.kind === "learn");
    ok(learns.length === 1, "单次周期段发出 1 个 rl_reward kind=learn");
    ok(learns[0] && learns[0].reward > 0, "learn 奖励为正（有真实经验增量）");
    ok(Math.abs(h.getQ().farm - 0.3 * learns[0].reward) < 1e-9, "Q.farm 按 TD(0) 推进 0.3*R");
    ok(h.getN().farm === 1, "n.farm 样本 +1");
    ok(h.getBaseline().l === 29 && Math.abs(h.getBaseline().p - 0.5) < 1e-9, "滚动基线推进到 29/0.5");
  }

  // ② 两段周期 + 死亡结算，总计奖 == 1.0（不重复计奖）
  {
    const h = makeHarness();
    h.setBaseline(29, 0.0);
    h.setActiveMode("farm");
    h.setRun(29, 0.5); await h.learnTick();   // +0.5，基线→29/0.5
    h.setRun(30, 0.0); await h.learnTick();   // +0.5，基线→30/0.0；累计 XP 计奖 1.0
    const learnedXp = h.events.filter(e => e && e.kind === "learn")
                              .reduce((s, e) => s + (e.parts?.xpGain || 0), 0);
    ok(Math.abs(learnedXp - 1.0) < 1e-9, "两段周期累计计奖 XP == 1.0 级当量");

    // 死亡时 rlOnLifeEnd 用滚动基线 30/0.0 → 30/0.0，增量 0，不再重复计 XP
    h.setRun(30, 0.0);
    const Rdeath = await h.lifeEnd(30, 29, true);
    ok(Math.abs(Rdeath - (-1)) < 1e-6, "死亡结算只含死亡惩罚(−1)，XP 增量 0（未重复计奖）");
  }

  // ③ 反证：若基线不随周期推进（旧写法），死亡会把 1.0 重复计成 2.0
  {
    const h = makeHarness();
    h.setBaseline(29, 0.0);
    h.setActiveMode("farm");
    h.setRun(29, 0.5); await h.learnTick();   // 真实代码会推进基线
    h.setRun(30, 0.0); await h.learnTick();
    // 手动把基线“回滚”到命起点，模拟“没有周期推进基线”的旧行为
    h.setBaseline(29, 0.0);
    h.setRun(30, 0.0);
    const Rdeath = await h.lifeEnd(30, 29, true);  // 旧写法：29→30 = +1.0 XP 再计一次
    ok(Math.abs(Rdeath - 0) < 1e-6, "对照组：基线不推进时死亡把 XP 重复计成 +1.0（证明必须推进基线）");
  }

  // ④ 噪声门槛：增量 < 0.0005 的 OCR 抖动不触发学习
  {
    const h = makeHarness();
    h.setBaseline(29, 0.11392);
    h.setRun(29, 0.11392 + 0.0001);  // 0.0001 < 0.0005
    await h.learnTick();
    const learns = h.events.filter(e => e && e.kind === "learn");
    ok(learns.length === 0, "OCR 抖动(0.0001 级)被噪声门槛挡住，不触发学习");
    ok(h.getBaseline().p === 0.11392, "基线不因噪声抖动而推进");
  }

  // ⑤ 节奏闸门：未到 learnEveryMs 时即使有增量也不计奖
  {
    const h = makeHarness();
    h.setBaseline(29, 0.0);
    h.setRun(29, 0.5);
    h.setGate(300000, Date.now());  // 刚计过，距下次还有 5 分钟
    await h.learnTick();
    const learns = h.events.filter(e => e && e.kind === "learn");
    ok(learns.length === 0, "未到 learnEveryMs 节奏时不计奖（闸门生效）");
  }

  console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
  if (fail > 0) { console.log("❌ 周期学习闩锁测试未通过"); process.exit(1); }
  else { console.log("✅ 周期学习闩锁集成测试全部通过"); }
})();
