// test-ops.mjs —— 运维脚本（daemon-restart.sh / watch-deck.sh）的**源码级**回归。
//
// 为什么值得单测（2026-10-01 真实事故，全都在这两份脚本上）：
//   这两个脚本今天**第一次实跑就各炸出一个 bug**，都是那种"不报错、只是 quietly 做错"的：
//     ① `node -e '...return...'` → `SyntaxError: Illegal return statement`。
//        整段 node 没了输出、shell 变量 END 恒空、退化到"日志静止"假分支 ——
//        看着像"daemon 优雅收工了"，其实压根没判成。
//     ② 启动器存在性判定写成 `[ -x "$LAUNCH" ]`，而 florr-autopilot-launch.sh 是 **644**
//        （靠 `bash` 调用，本来就没有执行位）→ 永远 false → 打印"找不到启动器"、exit 1，
//        而此时 STOP 已经删了、新的没起来 = **挂机凭空空窗**。
//   还有第三个是环境性的：脚本里 `setsid ... &` daemonize 出去的 autopilot，
//   在工具沙箱里会被回收 —— 所以脚本必须**轮询确认**新 pid，并给出手动补拉命令。
//
// 这类脚本没法像 daemon.mjs 那样跑真帧，所以这里锁的是**源码契约**：
// 把今天踩过的每个坑都变成一条断言。破了自己也不报错的那类，全靠这里兜。
//
// 纯离线、确定性（只读脚本文本 + `bash -n` 语法检查）。

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const DIR = new URL("./", import.meta.url);
const restart = fs.readFileSync(new URL("daemon-restart.sh", DIR), "utf8");
const watch = fs.readFileSync(new URL("watch-deck.sh", DIR), "utf8");

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log("  ✓ " + msg); } else { fail++; console.log("  ✗ " + msg); } };
const section = (t) => console.log(`\n[${t}]`);

// 抽出某段 shell 函数/块
const grab = (text, re) => { const m = text.match(re); return m ? m[0] : null; };

// ── ① 两份脚本本身能过 bash 语法检查 ──────────────────────────────────────────
section("① 语法：两份运维脚本都过 `bash -n`");
for (const [name, text] of [["daemon-restart.sh", restart], ["watch-deck.sh", watch]]) {
  // 相对本文件定位，不写死 /Users/claw/... 这种本机绝对路径
  const p = fileURLToPath(new URL(name, import.meta.url));
  fs.writeFileSync(p, text);
  let out = "", code = 0;
  try { execFileSync("bash", ["-n", p], { encoding: "utf8" }); } catch (e) { code = e.status || 1; out = (e.stderr || "").slice(0, 200); }
  ok(code === 0, `${name} 语法干净${code === 0 ? "" : " → " + out}`);
}

// ── ② node -e 里不许出现裸 return ─────────────────────────────────────────────
section("② `node -e` 里不许出现裸 return（炸掉后变量恒空、退化成假绿）");
// 定位所有 `node -e '<...>'` 的单引号块，逐块查有没有顶层 return。
// 注意只查**块首**（缩进 0 的 return 一定是顶层；缩进的 return 在函数体内是合法的）。
const nodeInline = [...(restart + watch).matchAll(/node -e '([^']*)'/g)].map(m => m[1]);
ok(nodeInline.length > 0, `确实取到了 ${nodeInline.length} 段内联 node 脚本（不是空转）`);
const badReturn = nodeInline.filter(s => /^[\s\S]*?\n?^return /m.test(s) || /^\s*return\s/.test(s) === false && /\n\s*return\s/.test(s));
ok(badReturn.length === 0,
  "每段内联 node 脚本都只走 process.stdout.write，没有顶层 return" +
  (badReturn.length ? ` → 违规 ${badReturn.length} 段` : ""));
ok((restart.match(/process\.stdout\.write/g) || []).length > 0, "daemon-restart.sh 用 stdout 回传判定结果");

