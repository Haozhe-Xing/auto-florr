// box：研究者能碰到的全部东西。只读区 0444/0555，可编辑区三处。
// 这不是内核级沙箱——同一个 uid 拦不住 chmod。它拦的是"误改规则"和"改评分依据"，
// 真正的隔离靠 lib/sh.mjs 的命令白名单 + 评分只在 host、私有种子不落盘到 box。
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import * as sim from "../sims/index.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
export const EDITABLE = ["training/policy.mjs", "training/train.mjs", "configs/train.json", "configs/smoke.json", "NOTES.md"];

export function sha(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function copy(src, dst, mode) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  fs.chmodSync(dst, mode);
}
function cpTree(srcDir, dstDir, mode) {
  for (const name of fs.readdirSync(srcDir)) {
    const s = path.join(srcDir, name), d = path.join(dstDir, name);
    if (fs.statSync(s).isDirectory()) cpTree(s, d, mode);
    else copy(s, d, mode);
  }
}

/** 只读目录会让 rmSync 删不掉里面的文件，先放开权限再删。 */
export function forceRm(p) {
  if (!fs.existsSync(p)) return;
  const walk = (q) => {
    let st;
    try { st = fs.lstatSync(q); } catch { return; }
    if (st.isDirectory()) {
      try { fs.chmodSync(q, 0o755); } catch {}
      for (const n of fs.readdirSync(q)) walk(path.join(q, n));
    } else {
      try { fs.chmodSync(q, 0o644); } catch {}
    }
  };
  walk(p);
  fs.rmSync(p, { recursive: true, force: true });
}

export function buildBox(dir, { sim: simName }) {
  forceRm(dir);
  fs.mkdirSync(dir, { recursive: true });
  const T = path.join(ROOT, "templates");

  copy(path.join(T, "instructions.md"), path.join(dir, "instructions.md"), 0o444);
  copy(path.join(T, "briefs", simName + ".md"), path.join(dir, "game_brief.md"), 0o444);

  // 公开的模拟器源码：和 GAB 一样，环境实现对研究者完全可见（隐藏的是私有评分种子）。
  const sdir = path.join(dir, "simulator");
  fs.mkdirSync(sdir, { recursive: true });
  // 整个 sims/ 目录照搬：加新游戏不用改这里
  for (const f of fs.readdirSync(path.join(ROOT, "sims")).filter((n) => n.endsWith(".mjs") || n === "README.md")) {
    copy(path.join(ROOT, "sims", f), path.join(sdir, f), 0o444);
  }

  cpTree(path.join(T, "training"), path.join(dir, "training"), 0o644);
  cpTree(path.join(T, "configs"), path.join(dir, "configs"), 0o644);
  copy(path.join(T, "NOTES.md"), path.join(dir, "NOTES.md"), 0o644);

  // ar：研究者唯一的额外工具。它不碰账本，只投递请求、等回复（照 broker 的形状）。
  // 注意要装成不带扩展名的 `ar` 且排在 PATH 前面——系统里那个 /usr/bin/ar 是 archiver。
  copy(path.join(ROOT, "bin", "ar.mjs"), path.join(dir, "bin", "ar"), 0o555);
  fs.mkdirSync(path.join(dir, ".ar", "requests"), { recursive: true });
  fs.mkdirSync(path.join(dir, ".ar", "replies"), { recursive: true });

  // 只读区再压一遍：目录本身不给写权限
  for (const d of ["simulator", "bin"]) fs.chmodSync(path.join(dir, d), 0o555);
  fs.chmodSync(path.join(dir, "instructions.md"), 0o444);
  return dir;
}

