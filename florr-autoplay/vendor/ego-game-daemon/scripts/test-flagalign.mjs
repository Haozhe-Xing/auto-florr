// test-flagalign.mjs —— 启动器三层的**开关契约 + 清场边界**回归（2026-10-02 新增）。
//
// 为什么值得单测（两条都是"不报错、只是 quietly 做错"的真事故）：
//
//   ① **开关集合没对齐**：autopilot.sh 以前对不认识的开关走 `*) GAME="$1"` —— 顺手把
//      `--level-ocr on` 当成**游戏名**，下一轮 `on` 又坐上 game 的位置一路带到 daemon.sh，
//      报「未知游戏 "on"」秒退。daemon 起不来 ⇒ .log 永远不生成 ⇒ 看门狗只看 .log 的 mtime，
//      判定"日志 300s 没动"⇒ 再拉一次 ⇒ **每 5 分钟死一次的循环**。
//      现在 autopilot 会点名拒收未知开关（exit 2），但它只认白名单 —— 于是风险翻了个面：
//      看门狗/手工调用里任何一个 daemon 支持、autopilot 没接的开关（--level-ocr / --bag-inventory
//      都属此类）会被当场 exit 2。所以"调用点用了哪些 flag"必须有人盯，否则下次照样炸。
//
//   ② **清场把对手路一起杀**：两路并存（基线 ~/.dsh/florr-runs / RSI 探索路 ~/.dsh/florr-runs-rsi），
//      而 `pkill -f` 是**子串**匹配 —— 基线的 `pkill -f "$RUNS"` 完全覆盖对手路路径
//      （florr-runs 是 florr-runs-rsi 的**前缀**）。受控实测：两条 dummy 同时被命中。
//      后果：对手路 daemon 被掐、而它的日志还在长 ⇒ 它自己的看门狗把它当"挂了"⇒ 两路轮流互掐。
//      同一个模式的另一处现场：stop-daemon.sh 里的 `pkill -f "$RUNS"` 会匹配到**调用它的
//      那个 shell 自己**（手调命令行必带 EGO_RUNS_DIR=…/florr-runs），实测打出
//      `RUNS: unbound variable` 后脚本当场中断。
//      所以现在两边都收窄成 `$RUNS/` + 边界 + 具体的 daemon-<ts>.log.raw 文件名。
//
// 做法：离线解析三份 shell 的 case 白名单做集合比对（①），
//      再把脚本里的 pkill 模式抽出来、拿两个真 dummy 进程做正向/负向匹配（②）。
// 纯离线、确定性，不启动 daemon。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log("  ✓ " + msg); } else { fail++; console.log("  ✗ " + msg); } };
const section = (t) => console.log(`\n[${t}]`);

const HOME = os.homedir();
const DSH = path.join(HOME, ".dsh/skills/florr-autoplay/scripts");
const read = (p) => { try { return { src: fs.readFileSync(p, "utf8"), path: p }; } catch { return { src: null, path }; } };

// 扫源码前必须先**剥掉注释** —— 这些脚本的注释里写满了历史踩坑的旧写法
// （`pkill -f "$RUNS"` / `pkill -f 'ego-browser.*nodejs'` 都在注释里留着当教训），
// 不剥的话"现役有误杀"会被误报成"历史写法还在跑"，而真正的错误判断也就被淹了。
const stripComments = (src) => src.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");

const AUTOPILOT = path.join(DSH, "autopilot.sh");
const DAEMON = path.join(DSH, "daemon.sh");
const WATCHDOG = path.join(DSH, "florr-watchdog.sh");
const STOP = path.join(DSH, "stop-daemon.sh");

const a = read(AUTOPILOT), d = read(DAEMON), w = read(WATCHDOG), s = read(STOP);
const has = (x) => x.src !== null;

// ── 解析：shell case 分支里的 flag ──────────────────────────────────────────────
const caseFlags = (src) => new Set([...src.matchAll(/^[ \t]+(--[a-z0-9-]+)\)/gm)].map((m) => m[1]));

