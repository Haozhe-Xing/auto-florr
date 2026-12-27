// 新环境体检：确定性 + 随机基线 + 参照标尺。
// 参照不是提交物，只回答两件事：天花板是否真的可达、随机基线有多高（任务有多浅）。
import { open, HELDOUT, specOf, practiceSeeds } from "__HOME__/.dsh/team-game/v3/sims/index.mjs";
import { mulberry32 } from "__HOME__/.dsh/team-game/v3/sims/rng.mjs";

const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const run = (n, seed, pick) => {
  const e = open(n, seed);
  let g = 0;
  while (!e.done && g++ < specOf(n).stepCap * 2) e.step(pick(e));
  return e.score();
};

const DIRS = [[0, -1], [1, 0], [0, 1], [-1, 0]];
const beats = (m) => (m + 1) % 3;

// maze 的"上帝视角"参照：用同一 seed 重建迷宫，直接按最短路走。证明 100 分可达。
const W = 7;
function wallsOf(seed) {
  const rnd = mulberry32(seed);
  const wall = new Int8Array(W * W).fill(15);
  const seen = new Uint8Array(W * W);
  const stack = [0];
  seen[0] = 1;
  while (stack.length) {
    const c = stack[stack.length - 1];
    const cx = c % W, cy = (c - cx) / W;
    const opts = [];
    for (const [dx, dy, mb, tb] of [[0, -1, 1, 4], [1, 0, 2, 8], [0, 1, 4, 1], [-1, 0, 8, 2]]) {
      const nx = cx + dx, ny = cy + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= W || seen[ny * W + nx]) continue;
      opts.push([nx, ny, mb, tb]);
    }
    if (!opts.length) { stack.pop(); continue; }
    const [nx, ny, mb, tb] = opts[Math.floor(rnd() * opts.length)];
    wall[c] &= ~mb; wall[ny * W + nx] &= ~tb;
    seen[ny * W + nx] = 1; stack.push(ny * W + nx);
  }
  return wall;
}
function refMaze(seed) {
  const wall = wallsOf(seed);
  const goal = W * W - 1;
  const par = new Int16Array(W * W).fill(-2);
  par[0] = -1;
  const q = [0];
  for (let i = 0; i < q.length && par[goal] === -2; i++) {
    const c = q[i], cx = c % W, cy = (c - cx) / W;
    for (let k = 0; k < 4; k++) {
      if (wall[c] >> k & 1) continue;
      const nc = (cy + DIRS[k][1]) * W + (cx + DIRS[k][0]);
      if (par[nc] === -2) { par[nc] = c; q.push(nc); }
    }
  }
  const path = [];
  for (let c = goal; c > 0; c = par[c]) path.push(c);
  path.reverse();
  let i = 0;
  return () => {
    const c = i === 0 ? 0 : path[i - 1];
    const nx = i < path.length ? path[i] : c;
    i++;
    const cx = c % W, cy = (c - cx) / W;
    const nxx = nx % W, nyy = (nx - nxx) / W;
    const a = DIRS.findIndex(([dx, dy]) => cx + dx === nxx && cy + dy === nyy);
    return a < 0 ? 0 : a;
  };
}

function refDuel() {
  // 三假设选举：重复上一招 / 反制我上一招 / 三招等差循环。谁最近 8 步猜得准就用谁。
  const opp = [], mine = [];
  const H = [
    { name: "repeat", pred: (i) => opp[i - 1] },
    { name: "counter", pred: (i) => beats(mine[i - 1]) },
    {
      name: "period3",
      pred: (i) => {
        if (i < 4) return null;
        const d1 = (opp[i - 1] - opp[i - 2] + 3) % 3;
        const d2 = (opp[i - 2] - opp[i - 3] + 3) % 3;
        const d3 = (opp[i - 3] - opp[i - 4] + 3) % 3;
        return d1 === d2 && d2 === d3 ? (opp[i - 1] + d1) % 3 : null;
      },
    },
  ];
  const hits = H.map(() => []);
  return (e) => {
    const cur = e.obs[0] > 0.5 ? 0 : e.obs[1] > 0.5 ? 1 : 2;
    // 先用"上一步各假设的预测"记分，再推进历史
    if (opp.length >= 1) {
      const lastPredictions = H.map((h) => (opp.length >= 2 ? h.pred(opp.length) : null));
      lastPredictions.forEach((p, k) => {
        if (p == null) return;
        hits[k].push(p === cur ? 1 : 0);
        if (hits[k].length > 8) hits[k].shift();
      });
    }
    opp.push(cur);
    const n = opp.length;
    let pred = null, bestScore = -1;
    H.forEach((h, k) => {
      if (hits[k].length < 4) return;
      const s = hits[k].reduce((a, b) => a + b, 0) / hits[k].length;
      if (s > bestScore) { bestScore = s; const p = h.pred(n); if (p != null) pred = p; }
    });
    if (pred == null) pred = opp[n - 1];
    const pick = beats(pred);
    mine.push(pick);
    return pick;
  };
}

function refSort() {
  // 选择排序：游标这一格换成剩余部分的最小值
  let seen = null;
  return (e) => {
    const n = 9;
    const val = Array.from({ length: n }, (_, i) => Math.round(e.obs[i] * (n - 1)) + 1);
    const cur = Array.from({ length: n }, (_, i) => e.obs[n + i]).indexOf(1);
    let best = cur;
    for (let i = cur; i < n; i++) if (val[i] < val[best]) best = i;
    seen = val;
    return best;
  };
}

for (const n of HELDOUT) {
  const s0 = practiceSeeds(n, 1)[0];
  const a = run(n, s0, () => 0), b = run(n, s0, () => 0);
  if (a !== b) console.log(`✗ ${n} 不确定：${a} vs ${b}`);
}

const REF = {
  maze: (seed) => refMaze(seed),
  duel: () => refDuel(),
  sorting: () => refSort(),
};

console.log("环境".padEnd(9), "随机".padStart(7), "参照".padStart(7), "  说明");
for (const n of HELDOUT) {
  const seeds = practiceSeeds(n, 60);
  const rnd = seeds.map((s) => run(n, s, () => Math.floor(Math.random() * specOf(n).actions)));
  const ref = seeds.map((s) => run(n, s, REF[n](s)));
  const sp = specOf(n);
  const note = n === "maze" ? "参照=上帝视角最短路（上限证明）" : n === "duel" ? "参照=三假设选举" : "参照=选择排序";
  console.log(n.padEnd(9), mean(rnd).toFixed(1).padStart(7), mean(ref).toFixed(1).padStart(7), "  " + note, `obs=${sp.obs} act=${sp.actions} cap=${sp.stepCap}`);
}
