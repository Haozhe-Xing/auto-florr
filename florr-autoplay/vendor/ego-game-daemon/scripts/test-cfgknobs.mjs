#!/usr/bin/env node
/**
 * test-cfgknobs —— shell 环境变量 → daemon.sh heredoc → runDaemon(cfg) 的**端到端**契约（2026-10-02 新增）。
 *
 * 为什么必须是"端到端"而不是断言源码字符串：
 *   daemon.sh 是**未加引号的 heredoc**，环境变量的写法是 `${RL_EPS:-0}` —— 这些值在 shell
 *   展开时就被写进 .mjs，展开不成功 = 线上永远拿不到那个数，而**没有任何报错**。历史伤痕：
 *   · `?? ` 陷阱：cfg 里没给的项，shell 只能写成 0，而 `0 ?? 默认` 取到 0 自己。所以 daemon.mjs
 *     那边一律用 `> 0 ? … : 默认`。这次只靠读代码看不出来，只能真跑一遍展开。
 *   · heredoc 里写反引号会被 shell 当命令替换（2026-10-02 实测在 `task: florr.io` 上吐
 *     "task:: command not found"），写 `#` 注释会原样落进 .mjs → 线上 SyntaxError（09-24 事故）。
 *   · 新增 cfg 项忘了在 daemon.sh 里透传 ⇒ cfg 上那一项是 undefined，静默走代码默认。
 *
 * 做法：把 daemon.sh 里 heredoc 的正文**原样**交给 bash 展开，SKILLS_ROOT 指向一个桩
 * daemon.mjs（它的 runDaemon 把收到的 cfg 打到 stdout），于是 shell → cfg 这条链路被真正走一遍。
 *
 * 用法：node test-cfgknobs.mjs
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let pass = 0;
const fails = [];
const ok = (cond, msg) => {
  if (cond) { pass++; console.log("  ✓ " + msg); }
  else { fails.push(msg); console.log("  ✗ " + msg); }
};
const eq = (got, want, msg) => ok(JSON.stringify(got) === JSON.stringify(want),
  msg + (JSON.stringify(got) === JSON.stringify(want) ? "" : `（实际 ${JSON.stringify(got)}，期望 ${JSON.stringify(want)}）`));

// ───────────────────────── 定位被测的 daemon.sh ─────────────────────────
// 候选顺序：环境变量（vendor/契约套件会指到 dsh 那一份）→ 本目录的 ../daemon.sh → 兄弟目录。
const CANDIDATES = [
  process.env.EGO_DAEMON_SH,
  path.join(__dirname, "daemon.sh"),                              // 本 skill 自己的那份
  path.join(__dirname, "..", "florr-autoplay", "scripts", "daemon.sh"), // 兄弟 skill 的手工副本
].filter(Boolean);
const SH = CANDIDATES.find((p) => fs.existsSync(p));
if (!SH) {
  console.log("· 找不到 daemon.sh，跳过（不影响闸门）");
  process.exit(0);
}
console.log(`· 被测：${SH}`);

const text = fs.readFileSync(SH, "utf8");
const lines = text.split("\n");
const hStart = lines.findIndex((l) => l.trim().startsWith("cat > \"$TMP\" <<"));
const hEnd = lines.findIndex((l, i) => i > hStart && l.replace(/\s+$/, "") === "EOF");
if (hStart < 0 || hEnd < 0) { console.log("· daemon.sh 里找不到 heredoc 正文，跳过"); process.exit(0); }
const body = lines.slice(hStart + 1, hEnd).join("\n");

// ───────────────────────── 静态契约（便宜、确定）─────────────────────────
console.log("\n== heredoc 正文的静态契约 ==");
// 09-24 事故：# 在 JS 里不是注释，会直接 SyntaxError。
ok(!body.split("\n").some((l) => /^\s*#/.test(l)), "正文里没有 `#` 开头的行（JS 里 `#` 不是注释 → 线上 SyntaxError）");
// 未加引号 heredoc 里的反引号会被 shell 命令替换执行掉，注释被吃掉且 stderr 吐 command not found。
ok(!body.includes("`"), "正文里没有反引号（会被 shell 当命令替换执行）");
// 字符串型 cfg 全靠 q() 转义；漏一个，值里带空格/引号就把 .mjs 撕成两半。
const STRITEMS = ["game", "regionClassify", "regionProvider", "spaceSuffix", "stopFile", "logFile"];
for (const k of STRITEMS) {
  ok(new RegExp(`\\b${k}:\\s*\\$\\(q\\b`).test(body), `${k} 走 $(q …) 转义`);
}
ok(/\$\{\s*RL_EPS/.test(body) && /\bRL_EPS\b/.test(text), "RL_EPS 在 shell 侧有对应变量（探索率可透传）");
ok(/"\$\{EGO_SPACE_SUFFIX/.test(body), "EGO_SPACE_SUFFIX 可透传（多挂机路各占一个浏览器空间）");

// ───────────────────────── 端到端：真跑一遍 shell 展开 ─────────────────────────
// q() 从被测文件里**动态**抽，避免复刻一份、日后改了这里还绿着。
const qLine = lines.find((l) => l.startsWith("q() {"));
if (!qLine) { console.log("· daemon.sh 里没有 q()，跳过端到端"); process.exit(0); }

const STUB = 'export const runDaemon = async (cfg) => { console.log("CFG=" + JSON.stringify(cfg)); return { ok: true }; };\n';
// 除 RL_* 与 EGO_SPACE_SUFFIX 外全部显式给成"0/off"，这样"没给"和"给了 0"在 shell 侧长得一样，
// 正好复现线上默认形态 —— 也就是 `?? ` 陷阱最容易藏身的地方。
const PRE = [
  qLine,
  'RUNS="$TMPDIR/runs"; LOG="$RUNS/daemon.log"; mkdir -p "$RUNS"',
  'API="dummy-api"; KEY="dummy-key"; MODEL="qwen2.5vl:3b"',
  'PROVIDER_JSON="{ api: $(q "$API"), key: $(q "$KEY"), model: $(q "$MODEL") }"',
  'GAME="florr.io"; STEPS=20; MINUTES=1; INTERVAL=45000',
  "LOADING_WAIT=0; LOADING_RESTART_AFTER=0; LOADING_FIRST_RELOAD=0",
  "RELOAD_BACKOFF=0; RELOAD_BACKOFF_MAX=0; RELOAD_WAIT_TICK=0; HUNG_PROBE_MS=0",
  "HUD_BAR_MIN=0; LOADING_OVERRIDE_CAP=0; LOADING_POLL_MS=0",
  "TALENTS=off; TALENT_EVERY=0; TALENT_IDLE=0; TALENT_BUSY=0; TALENT_BUSY_CAP=0",
  "LOADOUT=off; LOADOUT_EVERY=0; PETAL_STATS=off; REFLECT=on; AFK=on; HUD=on; HUD_MS=0",
  "SIDE_LIMIT=0; SIDE_BUDGET_MS=0; SIDE_TOTAL_MS=0",
  "REGION_CLASSIFY=on; REGION_VOTES=0; REGION_RETRY=0; REGION_MAX=0",
  "REGION_PROVIDER=local-region; REGION_TIMEOUT=0",
  "",
].join("\n");

function render(env) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ego-cfgknobs-"));
  const stubRoot = path.join(root, "skills");
  fs.mkdirSync(path.join(stubRoot, "ego-game-daemon", "scripts"), { recursive: true });
  // 两种布局都铺一份：dsh 侧 heredoc 从 $SKILLS_ROOT/ego-game-daemon/scripts/ 取，
  // WorkBuddy 侧从 $SKILLS_ROOT/daemon.mjs 取（用哪个由被测文件决定）。
  fs.writeFileSync(path.join(stubRoot, "ego-game-daemon", "scripts", "daemon.mjs"), STUB);
  fs.writeFileSync(path.join(stubRoot, "daemon.mjs"), STUB);
  const runMjs = path.join(root, "run.mjs");
  const sh = path.join(root, "run.sh");
  fs.writeFileSync(runMjs, "");   // 会被 shell 的 cat 覆盖
  fs.writeFileSync(sh,
    PRE + `TMP="${runMjs}"\ncat > "$TMP" <<EOF\n${body}\nEOF\nnode "$TMP"\n`);
  fs.chmodSync(sh, 0o755);
  let out = "";
  try {
    out = execFileSync("bash", [sh], {
      // 两种布局指向同一个桩：workbuddy 侧用 ${SELF_DIR}，dsh 侧用 ${SKILLS_ROOT}/vendor
      env: { ...process.env, SKILLS_ROOT: stubRoot, SELF_DIR: stubRoot, ...env },
      encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 120000,
    });
  } catch (e) {
    out = String(e.stdout || "") + String(e.stderr || "");
  } finally {
    if (process.env.EGO_CFGKNOBS_DEBUG) console.log("  [render 输出] " + out.slice(0, 600).replace(/\n/g, " ⏎ "));
    fs.rmSync(root, { recursive: true, force: true });
  }
  const m = out.match(/^CFG=(\{.*\})$/m);
  if (!m) return null;
  try { return JSON.parse(m[1]); } catch { return null; }
}

console.log("\n== shell → cfg 端到端 ==");
const rsi = render({ RL_EPS: "0.55", RL_MIN_N: "1", RL_LR: "0.3", EGO_SPACE_SUFFIX: "rsi" });
ok(rsi !== null, "高探索配置能渲染出 cfg");
if (rsi) {
  eq({ eps: rsi.rlEps, minN: rsi.rlMinN, lr: rsi.rlLr, suffix: rsi.spaceSuffix },
    { eps: 0.55, minN: 1, lr: 0.3, suffix: "rsi" },
    "RL_EPS/RL_MIN_N/RL_LR/spaceSuffix 精确透传（不是被 shell 吃成 0）");
  ok(rsi.rlEps === 0.55 && typeof rsi.rlEps === "number", "rlEps 是数字而不是字符串（JS 比较不会静默为假）");
}

const bare = render({});
ok(bare !== null, "一个环境变量都不给也能渲染（线上默认形态）");
if (bare) {
  eq({ eps: bare.rlEps, minN: bare.rlMinN, lr: bare.rlLr, suffix: bare.spaceSuffix },
    { eps: 0, minN: 0, lr: 0, suffix: "" },
    "没给 = shell 侧写 0 / 空串（daemon.mjs 那边靠 `> 0 ? … : 默认` 回落 0.15/5/0.2/空）");
}

const onlyEps = render({ RL_EPS: "0.55" });
if (onlyEps) {
  eq({ eps: onlyEps.rlEps, minN: onlyEps.rlMinN, lr: onlyEps.rlLr, suffix: onlyEps.spaceSuffix },
    { eps: 0.55, minN: 0, lr: 0, suffix: "" },
    "只给 RL_EPS 时其余仍是 0（证明不是把默认值全给上了的巧合）");
}

const empty = render({ RL_EPS: "", RL_MIN_N: "", EGO_SPACE_SUFFIX: "" });
if (empty) {
  eq({ eps: empty.rlEps, suffix: empty.spaceSuffix }, { eps: 0, suffix: "" },
    "空串环境变量等于没给（:- 兜底成 0 / \"\"）");
}

// 空格 / 引号必须被 q() 转义掉，否则 $(q) 缺失的那一项会直接把 .mjs 撕开
const tricky = render({ EGO_SPACE_SUFFIX: 'a b"c' });
if (tricky) {
  eq(tricky.spaceSuffix, 'a b"c', "含空格+双引号的取值被 q() 转义后完整到达 cfg");
}

console.log("\n──────────────────────");
if (fails.length) {
  console.log(`✗ ${fails.length} 失败 / ${pass} 通过`);
  for (const f of fails) console.log("   - " + f);
  process.exit(1);
}
console.log(`✓ 全部通过（${pass} 条）`);
