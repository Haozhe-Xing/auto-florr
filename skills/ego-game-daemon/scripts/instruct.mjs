#!/usr/bin/env node
// instruct.mjs —— **玩家 → 决策模型**的指令通道（dsh 对话 ↔ 决策模型的写方向）。
//
// 为什么需要它：挂机一跑就是几小时，决策模型自己在闭环里跑，玩家在外面只能看、
// 插不上手。想说一句"去沙漠刷""别再捡 Rose 了"，以前没有通路 —— 现在有。
//
// 设计取舍
// --------
// · **一条指令一个文件**（`instruct/<id>.json`），不是共写一个 jsonl。
//   玩家随时可能敲 `florr-say`，daemon 每一步都在读 —— 共写一个文件必然撞。
//   一个文件只由一方整写、原子 rename，读写不会撕裂。
//
// · **有 TTL**（默认 3 分钟）。指令是"此刻想让你这么打"，不是永久宪法。
//   忘了撤的指令会一直把模型往一个方向拧，而玩家可能早就改主意了。
//   过期后 daemon 把状态写成 expired 并停注入 —— 行为回到没有指令时。
//
// · **优先级刻意低于保命**。提示词块里写死了让位条款：danger 高时先活下来。
//   玩家说"去沙漠"不该让它在半血的路上硬穿怪堆。
//
// · 纯函数（classify / pick / block）与 I/O（read / write / take）分开：
//   纯函数能脱离环境单测，I/O 只在 daemon 和 CLI 里用。
//
// 用法（CLI）：
//   instruct.mjs say "去沙漠刷"            # 下发
//   instruct.mjs list                      # 看全部（含状态）
//   instruct.mjs status                    # 只看当前生效/待生效
//   instruct.mjs clear                     # 立即撤掉（把生效中的标记为 expired）

