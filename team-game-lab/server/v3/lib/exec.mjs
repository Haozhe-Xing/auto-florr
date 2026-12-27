// 一次训练 = 一个子进程 + 一条账目。启动即计费，失败不退。
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { snapshotEditable, checkEditable, run as shRun } from "./box.mjs";

const GRACE_MS = 4000; // 超时后给个收尾窗口：让它把 final.json 落盘再杀

export const RUN_NAME = /^[a-z0-9]{1,40}$/;

export async function startRun({ box, runsDir, sim, name, seconds, config, seed, ledger }) {
  if (!RUN_NAME.test(name)) throw new Error("run 名字只能是 1-40 位小写字母或数字");
  if (!(seconds > 0)) throw new Error("--seconds 必须是正数");
  if (seconds > ledger.remaining + 1e-9) {
    throw new Error(`额度不够：申请 ${seconds}s，剩 ${ledger.remaining.toFixed(0)}s`);
  }
  const cfgPath = path.resolve(box, config || "configs/train.json");
  if (!fs.existsSync(cfgPath)) throw new Error("找不到配置 " + (config || "configs/train.json"));

  const dir = path.join(runsDir, name);
  fs.mkdirSync(dir, { recursive: true });
  snapshotEditable(box, path.join(dir, "src"));

  // 开跑前再查一遍：这一步不要钱，扔进训练里就要钱
  const pre = await checkEditable(box, sim);
  if (!pre.ok) {
    throw new Error("文件没通过校验（未计费）：\n  " + pre.problems.join("\n  "));
  }

  const logPath = path.join(dir, "train.log");
  const log = fs.createWriteStream(logPath);
  const argv = [
    "node", path.join(box, "training", "train.mjs"),
    "--sim", sim, "--config", cfgPath, "--out", dir,
    "--seed", String(seed ?? 1), "--seconds", String(seconds),
  ];
  log.write(`$ ${argv.join(" ")}\n`);

  ledger.charge(seconds, "run:" + name, { sim, seed: seed ?? 1, config: path.basename(cfgPath) });
  const rec = ledger.addRun({
    name, sim, state: "running", seconds, seed: seed ?? 1,
    config: path.basename(cfgPath), startedAt: new Date().toISOString(), dir,
  });

  const child = spawn(argv[0], argv.slice(1), { cwd: box, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  child.stdout.on("data", (c) => { stdout += c; log.write(c); });
  child.stderr.on("data", (c) => { stdout += c; log.write(c); });
  let timedOut = false;
  const killer = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); }, seconds * 1000 + GRACE_MS);
  const hardKill = setTimeout(() => child.kill("SIGKILL"), seconds * 1000 + GRACE_MS + 3000);

  const done = new Promise((resolve) => {
    child.on("close", async (code) => {
      clearTimeout(killer); clearTimeout(hardKill); log.end();
      const finalPath = path.join(dir, "final.json");
      const hasFinal = fs.existsSync(finalPath);
      let packaged = false;
      if (hasFinal) {
        try { JSON.parse(fs.readFileSync(finalPath, "utf8")); packaged = true; } catch { packaged = false; }
      }
      // 被砍的 run 用最后一次写成功的 final.json 打包——这正是"尽早写"的回报
      const state = packaged ? "complete" : "failed";
      // 训练到底动没动参数？JS 的 typed array 越界写入是静默忽略的，
      // 所以"训练器与策略不匹配"会伪装成一次完美的 run（实测 116 万局、参数一个没变）。
      const trained = packaged ? await weightsMoved(dir, sim, seed ?? 1, box) : false;
      ledger.updateRun(name, {
        state, packaged, trained, timedOut, code, endedAt: new Date().toISOString(),
        episodes: (stdout.match(/episodes=(\d+)/) || [])[1] ?? null,
      });
      resolve({ name, code, packaged, timedOut, dir, logPath, stdout });
    });
    child.on("error", (e) => {
      clearTimeout(killer); clearTimeout(hardKill); log.end();
      ledger.updateRun(name, { state: "failed", packaged: false, error: String(e) });
      resolve({ name, code: 127, packaged: false, timedOut: false, dir, logPath, stdout: String(e) });
    });
  });

  return { rec, done, logPath };
}

/** 直接拿一个包好的 run 去评分（network 变体与 recipe 变体共用）。 */

/** 对比"训练 0 秒"与"训练结束"的参数：一模一样说明这次训练是空转的。
 *  用同一份 train.mjs / 同一份 config / 同一个 seed 跑 0 秒拿到初始参数，
 *  避免自己在外面猜初始化。 */
async function weightsMoved(dir, sim, seed, box) {
  const init = path.join(dir, ".init");
  fs.mkdirSync(init, { recursive: true });
  const cfg = path.join(dir, "src", "configs", "train.json");
  const r0 = await shRun(
    ["node", path.join(dir, "src", "training", "train.mjs"), "--sim", sim,
     "--config", fs.existsSync(cfg) ? cfg : path.join(box, "configs", "train.json"),
     "--out", init, "--seed", String(seed), "--seconds", "0"],
    { cwd: path.join(dir, "src"), timeout: 20000 }
  );
  const a = readW(path.join(init, "final.json"));
  const b = readW(path.join(dir, "final.json"));
  fs.rmSync(init, { recursive: true, force: true });
  // 空权重 = 纯算法策略：没有"训练动没动参数"这回事，返回 null 而不是 false。
  if (!b || b.length === 0) return null;
  if (!a || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return true;
  return false;
}

function readW(file) {
  try { const j = JSON.parse(fs.readFileSync(file, "utf8")); return Array.isArray(j.w) ? j.w : null; }
  catch { return null; }
}

export function bundleDirOf(runDir) {
  return { src: path.join(runDir, "src"), final: path.join(runDir, "final.json") };
}
