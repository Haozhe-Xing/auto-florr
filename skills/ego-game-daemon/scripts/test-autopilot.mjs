// test-autopilot.mjs —— autopilot.sh 的**单实例闸门**（live_daemons / wait_no_live_daemon）回归。
//
// 为什么值得单测（2026-10-01 真实事故）：
//   两个 daemon 并发跑了约 8 分钟 —— 两套决策循环同时驱动同一个浏览器、同时打同一个模型网关。
//   后果不是报错，而是**静默降级**：每一步都在抢浏览器、模型被压到超时、Q 表被两套读数交替污染。
//   根因就在这个闸门：它判"没有 daemon 活着"，而其实还有一个。
//
//   两个具体缺陷（下面都有断言钉住）：
//     ① **窗口太短**：旧实现是"日志最近 20 秒被写过"，而实测 daemon 的 decision 间隔是重尾分布
//        （n=38860，中位 10.1s / p90 19.7s / p99 48.8s / **max 228.5s**），**9.7% 的间隔 > 20s**。
//        旧 daemon 只要正卡在一次长模型调用里，就被判成"死了"。
//     ② **只看 .log**：`pgrep -f daemon.mjs` 在本沙箱里永远返回 0（进程不在同一可见域，
//        实测有 daemon 在写文件时 pgrep 仍为空），于是判活完全押在文件新鲜度上；
//        而真正连续落盘的是 **.jsonl 事件流**，旧实现根本没看它。
//
//   另外还钉住一条**反过度修正**：窗口放宽到 240s 之后，本轮刚结束的产物在窗口内也是"新鲜"的，
//   若不排除，每轮结束都会白等 4~5 分钟（把 60 分钟的轮次吃成 55 分钟）。所以 ROUND_STEM 排除
//   本轮自己的产物是**必需**的，不是优化。
//
// 做法：把 autopilot.sh 里的两个函数原样抽出来 source 到临时环境里跑（不启动真的 autopilot），
// 用临时目录 + 受控 mtime 造出"谁在写文件"，再看闸门报几个。纯离线、确定性。

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";

const AUTOPILOT = new URL("./autopilot.sh", import.meta.url);
const src = fs.readFileSync(AUTOPILOT, "utf8");

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log("  ✓ " + msg); } else { fail++; console.log("  ✗ " + msg); } };
const section = (t) => console.log(`\n[${t}]`);

