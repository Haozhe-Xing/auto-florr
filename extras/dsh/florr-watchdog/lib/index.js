// dsh-florr-watchdog — dsh（DeepSeek Harness）插件：挂机的进程级看门狗。
//
// 它补的是那一块**没人管**的事：整个挂机（autopilot）死了以后**拉起来**。
//   · florr-doctor（dsh skill）只管"每轮体检 / 会诊行为退化"，不管进程；
//   · dsh-self-heal.sh（launchd）只管 dsh 本体，不管 florr；
//   · florr-autoplay 的脚本里没有 watchdog 角色。
// 之前这一步是 **WorkBuddy 的每小时自动化**在做 —— 按用户决议"运行期功能写成 dsh 插件、
// 项目要能脱离 WorkBuddy 运行"，这块搬到 dsh 侧来（用户 2026-10 拍板：rsi-selfrun-watch
// 必须用 dsh，不再依赖 WorkBuddy）。
//
// 设计约束：只用 Node 内置能力（child_process / fs / os / path），**不 import 任何 WorkBuddy 的脚本或包**，
// 也**不再保留任何 ~/.workbuddy 侧兜底路径**——迁移已完成，留着只会让看门狗误判旧的 WorkBuddy
// 运行目录为可拉起目标。唯一的外部路径是"拉起哪个脚本"，只认 dsh 侧（见 resolveAutopilot）。
// 默认看护 **RSI 路**（~/.dsh/florr-runs-rsi）：基线 lane（~/.dsh/florr-runs）已被 DISABLED+STOP
// 双锁，按"只跑 rsi"约束，看门狗永远只应看护 RSI 路（见 resolveRunsDir）。
//
// 判活（照搬那条被实战验证过的口径，且能容忍**过期的 pid 文件**）：
//   autopilot.pid / daemon.pid 任一存活  → 健康，绝不重复拉起（不跟 autopilot 自己的卡死处理抢）
//   或 最新 daemon-*.log 在 staleSec 内被改写 → 也健康（pid 文件常常是旧的/错的，日志才是实况）
//   只有「两个 pid 都死」且「日志超过 staleSec 没动」且「没有 STOP 标记」→ 才拉起
//
// 状态/日志：~/.dsh/dsh-florr-watchdog/（status.json + run.log，ASCII 标记便于 grep）

import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const TAG = "[dsh-florr-watchdog]";
const VERSION = "1.2.0"; // 升版时改这里 —— 启动日志里有它，用来确认新代码真的被加载了

const DEFAULTS = {
  enabled: true,
  game: "florr.io",
  intervalMinutes: 5,      // 巡检间隔
  staleSec: 420,           // 最新日志超过这么久没动 → 视为不健康
  initialDelaySec: 60,     // dsh 启动后首次巡检延迟
  cooldownSec: 600,        // 两次拉起之间的最短间隔（防抖动）
  totalMinutes: 999999,    // 拉起时给 autopilot 的总时长（自运行 = 近乎无限；崩溃重拉交给看门狗自己）
  // 拉起时附带的参数 —— 必须和 rsi-selfrun.sh 的 RSI 配置**逐字一致**，否则会静默降级
  // （例如丢掉 --region-classify / --ui-probe 这种 RSI 本体开关）。autopilot.sh 对未知开关
  // 直接 exit 2，所以这里只传它认的。
  extraArgs: ["--round", "60", "--loadout", "off", "--talents", "on", "--petal-stats", "off",
              "--bag-inventory", "on", "--reflect", "on", "--afk", "on", "--hud", "on",
              "--region-classify", "on", "--region-provider", "local-region",
              "--doctor", "on", "--ui-probe", "on", "--ui-probe-keys", "obs,stance,field"],
  runsDir: "",             // 空 = 自动解析
  autopilotScript: "",     // 空 = 自动解析
  // —— 凭据注入 ——
  // autopilot.sh / daemon.sh 硬性要求环境里有 LOCAL_API_KEY（VLM 网关），否则 exit 2。
  // dsh 通常由 launchd 拉起，其 EnvironmentVariables 只有 HOME/PATH，**不含** key；
  // 所以看门狗必须自己把 key 找出来注入给子进程，否则"拉起来"等于"立刻崩"。
  env: {},                 // 显式注入（最高优先级）
  zshrcPath: "",           // 空 = ~/.zshrc（本项目既有约定：tools/start_autopilot.py 也从这里读）
  envFile: "",             // 空 = ~/.dsh/florr-watchdog.env（可选的 KEY=VALUE 文件）
  keyVar: "LOCAL_API_KEY", // 必需的那个变量名
};

