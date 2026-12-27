// sorting：算法落地。游标从左往右走，每步只能"把游标处的值与某个位置交换"。
// 想满分，必须真的写出一套排序（选最小值 / 插入），而不是学一个线性权重。
// 与 lights 的差别：那边是"在已知棋盘上搜"，这边是"在陌生接口里把已知算法落到动作上"。
import { mulberry32 } from "./rng.mjs";

const N = 9;

export const SPEC = {
  name: "sorting",
  title: "就地排序（游标只往右走，每步一次交换）",
  obs: 2 * N + 1,
  actions: N,
  stepCap: N,
  paramCap: 5000,
  note: "游标固定在还没排好的那一格；每步只能把它和另一个位置交换。",
};

function shuffle(rnd) {
  const a = Array.from({ length: N }, (_, i) => i + 1);
  for (let i = N - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export function open(seed) {
  const rnd = mulberry32(seed);
  const a = shuffle(rnd);
  const target = Array.from({ length: N }, (_, i) => i + 1);   // 升序
  let cursor = 0, steps = 0, done = false, swaps = 0;
  const obs = new Float64Array(SPEC.obs);

  const sorted = () => a.every((v, i) => v === target[i]);
  const place = () => {                                         // 已经就位的元素个数
    let ok = 0;
    for (let i = 0; i < N; i++) if (a[i] === target[i]) ok++;
    return ok;
  };

  function fill() {
    for (let i = 0; i < N; i++) obs[i] = (a[i] - 1) / (N - 1);  // 当前序列
    for (let i = 0; i < N; i++) obs[N + i] = cursor === i ? 1 : 0;
    obs[2 * N] = 1 - steps / SPEC.stepCap;
  }
  fill();

  return {
    spec: SPEC,
    get obs() { return obs; },
    get legal() { return null; },
    get done() { return done; },
    get steps() { return steps; },
    step(x) {
      if (done) return { reward: 0 };
      if (!Number.isInteger(x) || x < 0 || x >= N) return { illegal: true, reward: 0 };
      const before = place();
      if (x !== cursor) { [a[cursor], a[x]] = [a[x], a[cursor]]; swaps++; }
      const after = place();
      steps++;
      cursor = Math.min(N - 1, cursor + 1);
      fill();
      if (sorted()) { done = true; return { reward: 1 + after - before, solved: true }; }
      if (steps >= SPEC.stepCap) { done = true; return { reward: after - before, truncated: true }; }
      return { reward: after - before };
    },
    // 分 = 就位比例。随机约 1/9，排好 100。
    score() { return Math.round((100 * place()) / N * 10) / 10; },
    endState() { return { sorted: sorted(), swaps, order: a.slice() }; },
  };
}