// ── 解析：一段调用里实际传了哪些 flag（只看真实调用行，跳过注释）──────────────
function calledFlags(src) {
  const out = [];
  const lines = src.split("\n");
  let inCall = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!inCall) {
      // 两种写法都要认：字面的 `autopilot.sh`，以及 watchdog 里的 `bash "$AUTOPILOT" …`
      if (/^(bash|sh)\b.*(autopilot\.sh|\$AUTOPILOT)\b/.test(line)) inCall = true;
      continue;
    }
    if (/^\/\//.test(line) || /^#/.test(line)) continue;      // 注释里提到的开关不算
    if (/^\s*$/.test(line)) { inCall = false; continue; }
    if (/^(--)/.test(line)) out.push(line.split(/\s+/)[0]);
    if (/[&|]\s*$/.test(line) === false && /[<>]/.test(line)) inCall = false;  // 重定向行收尾
  }
  return out;
}

// ── 解析：autopilot 转发给 daemon 的 flag（所有 `set --` 语句里的 --x）──────────
function forwardedFlags(src) {
  const out = new Set();
  for (const m of src.matchAll(/^\s*set --\s+(.*)$/gm)) {
    for (const t of m[1].matchAll(/(--[a-z0-9-]+)/g)) out.add(t[1]);
  }
  return out;
}

section("① 源码级：三层开关集合对齐");
if (has(a) && has(d) && has(w)) {
  const apFlags = caseFlags(a.src);
  const dsFlags = caseFlags(d.src);
  const call = calledFlags(stripComments(w.src));

  ok(apFlags.size >= 18, `autopilot.sh 白名单非空（${apFlags.size} 个，当前 ${[...apFlags].length}）`);
  ok(calledFlags(w.src).length > 0, `能从 florr-watchdog.sh 里抽出真实调用（${call.length} 个 flag）`);

  const bad = call.filter((f) => !apFlags.has(f));
  ok(bad.length === 0, `看门狗拉回用的每个 flag autopilot 都认${bad.length ? "：越界的有 " + bad.join(" ") : ""}（越界会被 exit 2 当场拦死）`);

  const notInDaemon = [...forwardedFlags(a.src)].filter((f) => !dsFlags.has(f));
  ok(notInDaemon.length === 0, `autopilot 转发给 daemon 的每个 flag daemon.sh 都认${notInDaemon.length ? "： " + notInDaemon.join(" ") : ""}`);

  // 反过度修正：闸门本身不能把"autopilot 不认"误报成"daemon 也不认"（否则使用者会去改 daemon.sh）
  ok(/不会被往下传给 daemon\.sh/.test(a.src), "autopilot 的拒收措辞说的是\"这一层没接\"，不谎称 daemon.sh 也不认");
  ok(/--\*\)\s*echo/.test(a.src) && /exit 2/.test(a.src), "autopilot 遇到未知开关是 exit 2（点名报错），不是静默吞掉");
} else {
  console.log("  ⚠ 跳过：dsh 通道的 shell 不在（" + [!has(a) && AUTOPILOT, !has(d) && DAEMON, !has(w) && WATCHDOG].filter(Boolean).join(" ") + "）");
}

// ── 行为级：清场模式是不是真的只清本路 ──────────────────────────────────────────
section("② 行为级：pkill -f 的跨路边界（拿两条真 dummy 进程验）");
const BASE = path.join(HOME, ".dsh/florr-runs");
const RSI = BASE + "-rsi";

function pkillPatterns(src, file) {
  // 抓**现役**的 `pkill -f "<模式>"`（传注释剥掉），模式里的 $RUNS 随后会被替换成本路 runs 目录
  return [...src.matchAll(/pkill\s+-f\s+"([^"]+)"/g)].map((m) => m[1]).filter((p) => p.includes("$RUNS"));
}

function probe(pattern, dummies) {
  let out = "";
  try { out = execFileSync("pgrep", ["-f", pattern], { encoding: "utf8" }); } catch { out = ""; }
  const hits = new Set(out.split("\n").map((x) => x.trim()).filter(Boolean).map(Number));
  return Object.fromEntries(Object.entries(dummies).map(([k, pid]) => [k, hits.has(pid)]));
}

