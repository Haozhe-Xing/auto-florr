// harvest：不确定性 + 记忆。四堆资源的真实均值周期性漂移；抽 40 次。
// 观测只有"上一次的收益"和"上一次抽的是哪堆"——没有各堆的历史收益，也没有计数。
// 想做好，就必须在策略里自己维护一份估值表（这正是起始线性策略做不到的事）。
import { mulberry32 } from "./rng.mjs";

const ARMS = 4;
const PULLS = 40;
const REGRET_MAX = 0.30 * PULLS;

export const SPEC = {
  name: "harvest",
  title: "四堆择优（带漂移，观测只有上一拍）",
  obs: 6,
  actions: ARMS,
  stepCap: PULLS,
  paramCap: 5000,
  note: "观测是无记忆的：只有上一拍的收益与所抽之臂。要跨拍积累，得自己带状态。",
};

export function open(seed) {
  const rnd = mulberry32(seed);
  const mean = [];
  for (let i = 0; i < ARMS; i++) mean.push(0.2 + rnd() * 0.75);
  let lastArm = -1, lastReward = 0;
  let steps = 0, done = false, got = 0, opt = 0;
  const obs = new Float64Array(SPEC.obs);

  function fill() {
    obs[0] = lastArm >= 0 ? lastReward : -1;
    for (let i = 0; i < ARMS; i++) obs[1 + i] = lastArm === i ? 1 : 0;
    obs[1 + ARMS] = 1 - steps / PULLS;
  }
  fill();

  return {
    spec: SPEC,
    get obs() { return obs; },
    get legal() { return null; },
    get done() { return done; },
    get steps() { return steps; },
    step(a) {
      if (done) return { reward: 0 };
      if (!Number.isInteger(a) || a < 0 || a >= ARMS) return { illegal: true, reward: 0 };
      opt += Math.max(...mean);
      if (steps > 0 && steps % 10 === 0) for (let i = 0; i < ARMS; i++) mean[i] = 0.2 + rnd() * 0.8;
      const noise = (rnd() - 0.5) * 0.3;
      const r = Math.max(0, Math.min(1, mean[a] + noise));
      lastArm = a; lastReward = r;
      got += r;
      steps++;
      fill();
      if (steps >= PULLS) { done = true; return { reward: r, truncated: true }; }
      return { reward: r };
    },
    score() {
      const regret = Math.max(0, opt - got);
      return Math.round(100 * Math.max(0, 1 - regret / REGRET_MAX) * 10) / 10;
    },
    endState() { return { got: Math.round(got * 100) / 100, opt: Math.round(opt * 100) / 100 }; },
  };
}
