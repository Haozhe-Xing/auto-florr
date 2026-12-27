// coord：连续控制 + 执行延迟。光标不立即响应，而是执行 2 步之前发出的指令。
// 也就是说"看到偏差再修正"这条最直觉的路被堵住了：你得预判自己前两步下了什么。
// 观测 8 维（偏差、距离、光标、剩余步数、两个在途指令），动作 9（8 向 + 停），
// 每步位移 0.06，命中半径 0.05，单局 3 个目标、30 步。
import { mulberry32 } from "./rng.mjs";

const DIRS = [[0, 0], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
const SPEED = 0.06;
const HIT = 0.05;
const LAG = 2;

export const SPEC = {
  name: "coord",
  title: "三点归位（连续控制，带 2 步执行延迟）",
  obs: 8,
  actions: 9,
  stepCap: 30,
  targets: 3,
  paramCap: 5000,
  note: "指令延迟 2 步生效。观测里给了两个在途指令，能不能用上是分水岭。",
};

export function open(seed) {
  const rnd = mulberry32(seed);
  let cx = 0.1 + rnd() * 0.8, cy = 0.1 + rnd() * 0.8;
  let tx = 0, ty = 0, hits = 0, steps = 0, done = false;
  let lastDist = 1;
  const pending = [0, 0]; // 在途指令：pending[0] 下一步生效，pending[1] 再下一步
  const obs = new Float64Array(SPEC.obs);

  const place = () => { tx = 0.05 + rnd() * 0.9; ty = 0.05 + rnd() * 0.9; };
  place();

  function fill() {
    const dx = tx - cx, dy = ty - cy;
    lastDist = Math.hypot(dx, dy);
    obs[0] = dx; obs[1] = dy; obs[2] = lastDist;
    obs[3] = cx; obs[4] = cy;
    obs[5] = 1 - steps / SPEC.stepCap;
    obs[6] = pending[0] / (DIRS.length - 1);
    obs[7] = pending[1] / (DIRS.length - 1);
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
      if (!Number.isInteger(a) || a < 0 || a >= DIRS.length) return { illegal: true, reward: 0 };
      steps++;
      // 真正生效的是两步之前那条指令；本条指令进队尾
      const exec = pending[0];
      pending[0] = pending[1];
      pending[1] = a;
      const [mx, my] = DIRS[exec];
      cx = Math.min(1, Math.max(0, cx + mx * SPEED));
      cy = Math.min(1, Math.max(0, cy + my * SPEED));
      const before = lastDist;
      fill();
      let reward = 0;
      if (lastDist <= HIT) {
        hits++;
        reward = 1;
        if (hits >= SPEC.targets) { done = true; return { reward, hit: true, solved: true }; }
        place();
        pending[0] = 0; pending[1] = 0; // 换目标时清空在途指令，避免"上一局的手感"干扰
        fill();
      } else {
        reward = (before - lastDist) * 2;
      }
      if (steps >= SPEC.stepCap) { done = true; return { reward, truncated: true }; }
      return { reward, hit: lastDist <= HIT };
    },
    score() {
      const partial = hits >= SPEC.targets ? 0 : Math.max(0, 1 - lastDist) * 0.5;
      return Math.round((100 * (hits + partial)) / SPEC.targets * 10) / 10;
    },
    endState() { return { hits, steps, lastDist }; },
  };
}
