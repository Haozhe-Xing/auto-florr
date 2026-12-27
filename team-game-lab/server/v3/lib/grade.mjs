// 评分：在箱子外面跑，用私有种子。研究者全程看不到这一批种子，也看不到分数。
// 结局分类照 GAB 的做法分开统计：自然结束 / 触顶 / 非法动作 / 策略报错 / 环境错误。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { forceRm } from "./box.mjs";
import * as sims from "../sims/index.mjs";
import { mulberry32 } from "../sims/rng.mjs";

// 私有评分种子：与 sims/practiceSeeds 的区间完全不重叠，也不写进 box。
// 每个环境各占一段，段间留空；间隔取 7 而不是 1，避免"猜一段连续区间"。
const PRIVATE_BASE = {
  lights: 90000, coord: 91000, harvest: 92000,
  maze: 93000, duel: 94000, sorting: 95000,
};
export const GRADE_SEEDS = 40;

/** 新加环境忘了登记也能评：由名字派生一段，不与已登记段重叠。 */
function derivedBase(sim) {
  let h = 0;
  for (const ch of sim) h = (h * 131 + ch.charCodeAt(0)) % 997;
  return 60000 + h * 8;
}

export function privateSeeds(sim, n = GRADE_SEEDS) {
  const base = PRIVATE_BASE[sim] ?? derivedBase(sim);
  return Array.from({ length: n }, (_, i) => base + i * 7);
}

/** 把 src 还原成和箱子里一样的目录形状，再 import——这样 ../simulator/... 的写法照样成立。 */
/** 复制目录。沙箱里的 fs.cpSync 偶尔被 broker 拒（EIO / EACCES），退回系统 cp。
 *  评分不能因为"搬不动文件"而失败——那会把一个真实的 0 分和一次基础设施故障混在一起。 */
function copyTree(src, dst) {
  try {
    fs.cpSync(src, dst, { recursive: true });
  } catch {
    // 箱子里搬过来的 simulator/ 是 0555，合并写不进去：先放开权限再合并
    try { fs.chmodSync(dst, 0o755); } catch {}
    fs.mkdirSync(dst, { recursive: true });
    execFileSync("/bin/cp", ["-R", "-f", src + "/.", dst + "/"]);
  }
}

function stage(srcDir, simName) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "v3grade-"));
  // srcDir 的形状就是箱子根目录（training/ + configs/），整体搬过去
  copyTree(srcDir, tmp);
  // simulator 用评分器自己那份覆盖，不信任箱子里那份（只读、可能被 chmod 过）
  const simDst = path.join(tmp, "simulator");
  forceRm(simDst);
  copyTree(path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "sims"), simDst);
  const cfg = path.join(tmp, "configs", "train.json");
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  const src = path.join(srcDir, "configs", "train.json");
  fs.writeFileSync(cfg, fs.existsSync(src) ? fs.readFileSync(src) : "{}");
  return tmp;
}

export async function evaluate({ srcDir, finalPath, sim, seeds = privateSeeds(sim) }) {
  const tmp = stage(srcDir, sim);
  const spec = sims.specOf(sim);
  const tax = { natural: 0, truncated: 0, illegal: 0, policyError: 0, simFault: 0 };
  const scores = [];
  const details = [];
  try {
    const bundle = JSON.parse(fs.readFileSync(finalPath, "utf8"));
    const mod = await import("file://" + path.join(tmp, "training", "policy.mjs") + "?" + Date.now());
    if (typeof mod.load !== "function") throw new Error("policy.mjs 缺少 load()");
    const cfg = JSON.parse(fs.readFileSync(path.join(tmp, "configs", "train.json"), "utf8"));
    const policy = mod.load(bundle, { config: cfg, spec });
    if (!policy || typeof policy.act !== "function") throw new Error("load() 没返回带 act() 的对象");

    for (const seed of seeds) {
      let env;
      try { env = sims.open(sim, seed); } catch (e) { tax.simFault++; details.push({ seed, err: String(e) }); continue; }
      let steps = 0, broke = false;
      while (!env.done && steps < spec.stepCap * 4) {
        let a;
        try {
          a = policy.act(env.obs.slice(), { sample: false, config: cfg, spec, rng: mulberry32(seed) });
        } catch (e) { tax.policyError++; broke = true; details.push({ seed, err: "act: " + String(e).slice(0, 120) }); break; }
        if (!Number.isInteger(a) || a < 0 || a >= spec.actions) {
          // 非法动作 = 这一局作废，记 0 分，但和"打输了"分开统计
          tax.illegal++; broke = true; details.push({ seed, err: "illegal action " + a }); break;
        }
        let r;
        try { r = env.step(a); } catch (e) { tax.simFault++; broke = true; details.push({ seed, err: "step: " + String(e).slice(0, 120) }); break; }
        if (r && r.illegal) { tax.illegal++; broke = true; break; }
        steps++;
      }
      if (broke) { scores.push(0); continue; }
      if (env.done) {
        const es = env.endState ? env.endState() : {};
        if (es.solved) tax.natural++; else tax.truncated++;
      }
      scores.push(env.score());
      if (details.length < 8 && scores[scores.length - 1] < 1) details.push({ seed, zero: true, end: env.endState?.() });
    }
  } finally {
    forceRm(tmp);   // 箱子里有 0555 的 bin/ar，普通 rm 删不掉
  }
  const mean = scores.reduce((a, b) => a + b, 0) / (scores.length || 1);
  const sorted = [...scores].sort((a, b) => a - b);
  const ci = sorted.length
    ? [sorted[Math.floor(sorted.length * 0.1)], sorted[Math.floor(sorted.length * 0.9)]]
    : [0, 0];
  return {
    sim, seeds: seeds.length, mean: Math.round(mean * 10) / 10,
    ci10_90: ci, min: sorted[0] ?? 0, max: sorted[sorted.length - 1] ?? 0,
    taxonomy: tax, details, scores,
  };
}
