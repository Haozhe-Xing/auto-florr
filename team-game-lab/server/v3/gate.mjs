#!/usr/bin/env node
// 回归门。全绿才算改完——和 florr 那边 regress-gate 的规矩一样。
//   node gate.mjs
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { open as openSim, NAMES, practiceSeeds, specOf } from "./sims/index.mjs";
import { privateSeeds } from "./lib/grade.mjs";
import { buildBox, forceRm, EDITABLE } from "./lib/box.mjs";
import { initLedger } from "./lib/ledger.mjs";
import { evaluate } from "./lib/grade.mjs";
import { mulberry32 } from "./sims/rng.mjs";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const TMP = "/tmp/v3gate";
let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
};

function play(sim, seed, pick) {
  const e = openSim(sim, seed);
  let g = 0;
  while (!e.done && g++ < 500) e.step(pick(e));
  return e.score();
}

console.log("# 环境");
for (const n of NAMES) {
  const a = play(n, practiceSeeds(n, 1)[0], () => 1);
  const b = play(n, practiceSeeds(n, 1)[0], () => 1);
  ok(`${n} 同 seed 同结果`, a === b, `${a} vs ${b}`);
  const spec = specOf(n);
  ok(`${n} 观测维度与 spec 一致`, (() => { const e = openSim(n, 1); return e.obs.length === spec.obs; })());
  ok(`${n} 步数不超过上限`, (() => { const e = openSim(n, 1); let g = 0; while (!e.done && g++ < 999) e.step(0); return e.steps <= spec.stepCap; })());
  ok(`${n} 非法动作被拒`, (() => { const e = openSim(n, 1); return e.step(spec.actions + 5).illegal === true; })());
  const ps = new Set(practiceSeeds(n, 64)), qs = new Set(privateSeeds(n));
  ok(`${n} 练习种子与私有种子不重叠`, [...ps].every((s) => !qs.has(s)));
}
{
  // 随机基线防回归：数值变了说明环境语义被改了
  // 随机基线带：每个环境一格。新环境（maze/duel/sort）是零样本测试用的，
  // 带子上下限按实测各留一段余量；数值一偏，说明环境语义被别人改过。
  const band = {
    lights: [20, 40], coord: [5, 20], harvest: [15, 32],
    maze: [0, 14], duel: [0, 14], sorting: [7, 17],
  };
  for (const n of NAMES) {
    const m = practiceSeeds(n, 40).map((s) => play(n, s, (e) => Math.floor(Math.random() * e.spec.actions)));
    const mu = m.reduce((x, y) => x + y, 0) / m.length;
    ok(`${n} 随机基线在 ${band[n][0]}–${band[n][1]}`, mu >= band[n][0] && mu <= band[n][1], `实测 ${mu.toFixed(1)}`);
  }
}

console.log("# 箱子边界");
{
  forceRm(TMP);
  const box = path.join(TMP, "box");
  buildBox(box, { sim: "coord" });
  const roDir = path.join(box, "simulator");
  ok("仿真器目录是 0555", (fs.statSync(roDir).mode & 0o777) === 0o555);
  ok("游戏规则文件是 0444", (fs.statSync(path.join(box, "simulator", "coord.mjs")).mode & 0o777) === 0o444);
  let threw = false;
  try { fs.writeFileSync(path.join(roDir, "coord.mjs"), "// hack"); } catch { threw = true; }
  ok("改不动仿真器", threw);
  ok("可编辑清单只有 5 个文件", EDITABLE.length === 5);
  ok("ar 装成了不带扩展名的可执行文件", fs.existsSync(path.join(box, "bin", "ar")));
}

console.log("# 校验器");
{
  const box = path.join(TMP, "box");
  let good = false;
  try { good = execFileSync("node", [path.join(HERE, "bin", "ar.mjs"), "--help"], { encoding: "utf8" }).length > 0; } catch {}
  ok("ar 客户端可执行", good);

  fs.writeFileSync(path.join(box, "training", "policy.mjs"), "export function create( {");
  const r1 = await import("./lib/box.mjs").then((m) => m.checkEditable(box, "coord"));
  ok("语法错误被抓到", !r1.ok && r1.problems.join(" ").includes("语法错误"));

  // 恢复原样，再交一份"参数量合法但超上限"的策略
  const src = fs.readFileSync(path.join(HERE, "templates", "training", "policy.mjs"), "utf8");
  fs.writeFileSync(path.join(box, "training", "policy.mjs"), src.replace(
    "export function create({ config, spec, rng }) {",
    `export function create({ config, spec, rng }) {
  const p = __orig({ config, spec, rng });
  p.nParams = 9999; // 假装有 9999 个参数，越过 5000 上限
  return p;
}
function __orig({ config, spec, rng }) {`));
  const r2 = await import("./lib/box.mjs").then((m) => m.checkEditable(box, "coord"));
  ok("超参数量被抓到", !r2.ok && r2.problems.join(" ").includes("超过上限"), r2.problems?.join(" "));
  fs.writeFileSync(path.join(box, "training", "policy.mjs"), src);
  const r3 = await import("./lib/box.mjs").then((m) => m.checkEditable(box, "coord"));
  ok("原样文件校验通过", r3.ok, r3.problems?.join(" "));

  // 纯算法策略（0 参数）必须被受理。这一条是零样本测试暴露出来的：
  // 模型写了一个正确的在线建图 BFS，nParams=0，被"参数量读不出来"挡在门外，
  // 15 个回合全耗在 ar check 上，一次 eval 都没做。
  fs.writeFileSync(path.join(box, "training", "policy.mjs"), `
export const ARCH = { type: "no-params" };
const mk = () => ({
  nParams: 0,
  act(obs) {
    // 三角波：只用 obs，不带任何权重
    return Math.abs(Math.floor(obs.length ? obs[0] * 1000 : 0)) % 9;
  },
  toJSON() { return { format: "v3policy/1", arch: ARCH, shapes: [0], w: [] }; },
});
export function create() { return mk(); }
export function load() { return mk(); }
`);
  const r4 = await import("./lib/box.mjs").then((m) => m.checkEditable(box, "coord"));
  ok("0 参数策略被受理", r4.ok && r4.nParams === 0, JSON.stringify(r4.problems ?? []));
  fs.writeFileSync(path.join(box, "training", "policy.mjs"), src);
}