import { readdirSync, readFileSync, mkdirSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export const DEFAULT_TTL_MS = 180_000;   // 3 分钟
export const MAX_TEXT = 200;             // 指令上限，长了截断（提示词要留给正事）
const DIR_NAME = "instruct";

/** 与 core.safeName 同规则；这里内联一份，好让本模块能独立单测。 */
export const safeName = (s) => String(s).replace(/[^a-z0-9._-]/gi, "_").slice(0, 60);

/** 指令目录：`<runs>/<game>/instruct/`。 */
export function instructDir(runsDir, game) {
  return join(String(runsDir || ""), safeName(game || "game"), DIR_NAME);
}

/**
 * 找出**正在跑的那个 daemon**的家，而不是"按规则推导出来的那个"。
 *
 * 为什么不能只用 EGO_RUNS_DIR：从仓库里跑脚本时 ego-paths 会解析成仓库自带的
 * `florr-runs/`，但真正在跑的 daemon 是早先装出去的那份，家在
 * `~/.workbuddy/ego-game-runs` —— 两边对不上，指令就会写进一个没人读的目录
 * （实测踩到：下发成功、状态也显示 pending，daemon 永远取不到）。
 *
 * 判据用 daemon 自己的标记 `<runs>/daemon.log.path`：它里面是日志的绝对路径，
 * 日志存在就说明这个 runs 目录是活的。
 */
export function dirnameOf(p) {
  const i = String(p).lastIndexOf("/");
  return i > 0 ? String(p).slice(0, i) : String(p);
}

export function liveRunsDir(explicit, opts = {}) {
  const home = process.env.HOME || "";
  const cands = [
    explicit || process.env.EGO_RUNS_DIR,
    `${home}/.workbuddy/ego-game-runs`,
    opts.repoRuns || "",
  ].filter(Boolean);
  for (const c of cands) {
    try {
      const lp = join(c, "daemon.log.path");
      if (!existsSync(lp)) continue;
      const log = String(readFileSync(lp, "utf8")).trim();
      if (log && existsSync(log)) return dirnameOf(log);
    } catch {
      /* 换下一个候选 */
    }
  }
  return cands[0] || `${home}/.workbuddy/ego-game-runs`;
}

// ---------------------------------------------------------------- 纯函数

/**
 * 一条指令在 now 时刻处于什么状态。
 * @returns {"pending"|"active"|"expired"}  pending = 还没被 daemon 取走
 */
export function classify(rec, now, ttlMs = DEFAULT_TTL_MS) {
  if (!rec || typeof rec !== "object") return "expired";
  if (rec.state === "expired" || rec.state === "cancelled") return "expired";
  // 已被取走 → 看是否过期
  if (rec.deliveredAt) {
    const age = Number(now) - Number(rec.deliveredAt);
    return Number.isFinite(age) && age < Number(ttlMs) ? "active" : "expired";
  }
  // 没被取走 → pending 也有寿命：玩家敲完 daemon 挂了，别让陈旧指令一直排队
  const age = Number(now) - Number(rec.at || 0);
  if (Number.isFinite(age) && age > Number(ttlMs) * 2) return "expired";
  return "pending";
}

/**
 * 从一组指令里挑出"当前该注入的那条"。
 * 生效中的优先（取最新一条），否则取最早排队的那条。
 * @returns {{rec: object|null, kind: "active"|"pending"|null}}
 */
export function pick(list, now, ttlMs = DEFAULT_TTL_MS) {
  const actives = (list || []).filter((r) => classify(r, now, ttlMs) === "active");
  if (actives.length) {
    const newest = actives.reduce((a, b) => (Number(b.deliveredAt) > Number(a.deliveredAt) ? b : a));
    return { rec: newest, kind: "active" };
  }
  const pendings = (list || []).filter((r) => classify(r, now, ttlMs) === "pending");
  if (pendings.length) {
    const oldest = pendings.reduce((a, b) => (Number(b.at) < Number(a.at) ? b : a));
    return { rec: oldest, kind: "pending" };
  }
  return { rec: null, kind: null };
}

/**
 * 把指令变成提示词块。放在 plan **之后**（decide.mjs 里越靠后执行得越坚决）。
 *
 * 让位条款是刻意的：玩家的指令再怎么急，也不能压过保命。真出现"指令让你去沙漠、
 * 但眼前怪堆要你的命"，正确做法是活着绕过去，到了沙漠再执行。
 */
export function block(rec, now, ttlMs = DEFAULT_TTL_MS) {
  if (!rec || classify(rec, now, ttlMs) !== "active") return "";
  const text = String(rec.text || "").trim();
  if (!text) return "";
  const left = Math.max(0, Math.round((Number(ttlMs) - (Number(now) - Number(rec.deliveredAt))) / 1000));
  return [
    "## 玩家指令（本条来自正在看画面的人，不是你自己定的）",
    `- 指令：${text}`,
    `- 剩余生效时间：约 ${left} 秒。过期后这条自动失效，那时按常规打法走。`,
    "- **让位条款（最高优先，别违反）**：如果眼前有明显致命威胁（danger 偏高、",
    "  怪贴脸、血量危险），**先活下来** —— 保命永远排在指令前面，活着才能去执行。",
    "- 这条只决定\"往哪走 / 打什么 / 捡什么\"。**不许**改输出格式，也不许为了执行它",
    "  去点菜单、改配卡、做指令里没说的事。",
    "  指令与画面矛盾时（例如让你去沙漠但画面明显在花园），以画面为准、朝指令方向移动即可。",
  ].join("\n");
}

// ---------------------------------------------------------------- I/O

/** 读目录下全部指令（坏文件跳过，不让一条脏数据搞挂面板）。 */
export function readAll(dir) {
  let names = [];
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    try {
      const rec = JSON.parse(readFileSync(join(dir, n), "utf8"));
      if (rec && typeof rec === "object") out.push(rec);
    } catch {
      /* 跳过读不出/解析不了的 */
    }
  }
  return out.sort((a, b) => Number(a.at || 0) - Number(b.at || 0));
}