const stateDir = () => path.join(os.homedir(), ".dsh", "dsh-florr-watchdog");

/**
 * 运行目录（pid 文件、daemon-*.log、STOP 都在这里）。
 *   1) 显式配置；2) EGO_RUNS_DIR；3) 否则默认 **RSI 路** `~/.dsh/florr-runs-rsi`。
 * 基线 lane（~/.dsh/florr-runs）已被 DISABLED+STOP 双锁，按"只跑 rsi"约束不再看护它。
 * 彻底去掉 `~/.workbuddy/ego-game-runs` 回退——那是迁移前 WorkBuddy 时代的产物，留着会让
 * 看门狗误判旧的 WorkBuddy 运行目录为可拉起目标（且那个目录现在本机仍存在，等于默认指错路）。
 */
async function resolveRunsDir(cfg) {
  if (cfg.runsDir) return cfg.runsDir;
  if (process.env.EGO_RUNS_DIR) return process.env.EGO_RUNS_DIR;
  return path.join(os.homedir(), ".dsh", "florr-runs-rsi");
}

/** 拉起哪个 autopilot：只认 dsh 侧 skill（不再保留 WorkBuddy 侧兜底）。 */
async function resolveAutopilot(cfg) {
  if (cfg.autopilotScript) return cfg.autopilotScript;
  const cands = [
    path.join(os.homedir(), ".dsh", "skills", "florr-autoplay", "scripts", "autopilot.sh"),
  ];
  for (const c of cands) {
    try {
      await fs.access(c);
      return c;
    } catch {
      /* 试下一个 */
    }
  }
  return null;
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === "EPERM"; // 存在但无权限 = 活着
  }
}