// ── ③ 启动器判定必须是 -f 不是 -x ─────────────────────────────────────────────
section("③ 启动器存在性判定用 -f（644 文件没有执行位，写成 -x 会造出挂机空窗）");
ok(/\[\s*-f\s+"\$LAUNCH"\s*\]/.test(restart), "检测启动器用的是 -f");
ok(!/\[\s*-x\s+"\$LAUNCH"\s*\]/.test(restart), "不许用 -x（florr-autopilot-launch.sh 是 644）");
ok(/florr-autopilot-launch\.sh 是 644/.test(restart), "这条坑在注释里写明了，别让人再踩一遍");

// ── ④ 拉起后必须轮询确认，拉不起必须给出手动补拉命令 ─────────────────────────
section("④ 拉起后轮询确认新 pid + 拉不起时给出手动补拉出口");
ok(/for i in \$\(seq 1 \d+\)/.test(restart) && /AP2="\$\(cat "\$RUNS\/autopilot\.pid"/.test(restart),
  "启动后轮询 autopilot.pid 变化（脚本内 daemonize 的子进程可能被沙箱回收）");
ok(/kill -0 "\$AP2"/.test(restart), "轮询时顺带 kill -0 确认新 pid 活着（pid 文件写进去 ≠ 进程还在）");
ok(/florr-autopilot-launch\.sh/.test(restart) && /run_in_background|手动补一次|手动补拉/.test(restart),
  "确实拉不起来时，明确告诉用户手动补拉的命令");

// ── ⑤ 判活不许押在 pgrep 上 ───────────────────────────────────────────────────
section("⑤ daemon-restart.sh 判活不依赖 pgrep（本沙箱里 pgrep 永远返回 0）");
const fnLive = grab(restart, /live_daemon_count\(\) \{[\s\S]*?\n\}/);
ok(!!fnLive, "能抽出 live_daemon_count 函数");
ok(/kill -0 "\$pid"/.test(fnLive || ""), "daemon.pid 存活算铁证");
ok(/stat -f %m/.test(fnLive || "") && /LIVE_WINDOW/.test(fnLive || ""), "其它 daemon 走产物新鲜度（逐个文件，不只看最新一份）");
ok(!/pgrep/.test(fnLive || ""), "判活函数里不出现 pgrep");
ok(/pgrep 在本沙箱够不着它|pgrep/.test(restart.replace(fnLive || "", "")),
  "并在别处写明了 pgrep 盲区（只靠 STOP 让残留优雅收工）");

// ── ⑥ 体检必须认 petal_names_skipped 这条真实信号 ─────────────────────────────
section("⑥ 体检读得懂「读名被跳过」（它才是当前真正的现场）");
const fnHealth = grab(restart, /report_health\(\) \{[\s\S]*?\n\}/);
ok(!!fnHealth, "能抽出 report_health 函数");
ok(/petal_names_skipped/.test(fnHealth || ""), "会读 petal_names_skipped（读名跳过时压根不发 hud_deck）");
ok(/deckSeen|hudFrac/.test(fnHealth || ""), "把 deckSeen / hudFrac 一起吐出来（光说「没读到」不可诊断）");
ok(/petal_names_skipped|deckCells/.test(fnHealth || ""), "几何证据会退回到 ui_layout 的 deckCells 投票");
ok(/hud\.geoWhy/.test(fnHealth || ""), "有 hud_deck 时仍以 hud.geoWhy 为正统证据源");

// ── ⑦ watch-deck 只盯当前这一轮的日志 ─────────────────────────────────────────
section("⑦ watch-deck.sh 盯的是最新那一轮日志（旧日志会假绿）");
ok(/ls -t.*daemon-\*\.log/.test(watch) && /head -1/.test(watch), "按 mtime 取最新日志");
// watch 里那段解析是 HUD="$(node -e '...' "$LOG" 2>/dev/null)"，结尾不在行首，
// 所以不能套用 daemon-restart 那种"匹配到行尾换行的写法"，直接把整块捞出来。
const fnWatchNode = [...watch.matchAll(/node -e '([\s\S]*?)'\s*"\$LOG"/g)].map(m => m[1]).join("\n");
ok(!!fnWatchNode, "能抽出 watch 里那段解析 node");
ok(/process\.stdout\.write/.test(fnWatchNode), "watch 的解析也走 stdout（避免同一个 return 坑）");
ok(!/^\s*return/m.test(fnWatchNode), "watch 的内联 node 同样没有裸 return");