/** 原子写一条指令（写临时文件再 rename，避免 daemon 读到半截）。 */
export function writeRec(dir, rec) {
  mkdirSync(dir, { recursive: true });
  const dst = join(dir, `${rec.id}.json`);
  const tmp = `${dst}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(rec, null, 2), "utf8");
  renameSync(tmp, dst);
  return rec;
}

/** 下发一条指令。 */
export function add(dir, text, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const clean = String(text || "").trim().slice(0, MAX_TEXT);
  if (!clean) return null;
  const rec = {
    id: `${now}-${Math.random().toString(36).slice(2, 8)}`,
    at: now,
    text: clean,
    by: opts.by || "human",
    state: "pending",
    deliveredAt: null,
    ttlMs: Number(opts.ttlMs) || DEFAULT_TTL_MS,
  };
  return writeRec(dir, rec);
}

/**
 * daemon 每步调用：取出当前该注入的指令，顺带推进状态机。
 *
 *  · 排队中的 → 标记 deliveredAt，返回 kind:"activated"（daemon 据此发事件回执）
 *  · 生效中的 → 原样返回 kind:"active"
 *  · 刚过期的 → 标记 expired，返回 kind:"expired"（让 daemon 发一次事件，之后不再注入）
 * @returns {{rec: object|null, kind: "activated"|"active"|"expired"|null}}
 */
export function take(dir, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const list = readAll(dir);
  const { rec } = pick(list, now, opts.ttlMs || DEFAULT_TTL_MS);
  if (!rec) {
    // 没有可注入的，但可能有刚过期的要收尾 —— 只收尾最近一条，避免刷屏
    const dead = list.filter((r) => r.state !== "expired" && r.state !== "cancelled" && classify(r, now, opts.ttlMs || DEFAULT_TTL_MS) === "expired");
    if (dead.length) {
      const last = dead[dead.length - 1];
      writeRec(dir, { ...last, state: "expired", expiredAt: now });
      return { rec: { ...last, state: "expired" }, kind: "expired" };
    }
    return { rec: null, kind: null };
  }
  if (rec.state === "pending" || !rec.deliveredAt) {
    const next = { ...rec, state: "active", deliveredAt: now };
    writeRec(dir, next);
    return { rec: next, kind: "activated" };
  }
  return { rec, kind: "active" };
}

/** 立即撤掉：把所有还没失效的指令标记为 cancelled。 */
export function clear(dir, opts = {}) {
  const now = Number(opts.now) || Date.now();
  let n = 0;
  for (const rec of readAll(dir)) {
    if (rec.state === "expired" || rec.state === "cancelled") continue;
    writeRec(dir, { ...rec, state: "cancelled", expiredAt: now });
    n += 1;
  }
  return n;
}

/** 给面板 / CLI 看的当前状态。 */
export function status(dir, opts = {}) {
  const now = Number(opts.now) || Date.now();
  const ttl = Number(opts.ttlMs) || DEFAULT_TTL_MS;
  const list = readAll(dir);
  const { rec } = pick(list, now, ttl);
  if (!rec) return { state: "none", rec: null };
  const st = classify(rec, now, ttl);
  return {
    state: st,
    rec,
    leftMs: rec.deliveredAt ? Math.max(0, ttl - (now - Number(rec.deliveredAt))) : null,
  };
}

// ---------------------------------------------------------------- CLI

function cli() {
  const args = process.argv.slice(2);
  // `--list` / `--clear` 这类带前缀的写法也要认：不剥掉前缀就会掉进默认分支，
  // 变成"打印状态" —— 于是用户以为撤掉了，其实没撤（实测踩到）。
  const cmd = String(args[0] || "status").replace(/^--/, "");
  // ⚠️ 必须解析到**正在跑的那个 daemon**的家，不能只信 EGO_RUNS_DIR：
  // 从仓库里跑时它会被解析成仓库自带的 florr-runs/，而真跑着的 daemon 在
  // ~/.workbuddy/ego-game-runs —— 写错目录 = 指令永远送不到（实测踩过）。
  const runs = liveRunsDir();
  const game = process.env.EGO_GAME || args.find((a) => a.startsWith("--game="))?.slice(7) || "florr.io";
  const dir = instructDir(runs, game);

  const fmt = (s) => {
    if (s.state === "none") return "当前没有生效的指令。";
    const r = s.rec;
    const left = s.leftMs === null ? "（还没被 daemon 取走）" : `（还剩 ${Math.round(s.leftMs / 1000)} 秒）`;
    const mark = s.state === "active" ? "✅ 已生效" : s.state === "pending" ? "⏳ 等待 daemon 取走" : "⌛ 已失效";
    return `${mark}${left}\n  ${r.text}`;
  };

  if (cmd === "say") {
    const text = args.slice(1).join(" ").trim();
    if (!text) {
      console.error("用法: instruct.mjs say \"要它做什么\"");
      process.exit(2);
    }
    const rec = add(dir, text);
    console.log(`已下发 → ${dir}`);
    console.log(`  ${rec.text}`);
    console.log("  daemon 下一步会取走并注入决策提示词（一般几秒内）。面板上能看到回执。");
    return;
  }
  if (cmd === "list") {
    const list = readAll(dir);
    if (!list.length) {
      console.log("（还没有下发过指令）");
      return;
    }
    for (const r of list.slice(-20)) {
      const st = classify(r, Date.now(), r.ttlMs || DEFAULT_TTL_MS);
      console.log(`  [${st}] ${new Date(r.at).toLocaleTimeString()}  ${r.text.slice(0, 80)}`);
    }
    return;
  }
  if (cmd === "clear") {
    const n = clear(dir);
    console.log(n ? `已撤掉 ${n} 条指令。` : "本来就没有生效中的指令。");
    return;
  }
  console.log(fmt(status(dir)));
}

// ⚠️ 判据必须是**等于**而不是 endsWith：`test-instruct.mjs` 也以 `instruct.mjs`
// 结尾，用 endsWith 会在被测试 import 时把 CLI 跑一遍（实测踩过）。
if (process.argv[1] && process.argv[1].split("/").pop() === "instruct.mjs") cli();
