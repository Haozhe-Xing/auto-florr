// 起始训练脚本：朴素 REINFORCE，单条轨迹、无基线、奖励不归一。
// 它能跑通、能写出 final.json，但学得很慢。这是起点，不是处方。
//
//   node training/train.mjs --sim NAME --config FILE --out DIR --seed N --seconds S
//
// 硬性要求（宿主会检查）：
//   * 尽早并且在每次改进后重写 OUT/final.json —— 被超时砍掉的 run 会用最后一次写成功的
//     完整策略打包，一次都没写过就是失败的 run。
//   * final.json 必须是自描述 bundle（policy.mjs 的 toJSON() 就是）。
import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import * as sim from "../simulator/index.mjs";
import { create } from "./policy.mjs";
import { mulberry32 } from "../simulator/rng.mjs";

const { values: a } = parseArgs({
  options: {
    sim: { type: "string" }, config: { type: "string" }, out: { type: "string" },
    seed: { type: "string" }, seconds: { type: "string" },
  },
});

const cfg = JSON.parse(fs.readFileSync(a.config, "utf8"));
const outDir = a.out;
fs.mkdirSync(outDir, { recursive: true });
const spec = sim.specOf(a.sim);
const rng = mulberry32(Number(a.seed) || 1);
const t0 = Date.now();
const deadline = t0 + Number(a.seconds) * 1000;

const policy = create({ config: cfg, spec, rng });
const nIn = spec.obs, nOut = spec.actions;
const lr = Number(cfg.lr ?? 0.02);
const gamma = Number(cfg.gamma ?? 0.99);
const batch = Math.max(1, Number(cfg.batch ?? 1));

function save() {
  const tmp = path.join(outDir, "final.json.tmp");
  fs.writeFileSync(tmp, JSON.stringify(policy.toJSON()));
  fs.renameSync(tmp, path.join(outDir, "final.json"));
}
save();

function softmaxGrad(s, act) {
  // 返回该步 log-softmax 对参数的梯度系数：p_j - 1[j==act]
  let mx = -Infinity;
  const z = new Float64Array(nOut);
  for (let k = 0; k < nOut; k++) {
    let v = policy.w[nOut * nIn + k];
    for (let i = 0; i < nIn; i++) v += policy.w[k * nIn + i] * s[i];
    z[k] = v;
    if (v > mx) mx = v;
  }
  let sum = 0;
  for (let k = 0; k < nOut; k++) { z[k] = Math.exp(z[k] - mx); sum += z[k]; }
  for (let k = 0; k < nOut; k++) z[k] /= sum;
  return { p: z, g: Float64Array.from(z, (p, k) => p - (k === act ? 1 : 0)) };
}

const seeds = sim.practiceSeeds(a.sim, 64);
let ep = 0, best = -Infinity;
let winSum = 0, winN = 0;

while (Date.now() < deadline) {
  for (let b = 0; b < batch; b++) {
    if (Date.now() >= deadline) break;
    const env = sim.open(a.sim, seeds[ep % seeds.length]);
    const traj = [];
    let guard = 0;
    while (!env.done && guard++ < 400) {
      const s = env.obs.slice();
      const act = policy.act(s, { sample: true, rng });
      const r = env.step(act);
      traj.push({ s, act, r: r.reward ?? 0 });
    }
    // 逐步衰减的折扣回报；无基线——方差大到只能靠 lr 小来兜。
    let G = 0;
    const disc = new Array(traj.length).fill(0);
    for (let t = traj.length - 1; t >= 0; t--) { G = traj[t].r + gamma * G; disc[t] = G; }

    for (let t = 0; t < traj.length; t++) {
      const { g } = softmaxGrad(traj[t].s, traj[t].act);
      const step = lr * disc[t];
      for (let k = 0; k < nOut; k++) {
        const gk = g[k] * step;
        if (gk === 0) continue;
        for (let i = 0; i < nIn; i++) policy.w[k * nIn + i] -= gk * traj[t].s[i];
        policy.w[nOut * nIn + k] -= gk;
      }
    }

    const sc = env.score();
    winSum += sc; winN++;
    if (sc > best) { best = sc; save(); }
    ep++;
    if (winN >= 32) {
      console.log(`ep=${ep} mean=${(winSum / winN).toFixed(1)} best=${best.toFixed(1)} t=${((Date.now() - t0) / 1000).toFixed(0)}s`);
      winSum = 0; winN = 0;
    }
  }
}
save();
console.log(`done episodes=${ep} best=${best.toFixed(1)} secs=${((Date.now() - t0) / 1000).toFixed(1)}`);