// 起两条 dummy（cmdline 里分别带着本路 / 对手路的 daemon-<ts>.log.raw），
// 用给定模式去 pgrep，返回 {本路:bool, 对手路:bool}。只**测量**，不判定 ——
// 判定交给调用方，这样"反向对照"那一组才能拿同一个函数、断言相反的方向。
async function probePattern(pattern) {
  const dummies = {};
  for (const [tag, dir] of [["本路", BASE], ["对手路", RSI]]) {
    const argv = ["python3", "-c", "import time,sys; time.sleep(45)", "DUMMY::" + path.join(dir, "daemon-1790923572.log.raw")];
    const p = spawn(argv[0], argv.slice(1), { stdio: "ignore", detached: false });
    dummies[tag] = p.pid;
  }
  await new Promise((r) => setTimeout(r, 900));
  try {
    return probe(pattern, dummies);
  } finally {
    for (const pid of Object.values(dummies)) { try { process.kill(pid, 15); } catch { /* 已退 */ } }
  }
}

for (const [tag, file] of [["florr-watchdog.sh", w], ["stop-daemon.sh", s]]) {
  if (!has(file)) { console.log("  ⚠ 跳过 " + tag + "（文件不在）"); continue; }
  const pats = pkillPatterns(stripComments(file.src), file.path);
  ok(pats.length > 0, `${tag} 里有按 RUNS 收窄的 pkill（${pats.length} 条）`);
  for (const p of pats) {
    const literal = p.replace(/\$RUNS/g, BASE);
    // 静态边界：$RUNS 之后必须是 "/" —— "florr-runs" 是 "florr-runs-rsi" 的前缀，
    // 少了这个边界，pkill -f 的子串匹配会把对手路一起杀掉。
    ok(/\$RUNS\s*\/\s*[^$]/.test(p) || /\/daemon-/.test(p),
      `${tag} 的 \`${p}\` 带路径边界（RUNS 后紧跟 /，杜绝 florr-runs 命中 florr-runs-rsi）`);
    const r = await probePattern(literal);
    ok(r["本路"] === true, `${tag} 的清场模式命中本路（受控 dummy）`);
    ok(r["对手路"] === false, `${tag} 的清场模式**不**命中对手路（受控 dummy 实测 ${JSON.stringify(r)}）`);
  }
}

section("③ 反向对照：证明上面那两条有牙齿（裸 $RUNS 必须被判\"跨路误杀\"）");
{
  // 拿不带边界的旧写法（裸 `$RUNS`）再跑同一套测量 —— 它必须**两路都命中**，
  // 于是 §② 的 `对手路 === false` 那条就会变红。
  // 这一步的意义：否则哪天 dummy 起不起来 / pgrep 返回空，全绿反而是假绿
  // （正是本项目最讨厌的那类"静默"：测试存在，但什么都测不出来）。
  const r = await probePattern(BASE);
  ok(r["本路"] === true && r["对手路"] === true,
    `裸 \$RUNS 两路都命中（${JSON.stringify(r)}）—— 所以 §② 那条断言是可判红的，不是摆设`);
  ok(r["对手路"] === true && BASE !== RSI, "本路/对手路两个 runs 目录确实互为前缀（前提成立）");
}

