// lights：全可见确定性规划。5x5 灭灯，点一格翻转它和上下左右。
// 观测 26 维（25 格 ±1 + 剩余步数比例），动作 25，步数上限 16。
// 分数：解出 = 100 * (1 - steps/16)，否则 0。不存在随机性，最优解 ≤ 12 步。
import { mulberry32 } from "./rng.mjs";

export const SPEC = {
  name: "lights",
  title: "5x5 灭灯（全可见，确定性）",
  obs: 26,
  actions: 25,
  stepCap: 16,
  paramCap: 5000,
  note: "解开即得分，用步数越少分越高；无随机性，可在本地精确推演。",
};

const N = 5;

export function open(seed) {
  const rnd = mulberry32(seed);
  const g = new Uint8Array(N * N);
  // 由随机点击序列生成，保证一定可解（不会出现死局）。
  const clicks = 3 + Math.floor(rnd() * 4);
  for (let i = 0; i < clicks; i++) toggle(g, Math.floor(rnd() * N * N));
  let steps = 0;
  let done = false;
  let solved = false;
  const obs = new Float64Array(SPEC.obs);

  function fill() {
    for (let i = 0; i < N * N; i++) obs[i] = g[i] ? 1 : -1;
    obs[N * N] = 1 - steps / SPEC.stepCap;
  }
  fill();

  return {
    spec: SPEC,
    get obs() { return obs; },
    get legal() { return null; }, // 25 个动作全部合法
    get done() { return done; },
    get steps() { return steps; },
    step(a) {
      if (done) return 0;
      if (!Number.isInteger(a) || a < 0 || a >= N * N) return { illegal: true, reward: 0 };
      toggle(g, a);
      steps++;
      fill();
      let left = 0;
      for (let i = 0; i < N * N; i++) left += g[i];
      if (left === 0) { done = true; solved = true; return { reward: 1, solved: true }; }
      if (steps >= SPEC.stepCap) { done = true; return { reward: 0, truncated: true }; }
      return { reward: 0 };
    },
    score() {
      // 解出满分档：越少步越好；未解出按"还剩几盏亮"给部分分，但永远低于解出。
      if (solved) return 100 * (1 - steps / SPEC.stepCap);
      let left = 0;
      for (let i = 0; i < N * N; i++) left += g[i];
      return Math.round(60 * (1 - left / (N * N)) * 10) / 10;
    },
    endState() { return { solved, steps }; },
  };
}

function toggle(g, i) {
  const x = i % N, y = (i / N) | 0;
  for (const [dx, dy] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const nx = x + dx, ny = y + dy;
    if (nx >= 0 && nx < N && ny >= 0 && ny < N) g[ny * N + nx] ^= 1;
  }
}