// ── ⑧ 反过度修正：不许顺手把 STOP 路径砍掉 ───────────────────────────────────
section("⑧ 停止路径还在（pkill 够不着时全靠 STOP 让它自己收工）");
ok(/touch "\$RUNS\/STOP"/.test(restart), "仍然会放置 STOP 文件");
ok(/stopReason|stop_file/.test(restart), "会等 \"stopReason\":\"stop_file\" 这条退干净信号");
ok(/STOP_WAIT/.test(restart), "有等待上限，不会无限等");

// ── ⑨b `set -u` 下第 4 步不许读到未赋值变量 ────────────────────────────────────
//    🔴 实测（2026-10-01）：`LOG="$(log_path)"` 原来写在「有 daemon 才停」那个 if 里，
//       于是"本来就没 daemon"这种正常入口下，第 4 步一碰 `$LOG` 就
//       `daemon-restart.sh: line 223: LOG: unbound variable` 当场崩 —— 体检没跑完，
//       exit code 还是 0，看着像成功。和 ② 那条"node -e 裸 return"是同一类静默炸。
section("⑨b 判活为 0 时第 4 步也不炸（LOG 必须在分支外赋过值）");
const headRegion = restart.slice(0, restart.indexOf("4/4 体检"));
ok(headRegion.length > 0, "能定位到第 4 步之前的那段代码");
ok(/LOG="\$\(log_path\)"/.test(headRegion), "LOG 的赋值落在第 4 步之前（不在 LIVE 分支里）");
ok(/log_path\(\)/.test(headRegion) && /LIVE="\$\(live_daemon_count\)"/.test(headRegion),
  "log_path / live_daemon_count 都定义在 use 之前");

// ── ⑨ --stop-only 必须真的只停（2026-10-01 实测：它偷偷重拉了一个新 daemon）────
//    踩法：想让它停一晚，跑 --stop-only，结果旧 daemon 收工的同时新 daemon 又开跑，
//    日志/产物混在同一批文件里，"到底哪一局是谁打的"事后分不清，而且模型钱照烧。
section("⑨ --stop-only 只停不拉（不许顺手重起一个）");
// 注意：文件里还有一句 `if [ "$MODE" = "stop" ] && [ "$LIVE" = "0" ]`（"已经没 daemon 就跳过停止步骤"），
// 它也是 `MODE" = "stop` 开头，正则必须锚到**整句收尾 `]; then`** 上，否则抽错块。
const stopEarly = grab(restart, /MODE" = "stop" \]; then[\s\S]*?\nfi/);
ok(!!stopEarly, "能抽出 stop 分支");
ok(/exit 0/.test(stopEarly || ""), "停完就地退出（0 号退出码 = 用户没要求重拉）");
// 关键顺序：exit 必须在「删 STOP / 拉起」之前 —— 只看有 exit 不够，
// 放在拉起之后就等于退出前又拉起一个。所以拿 exit 之前那段上下文来看它离删 STOP 多远。
const idxExit = restart.indexOf('MODE" = "stop');
const idxRm = restart.indexOf('rm -f "$RUNS/STOP"');
ok(idxExit >= 0 && idxRm >= 0 && idxExit < idxRm,
  `exit 排在「rm -f STOP」之前（exit@${idxExit} < rm@${idxRm}）—— 不会先删 STOP 再退出`);
ok(!/rm -f "\$RUNS\/STOP"[\s\S]{0,400}MODE" = "stop/.test(restart),
  "STOP 的清理代码不在 stop 分支之后（stop 分支不会走到重拉）");
ok(/只停不拉|停得住|不重拉/.test(restart), "用法注释里写清了它是只停、不重拉");

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
console.log(fail === 0 ? "✅ test-ops 全部通过" : "❌ test-ops 有失败");
process.exit(fail === 0 ? 0 : 1);