section("④ 看门狗必须有心跳（它曾经静默死掉整整 46 分钟没人知道）");
{
  // 2026-10-02：两条看门狗 14:46 启动后就再没打过一行 —— 一次没拉回 ⇒ 打不出"拉回"行，
  // 于是"看门狗已死"和"一切正常"在日志里长得一模一样，挂机现场整整没人管。
  // 所以每轮 beat 是硬要求，不是可选的可观测性装饰。
  if (has(w)) {
    const st = stripComments(w.src);
    ok(/beat/.test(st), "florr-watchdog.sh 里有 beat 心跳（每轮都打，看门狗死了能一眼看出来）");
    ok(/sleep\s+60/.test(st), "心跳间隔 = 循环周期（60s）");
    // 心跳必须在"拉回"那条分支**之前**就打出来（看循环体里 beat 的行号早于"拉回"的行号）
    const iBeat = st.indexOf("beat"), iPull = st.indexOf("日志") >= 0 ? st.indexOf("→ 拉回") : -1;
    ok(iBeat > 0 && (iPull < 0 || iBeat < iPull), "beat 排在\"拉回\"之前 —— 没拉过回的日子里也能看出它还活着");
  } else {
    console.log("  ⚠ 跳过 florr-watchdog.sh 心跳检查（文件不在）");
  }
  // 判活靠 watchdog.pid + kill -0，不靠 pgrep（本沙箱 pgrep 常年返回空，拿它判活必然误判）
  const launcher = read(path.join(DSH, "start-watchdog.sh"));
  if (has(launcher)) {
    ok(/kill -0/.test(launcher.src), "start-watchdog.sh 判活用 kill -0（pgrep 在本沙箱永远返回空，不能拿它判活）");
    ok(/watchdog\.pid/.test(launcher.src), "start-watchdog.sh 用 watchdog.pid 记自己（下次起才认得出\"已经在跑\"）");
    ok(/start_new_session/.test(launcher.src), "start-watchdog.sh 起在**新会话**里（nohup / run_in_background+& 都保不住常驻）");
  } else {
    ok(false, "start-watchdog.sh 存在（看门狗的常驻姿势靠它固化，2026-10-02 靠手工试错起过）");
  }
}

section("⑤ 默认运行目录不许再指回历史残留目录（STOP 地雷会让挂机静默什么都不做）");
{
  // 2026-10-02 同一天踩了两遍：autopilot.sh 和 daemon.sh 的默认 RUNS 都还写着
  // `${HOME}/.ego-game/runs` —— 那个目录在仓库化迁移后已经空掉，但**里面还留着一颗 STOP**。
  // 不带 --runs / FLORR_RUNS 起 → RUNS 指回老目录 → 第一轮循环 [ -f "$RUNS/STOP" ] 立刻命中
  // → 打一行「检测到 STOP，收工」→ exit 0：日志看着像起了，其实一行挂机都没跑，还是静默的。
  // dsh 通道那边已经走 locations.sh → ~/.dsh/florr-runs；这边（skill 侧）改成
  // ~/.workbuddy/florr-runs。两边都不许再出现那个老目录当默认。
  // 🔴 2026-10-03：of-record 就是**本测试文件自己所在的那棵树**（跑哪棵树哪棵是基准），
  //    想跟另一棵对账时用 FLORR_OF_RECORD=<dir> 覆盖。原来写死 ~/.workbuddy/skills/…，
  //    那是"另一棵树"的绝对路径 —— 换台没装 WorkBuddy 的机器，这份检查就没处落脚。
  const SKILL_SH = process.env.FLORR_OF_RECORD
    || path.dirname(decodeURIComponent(new URL(import.meta.url).pathname));
  const apSkill = read(path.join(SKILL_SH, "autopilot.sh")).src || "";
  const daSkill = read(path.join(SKILL_SH, "daemon.sh")).src || "";
  const legacyRe = new RegExp("[" + "\\$" + "{][^}]*\\.ego-game/runs[}]?");
  for (const [name, src] of [["daemon.sh", daSkill], ["autopilot.sh", apSkill]]) {
    // 只卡**代码**里的默认值，注释里提到那个坑是允许的（那正是要留下的教训）。
    const code = stripComments(src);
    ok(!legacyRe.test(code), `${name} 的默认值不再指向历史残留目录 ~/.ego-game/runs`);
    ok(/RUNS="\$\{(EGO_RUNS_DIR|FLORR_RUNS|RUNS_DIR)[:-]/.test(code),
      `${name} 的运行目录可被环境变量覆盖（四路隔离靠这个分家）`);
    ok(/florr-runs/.test(code), `${name} 的默认落在自己的 florr-runs 自留地`);
  }
  // dsh 通道两份（线上真跑的）走 locations.sh，也得能被环境变量覆盖
  for (const [name, x] of [["daemon.sh", d], ["autopilot.sh", a]]) {
    const code = stripComments(has(x) ? x.src : "");
    ok(has(x) && /EGO_RUNS_DIR|FLORR_RUNS/.test(code),
      `${name}（dsh 侧）运行目录可被环境变量覆盖`);
  }
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
if (fail > 0) { console.log("❌ 开关/清场契约被打破"); process.exit(1); }
console.log("✅ 开关集合与清场边界都对齐");
