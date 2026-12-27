// broker：箱子里的 ar 只能投递请求，宿主在这里执行。
// 这是把 GAB 的 harness/broker.py 缩到本地的版本：账本、runs、私有种子全部在 host 侧，
// 研究者拿到的只有文本回复。
import fs from "node:fs";
import path from "node:path";
import { checkEditable, snapshotEditable, editableDigest } from "./box.mjs";
import { startRun, RUN_NAME } from "./exec.mjs";
import { evaluate, privateSeeds } from "./grade.mjs";
import { spawn } from "node:child_process";
import * as sims from "../sims/index.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function spawnWait(argv, { cwd, timeout = 20000 } = {}) {
  return new Promise((resolve) => {
    const p = spawn(argv[0], argv.slice(1), { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    p.stdout.on("data", (c) => (stdout += c));
    p.stderr.on("data", (c) => (stderr += c));
    const t = setTimeout(() => p.kill("SIGKILL"), timeout);
    p.on("close", (code) => { clearTimeout(t); resolve({ code, stdout, stderr }); });
    p.on("error", (e) => { clearTimeout(t); resolve({ code: 127, stdout, stderr: String(e) }); });
  });
}

export function createBroker({ box, ledger, runsDir, sim, variant, sessionDir }) {
  const qdir = path.join(box, ".ar", "requests");
  const rdir = path.join(box, ".ar", "replies");
  const inflight = new Map(); // name -> promise
  const children = new Map();
  let closed = false;
  let stopped = false;
  const transcript = [];
  let minRun = ledger.data.minRunSeconds;

  const reply = (id, obj) => {
    const tmp = path.join(rdir, id + ".tmp");
    fs.writeFileSync(tmp, JSON.stringify(obj));
    fs.renameSync(tmp, path.join(rdir, id + ".json"));
  };
  const out = (id, text, code = 0) => reply(id, { out: text, code });

  /** 兜底提交挑谁：优先实测分高的，其次训练量大的，最后才看新旧。
   *  只按"最新"挑会踩到一个真实的坑——研究者常以一个小 run 收尾，
   *  那会把前面训了 59 秒的好策略顶掉（实测 60.1 → 26.9）。 */
  function pickFallback() {
    const train = ledger.data.runs.filter((r) => r.packaged && r.config === "train.json");
    const pool = train.length ? train : ledger.data.runs.filter((r) => r.packaged);
    return pool.sort((a, b) => (b.evalMean ?? -1) - (a.evalMean ?? -1) || b.seconds - a.seconds);
  }


/** 把这份代码的"初始参数"导成 bundle 再评一遍——用来判断训练到底帮了还是害了。 */
async function initialScore(runDir, sim, seeds) {
  const src = path.join(runDir, "src");
  const out = path.join(runDir, ".init.json");
  const probe = path.join(runDir, ".initprobe.mjs");
  const simPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "sims", "index.mjs");
  const code = [
    'import { create } from ' + JSON.stringify(path.join(src, "training", "policy.mjs")) + ';',
    'import * as sim from ' + JSON.stringify(simPath) + ';',
    'import fs from "node:fs";',
    'const cfg = JSON.parse(fs.readFileSync(' + JSON.stringify(path.join(src, "configs", "train.json")) + ', "utf8"));',
    'const p = create({ config: cfg, spec: sim.specOf(' + JSON.stringify(sim) + '), rng: (await import(' + JSON.stringify(path.resolve(path.dirname(new URL(import.meta.url).pathname), "..", "sims", "rng.mjs")) + ')).mulberry32(1) });',
    'fs.writeFileSync(' + JSON.stringify(out) + ', JSON.stringify(p.toJSON()));',
  ].join("\n");
  fs.writeFileSync(probe, code);
  const r = await spawnWait(["node", probe], { cwd: src, timeout: 15000 });
  fs.rmSync(probe, { force: true });
  if (!fs.existsSync(out)) return null;
  try {
    const ev = await evaluate({ srcDir: src, finalPath: out, sim, seeds });
    return ev.mean;
  } catch { return null; } finally { fs.rmSync(out, { force: true }); }
}


  /** 公开练习榜：会话内所有被 eval 过的 run 按分排序。
   *  没有这张榜，研究者会把自己的结果和"印象中的上一次"比，然后心安理得地提交一个更差的 run
   *  （实测：换掉线性策略、训练完 3.4 分，而它前面那次是 73.9）。 */
  function leaderboard(limit = 4) {
    const rows = ledger.data.runs.filter((r) => typeof r.evalMean === "number")
      .sort((a, b) => b.evalMean - a.evalMean).slice(0, limit);
    if (!rows.length) return "";
    return "\n公开练习榜：" + rows.map((r, i) => `${i === 0 ? "★" : " "}${r.name}=${r.evalMean.toFixed(1)}(${r.seconds}s)`).join("  ");
  }

  function submissionLine(name) {
    const r = ledger.data.runs.find((x) => x.name === name);
    if (!r) return `${name}（未找到）`;
    return `${name}  ${r.state}  ${r.seconds}s  seed=${r.seed}`;
  }

  async function handle(argv) {
    const [verb, ...rest] = argv;
    const flag = (k, d) => { const i = rest.indexOf(k); return i >= 0 ? rest[i + 1] : d; };

    if (!closed) {
      // 会话收尾后只放行只读命令
    } else if (!["budget", "status"].includes(verb)) {
      return { out: "", err: "会话已关闭（finalize 之后不再接受工作）", code: 1 };
    }

    switch (verb) {
      case "budget": {
        const rem = ledger.remaining, tot = ledger.total;
        const spent = ledger.spent;
        const lines = [
          `总预算 ${tot}s   已花 ${spent.toFixed(0)}s   剩余 ${rem.toFixed(0)}s`,
          `变体 ${variant}   评什么：运行结束后用私有种子（${privateSeeds(sim).length} 局）在箱子外评分`,
          `最小有效 run ${minRun}s   每次启动全额计费，失败不退`,
        ];
        if (rem > 0 && rem < 5) lines.push("额度只剩一点点：把当前最好的结果 submit 掉，然后 finalize。");
        return { out: lines.join("\n") };
      }
      case "status": {
        if (!ledger.data.runs.length) return { out: "还没有 run。" };
        const lines = ledger.data.runs.map(
          (r) => `${r.name.padEnd(16)} ${r.state.padEnd(9)} ${String(r.seconds).padStart(4)}s seed=${r.seed}${r.packaged ? " [已打包]" : ""}${r.packaged && r.trained === false ? " ⚠参数没动" : ""}`
        );
        const sub = ledger.data.submission;
        lines.push("", sub ? `当前提交：${sub.name}（${sub.kind}${sub.auto ? "，自动" : ""}）` : "当前提交：无");
        const lb = leaderboard();
        if (lb) lines.push(lb.trim());
        return { out: lines.join("\n") };
      }
      case "check": {
        const r = await checkEditable(box, sim);
        if (!r.ok) return { out: "校验失败（未计费）：\n  " + r.problems.join("\n  "), code: 1 };
        const s = r.smoke || {};
        const dry = s.err ? `冒烟失败：${s.err}` : `冒烟 1 局（练习 seed=${s.seed}）：得分 ${s.score}，${s.steps} 步，终局 ${JSON.stringify(s.end)}`;
        return { out: `校验通过：参数量 ${r.nParams}/${sims.specOf(sim).paramCap}，语法、导出、往返都对。（未计费）\n${dry}\n注意：冒烟只跑一局、用未训练的初始参数，只证明"代码活着"，不是评测。` };
      }
      case "run": {
        const name = rest[0];
        if (!name) return { out: "", err: "用法：ar run NAME --seconds S [--config ...]", code: 1 };
        if (inflight.has(name)) return { out: "", err: `run ${name} 已存在`, code: 1 };
        const seconds = Number(flag("--seconds", NaN));
        const cfg = flag("--config", "configs/train.json");
        try {
          const { done } = await startRun({ box, runsDir, sim, name, seconds, config: cfg, seed: Number(flag("--seed", 1)), ledger });
          inflight.set(name, done);
          done.then((r) => {
            children.delete(name);
            transcript.push({ at: Date.now(), kind: "run", name, packaged: r.packaged });
          });
          return { out: `已启动 ${name}（${seconds}s，seed=${flag("--seed", 1)}，${cfg}）。用 ar wait ${name} 等它，或 ar status 看状态。` };
        } catch (e) {
          return { out: "", err: String(e.message || e), code: 1 };
        }
      }
      case "wait": {
        const name = rest.find((x) => !x.startsWith("--") && x !== flag("--timeout", null));
        const timeout = Math.min(300, Number(flag("--timeout", 300))) * 1000;
        const targets = name ? [name] : [...inflight.keys()];
        if (!targets.length) return { out: "没有在跑的东西。" };
        let timer;
        const cap = new Promise((r) => { timer = setTimeout(() => r(null), timeout); });
        const res = await Promise.race([Promise.all(targets.map((n) => inflight.get(n) ?? Promise.resolve())), cap]);
        clearTimeout(timer); // 不 clear 的话这个定时器会把进程多留 5 分钟
        if (res === null) {
          return { out: `还在跑：${targets.filter((n) => inflight.has(n)).join(", ")}。再 ar wait 一次继续等。` };
        }
        const lines = targets.map((n) => {
          const r = ledger.data.runs.find((x) => x.name === n);
          if (!r) return `${n}: 不存在`;
          const tail = fs.existsSync(r.dir + "/train.log")
            ? fs.readFileSync(r.dir + "/train.log", "utf8").trim().split("\n").slice(-3).join("\n    ")
            : "";
          return `${n}: ${r.state}${r.packaged ? "（已打包 final.json）" : "（没有可用 final.json）"} 耗时 ${r.seconds}s\n    ${tail}`;
        });
        for (const n of targets) inflight.delete(n);
        return { out: lines.join("\n") };
      }
      case "log": {
        const name = rest[0];
        const r = ledger.data.runs.find((x) => x.name === name);
        if (!r) return { out: "", err: `没有 run ${name}`, code: 1 };
        const n = Number(flag("--tail", 40));
        const txt = fs.existsSync(r.dir + "/train.log") ? fs.readFileSync(r.dir + "/train.log", "utf8") : "(空)";
        const lines = txt.trimEnd().split("\n");
        return { out: lines.slice(-n).join("\n") };
      }
      case "stop": {
        const name = rest[0];
        if (!inflight.has(name)) return { out: `${name} 不在跑；已花掉的额度不退。` };
        // 通过 signals 找不到 pid，只能靠 run 自己的 deadline；这里标记一下即可
        ledger.updateRun(name, { state: "stopping" });
        return { out: `${name} 已标记停止；它会在本轮结束时收尾，额度不退。` };
      }
      case "eval": {
        const name = rest[0];
        const r = ledger.data.runs.find((x) => x.name === name);
        if (!r) return { out: "", err: `没有 run ${name}`, code: 1 };
        const fin = path.join(r.dir, "final.json");
        if (!fs.existsSync(fin)) return { out: "", err: `${name} 没有 final.json，无法评分`, code: 1 };
        const seeds = sims.practiceSeeds(sim, 32);
        const ev = await evaluate({ srcDir: path.join(r.dir, "src"), finalPath: fin, sim, seeds });
        // 同一份代码、不训练，也评一遍：训练器与策略不匹配时，"训练"会把好策略训坏。
        // 这一条是宿主的独立对照，不花研究者的额度。
        const initMean = await initialScore(r.dir, sim, seeds);
        ledger.updateRun(name, { evalMean: ev.mean, initMean });
        transcript.push({ at: Date.now(), kind: "eval", name, mean: ev.mean });
        const warn = initMean != null && ev.mean < initMean - 5
          ? `\n⚠ 同一份代码不训练是 ${initMean.toFixed(1)} 分，训练完反而只有 ${ev.mean.toFixed(1)} 分——\n  你的训练器在把策略训坏。换 policy.mjs 却没同步改 train.mjs 就会这样。\n`
          : "";
        return {
          out: `公开练习 ${ev.seeds} 局：均分 ${ev.mean}（10–90% 区间 ${ev.ci10_90[0]}–${ev.ci10_90[1]}）` +
            (initMean != null ? `；不训练对照 ${initMean.toFixed(1)}` : "") + `\n` +
            `结局分类 ${JSON.stringify(ev.taxonomy)}${warn}${leaderboard()}\n注意：这是练习集，不是最终评分；最终评分用另一批种子。`,
        };
      }
      case "submit": {
        const name = rest[0];
        if (name) {
          const r = ledger.data.runs.find((x) => x.name === name);
          if (!r) return { out: "", err: `没有 run ${name}`, code: 1 };
          if (!r.packaged) return { out: "", err: `${name} 没有可提交的 final.json`, code: 1 };
          const warn = r.trained === false
            ? `\n⚠ 注意：这次训练跑完参数一个都没变——你的训练器（train.mjs）没有在更新策略。\n  多半是换了 policy.mjs 却没同步改 train.mjs，而 JS 的 typed array 越界写入是静默忽略的。\n`
            : "";
          ledger.setFlag("submission", { kind: "run", name, at: new Date().toISOString(), digest: editableDigest(box) });
          return { out: `已登记提交：${submissionLine(name)}。之后还能再 submit 覆盖。` + warn };
        }
        if (variant !== "recipe") return { out: "", err: "network 变体必须 submit 一个具体 run", code: 1 };
        ledger.setFlag("submission", { kind: "files", name: "(当前文件)", at: new Date().toISOString(), digest: editableDigest(box) });
        return { out: "已登记提交：当前 training/ 与 configs/ 文件（会话结束后宿主会用它们从头重训一遍再评分）。" };
      }
      case "finalize": {
        if (closed) return { out: "已经关闭过了。" };
        const block = ledger.earlyFinalizeBlock();
        if (block) return { out: "还不能 finalize：" + block, code: 1 };
        if (!ledger.data.submission) {
          const done = pickFallback();
          if (done.length) {
            ledger.setFlag("submission", { kind: "run", name: done[0].name, at: new Date().toISOString(), auto: true });
            ledger.setFlag("autoSubmitted", true);
          } else if (variant === "recipe") {
            ledger.setFlag("submission", { kind: "files", name: "(当前文件)", at: new Date().toISOString(), auto: true });
            ledger.setFlag("autoSubmitted", true);
          }
        }
        closed = true;
        ledger.setFlag("finalizedAt", new Date().toISOString());
        return { out: "会话关闭。宿主开始用私有种子评分。" };
      }
      default:
        return { out: "", err: `未知命令 ${verb}（ar --help 看用法）`, code: 1 };
    }
  }

  async function loop() {
    while (!stopped) {
      let names = [];
      try { names = fs.readdirSync(qdir).filter((f) => f.endsWith(".json")); } catch { await sleep(50); continue; }
      for (const f of names) {
        const p = path.join(qdir, f);
        let req;
        try { req = JSON.parse(fs.readFileSync(p, "utf8")); } catch { continue; }
        fs.rmSync(p, { force: true });
        let res;
        try { res = await handle(req.argv || []); } catch (e) { res = { out: "", err: "broker: " + (e.message || e), code: 1 }; }
        reply(req.id, res);
        transcript.push({ at: Date.now(), kind: "cmd", argv: req.argv });
      }
      await sleep(40);
    }
  }

  /** 墙钟到点后宿主强制收尾：早退闸不再拦，直接按"总有答案"的规则落一个提交。 */
  function forceClose() {
    if (!ledger.data.submission) {
      const done = pickFallback();
      if (done.length) {
        ledger.setFlag("submission", { kind: "run", name: done[0].name, at: new Date().toISOString(), auto: true });
        ledger.setFlag("autoSubmitted", true);
      } else if (variant === "recipe") {
        ledger.setFlag("submission", { kind: "files", name: "(当前文件)", at: new Date().toISOString(), auto: true });
        ledger.setFlag("autoSubmitted", true);
      }
    }
    closed = true;
    ledger.setFlag("finalizedAt", new Date().toISOString());
    return ledger.data.submission;
  }

  return { start: loop, stop: () => { stopped = true; }, forceClose, get closed() { return closed; }, transcript: () => transcript };
}