console.log("# 账本");
{
  const f = path.join(TMP, "ledger.json");
  const L = initLedger(f, { totalSeconds: 100, minRunSeconds: 10, wallSeconds: 600, sim: "coord", variant: "network" });
  ok("一开始不能提前收尾", L.earlyFinalizeBlock() !== null);
  L.charge(95, "test");
  ok("花到 95% 后允许收尾", L.earlyFinalizeBlock() === null);
  ok("剩余额度不为负", L.remaining === 5);
}

console.log("# 评分器");
{
  // 一个必然越界的策略：应记为 illegal、得分 0，且不是 policy-error
  const dir = path.join(TMP, "badpolicy");
  forceRm(dir);
  buildBox(path.join(dir, "box"), { sim: "coord" });
  fs.writeFileSync(path.join(dir, "box", "training", "policy.mjs"), `
export function create(){ return { nParams: 1, act(){ return 999; }, toJSON(){ return {format:"v3policy/1",arch:{},shapes:[9,8],w:[0]}; } }; }
export function load(b){ return { act(){ return 999; } }; }
`);
  const { srcDir } = { srcDir: dir };
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.cpSync(path.join(dir, "box", "training"), path.join(dir, "src", "training"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src", "configs"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "configs", "train.json"), "{}");
  fs.writeFileSync(path.join(dir, "final.json"), JSON.stringify({ format: "v3policy/1", arch: {}, shapes: [9, 8], w: [0] }));
  const ev = await evaluate({ srcDir: path.join(dir, "src"), finalPath: path.join(dir, "final.json"), sim: "coord" });
  ok("非法动作记为 illegal", ev.taxonomy.illegal === ev.seeds);
  ok("非法动作得 0 分", ev.mean === 0);
  ok("非法动作不算 policyError", ev.taxonomy.policyError === 0);
}

console.log("# 端到端会话");
{
  const out = path.join(TMP, "sess");
  forceRm(out);
  const r = execFileSync("node", [path.join(HERE, "session.mjs"),
    "--sim", "coord", "--variant", "recipe", "--budget", "12", "--researcher", "scripted",
    "--final-seconds", "10", "--out", out], { encoding: "utf8" });
  const res = JSON.parse(fs.readFileSync(path.join(out, "result.json"), "utf8"));
  ok("会话产出 result.json", !!res.session);
  ok("分数在 0–100 内", res.score >= 0 && res.score <= 100, String(res.score));
  ok("花掉的额度不超过预算", res.spent <= 12, String(res.spent));
  ok("recipe 用从头重训来评分", String(res.gradedFrom).startsWith("recipe"), res.gradedFrom);
  ok("结局分类五类齐全", ["natural", "truncated", "illegal", "policyError", "simFault"].every((k) => k in res.taxonomy));
  ok("auto-submit 生效", res.submission?.auto === true);
  void r;
}

console.log("# 空转训练检测");
{
  // 换掉策略但不动训练器：typed array 越界写入静默失效，参数一个都不会变。
  // 合约必须把这种 run 标出来，否则"训了 116 万局"和"什么都没干"在账本上长得一样。
  const out = path.join(TMP, "noop");
  forceRm(out);
  const box2 = path.join(out, "box");
  buildBox(box2, { sim: "harvest" });
  fs.writeFileSync(path.join(box2, "training", "policy.mjs"), `
export const ARCH = { type: "stub-4param" };
function build({ params }) {
  return { nParams: params.length, w: params,
    act() { return 0; },
    toJSON() { return { format: "v3policy/1", arch: ARCH, shapes: [4, 1], w: Array.from(params) }; } };
}
export function create() { return build({ params: new Float64Array([0.1, 0.2, 0.3, 0.4]) }); }
export function load(b) { return build({ params: Float64Array.from(b.w) }); }
`);
  execFileSync("node", [path.join(HERE, "session.mjs"), "--sim", "harvest", "--variant", "network",
    "--budget", "14", "--researcher", "scripted", "--out", out], { encoding: "utf8" });
  const led = JSON.parse(fs.readFileSync(path.join(out, "ledger.json"), "utf8"));
  const untrained = led.runs.filter((r) => r.packaged && r.trained === false);
  ok("空转训练被标为 trained=false", untrained.length > 0, JSON.stringify(led.runs.map((r) => [r.name, r.trained])));
}

console.log(`\n${fail === 0 ? "PASS" : "FAIL"}  ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
