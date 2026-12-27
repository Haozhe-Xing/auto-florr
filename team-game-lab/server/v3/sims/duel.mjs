// duel：对抗 + 建模。石头剪刀布，对手有隐藏模式，且模式在局内按固定节奏切换。
// 观测只给"对手上一招"，不给模式标签——要赢必须自己维护历史、在线推断对手。
// 与 harvest 的差别：那边是独立摇臂的估值，这边是对手序列的预测（存在被反制的风险）。
import { mulberry32 } from "./rng.mjs";

const STEPS = 45;
const SWITCH = 15;                         // 每 15 步换一种对手人格
const WIN = [[0, -1, 1], [1, 0, -1], [-1, 1, 0]]; // WIN[我][他]

export const SPEC = {
  name: "duel",
  title: "隐藏人格的对弈（对手模式在局内切换）",
  obs: 8,
  actions: 3,
  stepCap: STEPS,
  paramCap: 5000,
  note: "观测只有对手上一招。对手的打法会中途变，靠当前一拍反应不过来。",
};

export function open(seed) {
  const rnd = mulberry32(seed);
  const cycle = Math.floor(rnd() * 3);      // M2 的循环起点
  let oppLast = Math.floor(rnd() * 3);
  let mineLast = -1;
  let steps = 0, done = false, wins = 0, losses = 0, draws = 0;
  const obs = new Float64Array(SPEC.obs);

  const counterOf = (m) => (m + 1) % 3;     // 能赢 m 的那一手

  function oppMove() {
    const m = Math.floor(steps / SWITCH) % 3;
    if (steps === 0) return oppLast;
    if (m === 0) {
      // 人格 0：黏住上一招（可被"打他上一招"吃掉）
      return rnd() < 0.78 ? oppLast : Math.floor(rnd() * 3);
    }
    if (m === 1) {
      // 人格 1：反制你上一招（惩罚"打他上一招"这个直觉）
      return rnd() < 0.78 ? counterOf(mineLast) : Math.floor(rnd() * 3);
    }
    // 人格 2：三招固定循环，需要记住两步以前的序列才能预测
    return (cycle + steps) % 3;
  }

  function fill() {
    for (let i = 0; i < 3; i++) obs[i] = oppLast === i ? 1 : 0;
    for (let i = 0; i < 3; i++) obs[3 + i] = mineLast === i ? 1 : 0;
    obs[6] = (wins - losses) / STEPS;
    obs[7] = 1 - steps / STEPS;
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
      if (!Number.isInteger(a) || a < 0 || a >= 3) return { illegal: true, reward: 0 };
      const o = oppMove();
      const w = WIN[a][o];
      if (w > 0) wins++; else if (w < 0) losses++; else draws++;
      oppLast = o;
      mineLast = a;
      steps++;
      fill();
      if (steps >= STEPS) { done = true; return { reward: w, truncated: true }; }
      return { reward: w };
    },
    // 随机出招的期望净胜 ≈ 0，这里直接把"净胜率"换成 0–100。
    score() {
      const net = (wins - losses) / STEPS;
      return Math.round(Math.max(0, Math.min(1, net)) * 1000) / 10;
    },
    endState() { return { wins, losses, draws }; },
  };
}
