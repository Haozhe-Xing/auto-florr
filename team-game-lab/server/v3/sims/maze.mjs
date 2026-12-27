// maze：部分可观测 + 记忆。7×7 完美迷宫，观测只覆盖当前格四面墙。
// 想走好，策略必须自己记住走过的路（在线建图），而不是对当前观测做线性映射。
// 与 lights 的差别：lights 是全盘可见的搜索题，这里是"看不见 = 必须记"。
import { mulberry32 } from "./rng.mjs";

const W = 7, H = 7;
const CAP = 64;
// 北 东 南 西
const DIRS = [
  [0, -1, 1, 4],
  [1, 0, 2, 8],
  [0, 1, 4, 1],
  [-1, 0, 8, 2],
];

export const SPEC = {
  name: "maze",
  title: "局部可见迷宫（只给当前格的四堵墙）",
  obs: 9,
  actions: 4,
  stepCap: CAP,
  paramCap: 5000,
  note: "地图不在观测里：只给当前格能走哪几个方向。跨步记住地形是策略自己的事。",
};

function generate(rnd) {
  const wall = new Int8Array(W * H).fill(15);
  const seen = new Uint8Array(W * H);
  const stack = [0];
  seen[0] = 1;
  while (stack.length) {
    const c = stack[stack.length - 1];
    const cx = c % W, cy = (c - cx) / W;
    const opts = [];
    for (const [dx, dy, mb, tb] of DIRS) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
      if (seen[ny * W + nx]) continue;
      opts.push([nx, ny, mb, tb]);
    }
    if (!opts.length) { stack.pop(); continue; }
    const [nx, ny, mb, tb] = opts[Math.floor(rnd() * opts.length)];
    wall[c] &= ~mb;
    wall[ny * W + nx] &= ~tb;
    seen[ny * W + nx] = 1;
    stack.push(ny * W + nx);
  }
  return wall;
}

/** 最短路（唯一路径，完美迷宫），用来给效率分定参照。 */
function shortest(wall, from, to) {
  const dist = new Int16Array(W * H).fill(-1);
  dist[from] = 0;
  const q = [from];
  for (let i = 0; i < q.length; i++) {
    const c = q[i];
    if (c === to) break;
    const cx = c % W, cy = (c - cx) / W;
    DIRS.forEach(([dx, dy, mb], k) => {
      if (!(wall[c] & mb)) {
        const n = (cy + dy) * W + (cx + dx);
        if (dist[n] < 0) { dist[n] = dist[c] + 1; q.push(n); }
      }
    });
  }
  return dist[to];
}

export function open(seed) {
  const rnd = mulberry32(seed);
  const wall = generate(rnd);
  const goal = W * H - 1;
  const dist = shortest(wall, 0, goal);
  const opt = dist;
  let x = 0, y = 0, steps = 0, done = false, solved = false;
  const obs = new Float64Array(SPEC.obs);

  // 当前位置到终点的真实最短路长度（评分用；玩家看不到，只能自己推）
  const distFrom = (px, py) => shortest(wall, py * W + px, goal);

  const manh = () => Math.abs(W - 1 - x) + Math.abs(H - 1 - y);

  function fill() {
    obs[0] = x / (W - 1);
    obs[1] = y / (H - 1);
    for (let k = 0; k < 4; k++) obs[2 + k] = wall[y * W + x] & (1 << k) ? 0 : 1; // 1 = 可走
    obs[6] = Math.sign(W - 1 - x);
    obs[7] = Math.sign(H - 1 - y);
    obs[8] = 1 - steps / CAP;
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
      if (!Number.isInteger(a) || a < 0 || a >= 4) return { illegal: true, reward: 0 };
      const [dx, dy, mb] = DIRS[a];
      const blocked = (wall[y * W + x] & mb) !== 0;
      let reward = -0.02;
      if (blocked) {
        reward = -0.08;                       // 撞墙：浪费一步，但不判非法
      } else {
        const before = manh();
        x += dx; y += dy;
        reward += (manh() < before ? 0.08 : -0.02);
        if (y * W + x === goal) { solved = true; done = true; reward += 1; }
      }
      steps++;
      fill();
      if (!done && steps >= CAP) done = true;
      return done ? { reward, truncated: !solved } : { reward };
    },
    // 解出：70 分打底，再按"走了多少步 / 最短路"给效率分（一步不多走 = 100）。
    // 没解出：按"离终点还剩多少"给最多 30 的部分分，让研究过程看得见梯度。
    score() {
      if (solved) return Math.round(Math.min(100, 70 + (30 * opt) / Math.max(opt, steps)) * 10) / 10;
      const d = distFrom(x, y);
      return Math.round(Math.max(0, 30 * (1 - d / Math.max(1, opt))) * 10) / 10;
    },
    endState() { return { solved, steps, opt, at: [x, y] }; },
  };
}