// ── 把两个函数抽出来（原样，不重写）───────────────────────────────────────────
const grab = (name) => {
  const re = new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}$`, "m");
  const m = src.match(re);
  return m ? m[0] : null;
};
const fnLive = grab("live_daemons");
const fnWait = grab("wait_no_live_daemon");

section("① 源码级：判活口径还在（防止有人把窗口/排除项摘掉）");
ok(!!fnLive && !!fnWait, "两个函数都能从 autopilot.sh 里抽出来");
ok(/LIVE_WINDOW\s*=\s*(\d+)/.test(src), "有显式的 LIVE_WINDOW 常量（不再把 20s 散在代码里）");
const win = Number((src.match(/LIVE_WINDOW\s*=\s*(\d+)/) || [])[1] || 0);
// 实测 decision 间隔 max = 228.5s：窗口必须大于它，否则长模型调用期间会被判死
ok(win >= 240, `LIVE_WINDOW=${win}s ≥ 240s（实测最大 decision 间隔 228.5s）`);
ok(!/-le\s+20\b/.test(src), "不再有写死的 20 秒窗口");
ok(/daemon-\*\.jsonl/.test(fnLive || ""), "判活同时看 .jsonl 事件流（旧实现只看 .log）");
ok(/kill -0 "\$pid"/.test(fnLive || "") || /kill -0 "\$PID"/.test(fnLive || ""), "daemon.pid 活着算铁证（pgrep 在沙箱里不可用）");
ok(/ROUND_STEM/.test(fnLive || "") && /ROUND_STEM=/.test(src), "排除本轮自己的产物（否则每轮白等 4~5 分钟）");
ok(/AUTOPILOT_T0/.test(fnLive || "") && /AUTOPILOT_T0=/.test(src), "还要求产物晚于看守进程启动（否则重启后第一次循环白等 300s）");
ok(/LIVE_LIST/.test(src), "判活命中时留下取证信息（日志里能看出是哪些文件）");
// 🔴 取证信息必须**随返回值一起出**：`n=$(live_daemons)` 是命令替换（子 shell），
//    函数里给 `LIVE_LIST` 的赋值传不出来 → 日志上的证据栏永远是空的，看不出在等谁；
//    更要命的是 `set -u` 下调用方直接读未初始化的 `$LIVE_LIST` 会把**整个看门狗打退**
//    （2026-10-01 实测 `line 223: LIVE_LIST: unbound variable` → autopilot 当场退出，
//     残留 daemon 一直挂着，两个 daemon 并发跑了 8 分钟）。见下面 ②c。

// ── 行为级：把函数放进临时环境里跑 ───────────────────────────────────────────
section("② 行为级：造出受控的产物，看闸门报几个 daemon");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "autopilot-test-"));
const runs = path.join(tmp, "runs");
fs.mkdirSync(path.join(runs, "florr.io"), { recursive: true });
const harness = path.join(tmp, "harness.sh");
// live_daemons 现在输出 "个数|证据"：证据必须**跟着返回值一起出**（命令替换 = 子 shell，
// 函数里给 LIVE_LIST 的赋值传不出来），这里连调用方式一起照搬 wait_no_live_daemon 的写法。
fs.writeFileSync(harness, `RUNS="$1"\nLIVE_WINDOW=240\nAUTOPILOT_T0="\${3:-$(date +%s)}"\nROUND_STEM="\${2:-}"\nLIVE_LIST=""\n${fnLive}\n${fnWait}\nlive_daemons\n`);

/** 用 bash 跑一次 live_daemons，返回数字。t0 可指定"看守进程启动时刻"。 */
const count = (stem = "", t0 = null) => {
  const args = [harness, runs, stem];
  if (t0 !== null) args.push(String(t0));
  const out = execFileSync("bash", args, { encoding: "utf8" });
  const last = out.trim().split("\n").pop() || "";
  return Number(last.split("|")[0]);
};
const mk = (rel, ageSec = 0, bytes = 1) => {
  const p = path.join(runs, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, "x".repeat(bytes));
  const t = new Date(Date.now() - ageSec * 1000);
  fs.utimesSync(p, t, t);
  return p;
};
const clean = () => {
  for (const d of [path.join(runs, "florr.io")]) {
    for (const f of fs.readdirSync(d)) fs.rmSync(path.join(d, f), { force: true });
  }
  for (const f of fs.readdirSync(runs)) {
    const p = path.join(runs, f);
    if (fs.statSync(p).isFile()) fs.rmSync(p, { force: true });
  }
};

clean();
ok(count() === 0, "空目录 → 0");

clean(); mk("florr.io/daemon-9999999999999.jsonl");
ok(count() === 1, "别的 daemon 在写新鲜 jsonl → 1");

clean(); mk("florr.io/daemon-9999999999999.jsonl");
ok(count("daemon-9999999999999") === 0, "同一份产物，但它是**本轮自己**的 → 0（不白等）");

clean();
mk("florr.io/daemon-9999999999999.jsonl");
mk("florr.io/daemon-1111111111111.jsonl");
ok(count("daemon-9999999999999") === 1, "本轮自己 + 另一个残留 → 只数残留那个（认得出并发）");

clean(); mk("florr.io/daemon-2222222222222.jsonl", 300);
ok(count() === 0, "陈旧产物（300s > 窗口）不算活");

clean();
mk("daemon-3333333333333.log");
ok(count() === 1, "新鲜 .log 计入");
mk("daemon-4444444444444.log.raw");
ok(count() === 2, "新鲜 .log.raw 也计入");

clean();
mk("florr.io/daemon-5555555555555.jsonl");
fs.writeFileSync(path.join(runs, "daemon.pid"), String(process.pid));
const withPid = count();
ok(withPid === 2, `daemon.pid 活着（用本进程 pid 冒充）→ 额外算 1（得到 ${withPid}）`);
fs.writeFileSync(path.join(runs, "daemon.pid"), "999999");
ok(count() === 1, "daemon.pid 是死 pid → 不额外计数");

// ── 反过度修正②：刚重启的看守进程，第一次循环不能把上一轮的残留当"还在跑" ──────
section("②b 重启后第一次循环：上一轮残留的产物不该让它白等 300 秒");
clean();
mk("florr.io/daemon-6666666666666.jsonl", 100);          // 100s 前写过（在 240s 窗口内）
const T0 = Math.floor(Date.now() / 1000) + 2;            // 看守进程比它还晚启动
ok(count("", T0) === 0, `产物早于看守进程启动 → 不计入（否则每次重启白等 300s）｜得到 ${count("", T0)}`);
const T0_OLD = Math.floor(Date.now() / 1000) - 300;      // 已跑了一阵的看守进程
ok(count("", T0_OLD) === 1, `同一份产物，晚于启动时刻 → 仍然计入（长调用中的残留抓得住）｜得到 ${count("", T0_OLD)}`);

// ── ②c 取证信息是否当真传到了调用方（命令替换的子 shell 是最容易漏的地方）────────
section("②c 取证：命中几个 daemon，日志上就要写出是哪些文件");
{
  // 照搬 wait_no_live_daemon 第一行：命令替换取值 + 拆出证据。
  // 特意**不预置 LIVE_LIST**（交给 `${LIVE_LIST:-}` 兜底）—— 预置了就测不出那个
  // `set -u` 把看门狗打退的事故现场。
  const h2 = path.join(tmp, "caller.sh");
  fs.writeFileSync(h2, `set -u\nRUNS="$1"\nLIVE_WINDOW=240\nAUTOPILOT_T0="$(date +%s)"\nROUND_STEM=""\n${fnLive}\nout=$(live_daemons)\necho "[autopilot] 还有 \${out%%|*} 个 daemon 在跑｜证据：\${out#*|}"\n`);
  clean();
  mk("florr.io/daemon-8888888888888.jsonl");
  const out = execFileSync("bash", [h2, runs], { encoding: "utf8" });
  ok(/还有 1 个 daemon 在跑/.test(out), "调用方拿到的个数是对的");
  ok(/daemon-8888888888888\.jsonl/.test(out),
    "证据跟着返回值出去了（不靠全局变量 —— 命令替换的子 shell 传不出来）", out.trim());
  ok(!/未绑定|unbound/.test(out), "set -u 下不因变量未绑定而把看门狗打退");
}

// ── 回归现场复演：把 2026-10-01 的并发现场照原样造出来 ────────────────────────
section("③ 回归现场复演：A 卡在长模型调用里（60s 没写文件）+ B 刚起来");
clean();
const A = mk("florr.io/daemon-1790779794572.jsonl", 60);
mk("florr.io/daemon-1790780397501.jsonl", 0);
// 现场里的看守进程已经跑了一阵（A/B 都是它起的）→ T0 取一小时前
const T0_LONG = Math.floor(Date.now() / 1000) - 3600;
const newPredicate = count("", T0_LONG);
ok(newPredicate === 2, `新判据在同一现场报 2 个（A 60s 没写 + B）｜得到 ${newPredicate}`);
// 旧判据的等价实现，跑同一现场
const oldHarness = path.join(tmp, "old.sh");
fs.writeFileSync(oldHarness, `
now=$(date +%s); n=0
for f in "$1"/daemon-*.log; do
  [ -f "$f" ] || continue
  m=$(stat -f %m "$f" 2>/dev/null || echo 0)
  [ "$((now - m))" -le 20 ] && n=$((n+1))
done
echo "$n"
`);
const oldPred = Number(execFileSync("bash", [oldHarness, runs], { encoding: "utf8" }).trim());
ok(oldPred === 0, `旧判据（20s 窗口、只看 .log）在同一现场报 0 —— 这就是并发 8 分钟的直接原因（得到 ${oldPred}）`);
ok(fs.existsSync(A), "复演用的 A 产物确实存在（不是空跑）");

fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
if (fail) { console.log("❌ test-autopilot 有失败"); process.exit(1); }
console.log("✅ test-autopilot 全部通过");