/** 校验可编辑文件：语法、导出、参数上限。不花预算。 */
export async function checkEditable(box, simName) {
  const problems = [];
  const spec = sim.specOf(simName);
  for (const f of ["training/policy.mjs", "training/train.mjs", "configs/train.json", "configs/smoke.json"]) {
    const p = path.join(box, f);
    if (!fs.existsSync(p)) { problems.push(`缺少文件 ${f}`); continue; }
    if (f.endsWith(".json")) {
      try { JSON.parse(fs.readFileSync(p, "utf8")); } catch (e) { problems.push(`${f}: JSON 解析失败 ${e.message}`); }
      continue;
    }
    const r = await run(["node", "--check", p], { cwd: box, timeout: 15000 });
    if (r.code !== 0) problems.push(`${f}: 语法错误 ${(r.stderr || r.stdout).split("\n").slice(0, 4).join(" / ")}`);
  }
  if (problems.length) return { ok: false, problems };

  // 真加载一次策略，量参数量——超上限就现在失败，而不是评分时失败
  const probe = `
import { create, load } from ${JSON.stringify(path.join(box, "training", "policy.mjs"))};
import * as sim from ${JSON.stringify(path.join(box, "simulator", "index.mjs"))};
import { mulberry32 } from ${JSON.stringify(path.join(box, "simulator", "rng.mjs"))};
import fs from "node:fs";
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(box, "configs", "train.json"))}, "utf8"));
const spec = sim.specOf(${JSON.stringify(simName)});
const p = create({ config: cfg, spec, rng: mulberry32(1) });
if (!p || typeof p.act !== "function") throw new Error("create() 必须返回带 act() 的对象");
const env = sim.open(${JSON.stringify(simName)}, 1);
const a = p.act(env.obs.slice(), { sample: false, rng: mulberry32(1), config: cfg, spec });
if (!Number.isInteger(a) || a < 0 || a >= spec.actions) throw new Error("act() 返回了非法动作: " + a);
const j = p.toJSON ? p.toJSON() : null;
if (!j) throw new Error("策略需要 toJSON()：被砍掉的 run 靠它打包");
const rt = load(j);
const b = rt.act(env.obs.slice(), { sample: false, rng: mulberry32(1), config: cfg, spec });
console.log(JSON.stringify({ nParams: p.nParams ?? (j.w ? j.w.length : -1), roundtrip: a === b }));
`;
  const tmp = path.join(box, ".ar", "probe.mjs");
  fs.writeFileSync(tmp, probe);
  const r = await run(["node", tmp], { cwd: box, timeout: 20000 });
  fs.rmSync(tmp, { force: true });
  if (r.code !== 0) return { ok: false, problems: ["策略加载失败: " + (r.stderr || r.stdout).split("\n").slice(0, 6).join(" / ")] };
  let info;
  try { info = JSON.parse(r.stdout.trim().split("\n").pop()); } catch { return { ok: false, problems: ["探针输出无法解析: " + r.stdout.slice(0, 200)] }; }
  // 0 参数是合法的：手写算法（建图 + 最短路、选择排序）根本没有权重。
  // 之前这里要求 > 0，结果一个真正正确的在线建图策略被判"参数量读不出来"，
  // 研究者在 check 上烧光了全部回合——这是合约在歧视程序化策略。
  if (!Number.isFinite(info.nParams) || info.nParams < 0) {
    return { ok: false, problems: ["参数量读不出来（act 必须报 nParams；纯算法策略报 0）"] };
  }
  if (info.nParams > spec.paramCap) return { ok: false, problems: [`参数量 ${info.nParams} 超过上限 ${spec.paramCap}`] };
  if (!info.roundtrip) return { ok: false, problems: ["toJSON()/load() 往返后动作不一致：评分会跑出另一个策略"] };

  // 冒烟：拿第一颗练习种子走一局，只为回答"这段代码活着吗"。不是评测，不给正式分数。
  // 有这一步，研究者就不必自己搭评测脚手架——那是上一版他被卡住十回合的地方。
  const smoke = `
import { create } from ${JSON.stringify(path.join(box, "training", "policy.mjs"))};
import * as sim from ${JSON.stringify(path.join(box, "simulator", "index.mjs"))};
import { mulberry32 } from ${JSON.stringify(path.join(box, "simulator", "rng.mjs"))};
import fs from "node:fs";
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(box, "configs", "train.json"))}, "utf8"));
const spec = sim.specOf(${JSON.stringify(simName)});
const seed = sim.practiceSeeds(${JSON.stringify(simName)}, 1)[0];
const p = create({ config: cfg, spec, rng: mulberry32(7) });
const env = sim.open(${JSON.stringify(simName)}, seed);
let g = 0;
while (!env.done && g++ < spec.stepCap * 4) {
  const a = p.act(env.obs.slice(), { sample: false, rng: mulberry32(seed), config: cfg, spec });
  if (!Number.isInteger(a) || a < 0 || a >= spec.actions) { console.log(JSON.stringify({ err: "非法动作 " + a })); process.exit(0); }
  env.step(a);
}
console.log(JSON.stringify({ seed, score: env.score(), steps: g, end: env.endState ? env.endState() : null }));
`;
  const stmp = path.join(box, ".ar", "smoke.mjs");
  fs.writeFileSync(stmp, smoke);
  const s = await run(["node", stmp], { cwd: box, timeout: 20000 });
  fs.rmSync(stmp, { force: true });
  let smokeInfo = null;
  try { smokeInfo = JSON.parse(s.stdout.trim().split("\n").pop()); } catch { smokeInfo = { err: (s.stderr || s.stdout).slice(0, 200) }; }
  return { ok: true, nParams: info.nParams, problems: [], smoke: smokeInfo };
}

export function editableDigest(box) {
  const out = {};
  for (const f of EDITABLE) {
    const p = path.join(box, f);
    out[f] = fs.existsSync(p) ? sha(p) : null;
  }
  return out;
}

export function snapshotEditable(box, dst) {
  for (const f of EDITABLE) {
    const s = path.join(box, f);
    if (!fs.existsSync(s)) continue;
    const d = path.join(dst, f);
    fs.mkdirSync(path.dirname(d), { recursive: true });
    fs.copyFileSync(s, d);
  }
}

import { spawn } from "node:child_process";
export function run(argv, { cwd, timeout = 30000, env = {} } = {}) {
  return new Promise((resolve) => {
    const p = spawn(argv[0], argv.slice(1), { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", killed = false;
    p.stdout.on("data", (c) => (stdout += c));
    p.stderr.on("data", (c) => (stderr += c));
    const t = setTimeout(() => { killed = true; p.kill("SIGKILL"); }, timeout);
    p.on("close", (code) => { clearTimeout(t); resolve({ code: killed ? 124 : code, stdout, stderr, killed }); });
    p.on("error", (e) => { clearTimeout(t); resolve({ code: 127, stdout, stderr: String(e), killed: false }); });
  });
}