async function readPid(p) {
  try {
    const n = Number((await fs.readFile(p, "utf8")).trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

async function newestLogMtime(dir) {
  try {
    let best = 0;
    for (const f of await fs.readdir(dir)) {
      if (!/^daemon-.*\.log$/.test(f)) continue;
      const st = await fs.stat(path.join(dir, f)).catch(() => null);
      if (st && st.mtimeMs > best) best = st.mtimeMs;
    }
    return best;
  } catch {
    return 0;
  }
}

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/** 从 `KEY=VALUE` / `export KEY=VALUE` 文本里抓一个变量（去引号，忽略注释行）。 */
function grabVar(text, name) {
  const re = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=\\s*(.*)$`, "m");
  const m = re.exec(String(text || ""));
  if (!m) return null;
  let v = m[1].trim();
  // 去掉包裹引号；顺带砍掉行尾注释
  v = v.replace(/\s+#.*$/, "").trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1);
  }
  return v || null;
}

async function readText(p) {
  try {
    return await fs.readFile(p, "utf8");
  } catch {
    return "";
  }
}

/**
 * 组装子进程要用的环境。
 * 优先级（先命中先用）：显式 config.env → 当前 process.env → ~/.zshrc → envFile。
 * 返回 { env, key, source }；key 为空表示"拉起来也会立刻 exit 2"，调用方应拒绝拉起。
 */
async function resolveSpawnEnv(cfg) {
  const name = cfg.keyVar || "LOCAL_API_KEY";
  const env = { ...process.env };
  const sources = [];

  for (const [k, v] of Object.entries(cfg.env || {})) {
    if (v != null) { env[k] = String(v); sources.push(`config.env:${k}`); }
  }

  if (env[name]) {
    sources.push("process.env");
  } else {
    // 2) ~/.zshrc —— 本项目既有约定（tools/start_autopilot.py 也从这里读）
    const zsh = cfg.zshrcPath || path.join(os.homedir(), ".zshrc");
    const v1 = grabVar(await readText(zsh), name);
    if (v1) { env[name] = v1; sources.push(`zshrc(${path.basename(zsh)})`); }
  }

  if (!env[name]) {
    // 3) 可选的 KEY=VALUE 文件
    const ef = cfg.envFile || path.join(os.homedir(), ".dsh", "florr-watchdog.env");
    const txt = await readText(ef);
    for (const line of String(txt).split("\n")) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const mm = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(t);
      if (!mm) continue;
      let val = mm[2].trim().replace(/\s+#.*$/, "").trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
      if (val && !env[mm[1]]) { env[mm[1]] = val; sources.push(`envFile:${mm[1]}`); }
    }
  }

  return { env, key: env[name] || "", source: sources.join(",") || "none" };
}

/** 只露头尾，绝不整串落日志。 */
function mask(v) {
  const s = String(v || "");
  if (!s) return "(empty)";
  if (s.length <= 10) return "***";
  return `${s.slice(0, 5)}…${s.slice(-3)}(len=${s.length})`;
}

/**
 * 进程表才是实况 —— pid 文件可能过期/根本没被写过。
 * 只用 pgrep（本机可用）；失败就返回 0，让调用方退回 pid/日志判据。
 */
function countProcs(pattern) {
  return new Promise((resolve) => {
    try {
      execFile("pgrep", ["-f", pattern], { timeout: 5000 }, (err, stdout) => {
        if (err && !stdout) return resolve(0);
        const n = String(stdout || "").split("\n").map((s) => s.trim()).filter(Boolean).length;
        resolve(n);
      });
    } catch {
      resolve(0);
    }
  });
}

async function readState() {
  try {
    return JSON.parse(await fs.readFile(path.join(stateDir(), "status.json"), "utf8"));
  } catch {
    return { checks: 0 };
  }
}

async function writeState(st) {
  try {
    await fs.mkdir(stateDir(), { recursive: true });
    await fs.writeFile(path.join(stateDir(), "status.json"), JSON.stringify(st, null, 2) + "\n");
  } catch {
    /* 状态写不了不影响主流程 */
  }
}

async function logLine(ctx, line) {
  try {
    ctx.logger?.info?.(`${TAG} ${line}`);
  } catch {
    /* 日志不可用就只写文件 */
  }
  try {
    await fs.mkdir(stateDir(), { recursive: true });
    await fs.appendFile(path.join(stateDir(), "run.log"), `${new Date().toISOString()} ${line}\n`);
  } catch {
    /* 同上 */
  }
}

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...config };
  if (!cfg.enabled) {
    ctx.logger?.info?.(`${TAG} disabled by config`);
    return;
  }

  let busy = false;

  async function check(trigger) {
    if (busy) return;
    busy = true;
    try {
      const runs = await resolveRunsDir(cfg);
      const st = await readState();
      const now = Date.now();

      if (await exists(path.join(runs, "STOP"))) {
        await logLine(ctx, `check trigger=${trigger} -> stopped-by-marker (STOP 在，不拉起)`);
        await writeState({ ...st, checks: (st.checks || 0) + 1, lastCheckAt: new Date().toISOString(),
                           lastResult: "stopped-by-marker" });
        return;
      }

      const apPid = await readPid(path.join(runs, "autopilot.pid"));
      const dPid = await readPid(path.join(runs, "daemon.pid"));
      const aliveAp = pidAlive(apPid);
      const aliveD = pidAlive(dPid);
      // 进程表扫描：pid 文件不可信（实测 autopilot.pid 里写着早已死掉的 96303，
      // 而真正在跑的是另一个 pid）。少了这一条就会重复拉起 → 两个 autopilot
      // 驱动同一个页面、互相关闭对方会话 → "起来即崩"的风暴。
      const nAp = await countProcs("autopilot[.]sh");
      const nD = await countProcs("daemon[.]sh");
      const procAlive = nAp > 0 || nD > 0;
      const mtime = await newestLogMtime(runs);
      const ageSec = mtime ? Math.round((now - mtime) / 1000) : Infinity;

      // 任一 pid 活着，或进程表里有，或日志还新鲜 → 健康（不跟 autopilot 自己的卡死处理抢）
      if (aliveAp || aliveD || procAlive || ageSec <= cfg.staleSec) {
        const why = aliveAp || aliveD
          ? `pid alive (autopilot=${apPid}:${aliveAp}, daemon=${dPid}:${aliveD})`
          : procAlive
            ? `process alive via pgrep (autopilot=${nAp}, daemon=${nD})`
            : `log fresh (${ageSec}s)`;
        await logLine(ctx, `check trigger=${trigger} -> healthy (${why})`);
        await writeState({ ...st, checks: (st.checks || 0) + 1, lastCheckAt: new Date().toISOString(),
                           lastResult: "healthy", detail: why, logAgeSec: ageSec,
                           autopilotPid: apPid, daemonPid: dPid, procs: { autopilot: nAp, daemon: nD } });
        return;
      }

      // 不健康 —— 但先看冷却，别抖
      const last = st.lastLaunchAt ? Date.parse(st.lastLaunchAt) : 0;
      const sinceLast = last ? Math.round((now - last) / 1000) : Infinity;
      if (sinceLast < cfg.cooldownSec) {
        await logLine(ctx, `check trigger=${trigger} -> unhealthy but cooling down (${sinceLast}s < ${cfg.cooldownSec}s)`);
        await writeState({ ...st, checks: (st.checks || 0) + 1, lastCheckAt: new Date().toISOString(),
                           lastResult: "unhealthy-cooldown", logAgeSec: ageSec,
                           autopilotPid: apPid, daemonPid: dPid });
        return;
      }

      const script = await resolveAutopilot(cfg);
      if (!script) {
        await logLine(ctx, "unhealthy but no autopilot.sh found (dsh 侧 skill 路径下没有)");
        await writeState({ ...st, checks: (st.checks || 0) + 1, lastCheckAt: new Date().toISOString(),
                           lastResult: "unhealthy-no-script", logAgeSec: ageSec });
        return;
      }

      // ⚠️ 没有网关 key 就**不要拉** —— autopilot.sh 会在第 75 行 exit 2，
      //    拉了等于每 5 分钟制造一次"起来即崩"，白烧冷却还刷日志。
      const { env: spawnEnv, key, source } = await resolveSpawnEnv(cfg);
      if (!key) {
        await logLine(ctx, `unhealthy (logAge=${ageSec}s) -> NOT launching: ${cfg.keyVar} 缺失`
          + `（已找 config.env / process.env / ~/.zshrc / envFile）。autopilot.sh 会立刻 exit 2。`
          + ` 修法：在 ~/.zshrc 里 export ${cfg.keyVar}=… ，或在本条目 config.env 里给。`);
        await writeState({ ...st, checks: (st.checks || 0) + 1, lastCheckAt: new Date().toISOString(),
                           lastResult: "unhealthy-no-credentials", logAgeSec: ageSec,
                           credentialSource: source });
        return;
      }

      const args = [script, cfg.game, "--total", String(cfg.totalMinutes), ...cfg.extraArgs];
      const child = spawn("bash", args, {
        cwd: path.dirname(script),
        detached: true,          // 脱离 dsh 进程组：dsh 重启也不带走它
        stdio: "ignore",
        env: spawnEnv,
      });
      child.unref();
      await logLine(ctx, `unhealthy (logAge=${ageSec}s) -> LAUNCHED pid=${child.pid} script=${script}`
        + ` cred=${cfg.keyVar}:${mask(key)} via ${source}`);
      await writeState({ ...st, checks: (st.checks || 0) + 1, lastCheckAt: new Date().toISOString(),
                         lastResult: "launched", launchedPid: child.pid, script,
                         credentialSource: source, lastLaunchAt: new Date().toISOString(), logAgeSec: ageSec });
    } catch (e) {
      await logLine(ctx, `check failed ${String(e?.message || e)}`);
    } finally {
      busy = false;
    }
  }

  const firstMs = Math.max(0, Number(cfg.initialDelaySec) || 0) * 1000;
  const everyMs = Math.max(60_000, (Number(cfg.intervalMinutes) || 5) * 60_000);

  ctx.logger?.info?.(`${TAG} v${VERSION} active game=${cfg.game} every=${Math.round(everyMs / 60000)}m stale=${cfg.staleSec}s`);

  // 启动时先自曝"凭据从哪来"——这是最容易在无人值守时静默坏掉的一环。
  void (async () => {
    try {
      const { key, source } = await resolveSpawnEnv(cfg);
      await logLine(ctx, `start v${VERSION} — credentials ` + (key
        ? `ok ${cfg.keyVar}:${mask(key)} via ${source}`
        : `MISSING ${cfg.keyVar} (checked config.env/process.env/~/.zshrc/envFile) `
          + `—— 将拒绝拉起（autopilot.sh 会 exit 2）`));
    } catch (e) {
      await logLine(ctx, `credentials probe failed ${String(e?.message || e)}`);
    }
  })();

  const bootTimer = setTimeout(() => void check("boot"), firstMs);
  bootTimer.unref?.();
  const timer = setInterval(() => void check("interval"), everyMs);
  timer.unref?.();

  ctx.effect(() => () => {
    clearTimeout(bootTimer);
    clearInterval(timer);
  }, "dsh-florr-watchdog: clear watchdog timers");
}

export const name = "dsh-florr-watchdog";
