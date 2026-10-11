// ego-game-daemon / knowledge.mjs —— 知识体系：**自己的实战经验** + 外部攻略。
//
// 为什么要有这个东西
// ------------------
// 原来只有 games.json 里一条**手写的静态 policy**（"第一优先级是活着"那一段）。
// 它对所有局面说同样的话，问题是它不知道**你**的情况：
//   · 你现在几级？攻略说"远离蚂蚁"，但你 5 级时蚂蚁根本不构成威胁，3 级时才是头号死因；
//   · 你用什么花瓣？同样的走位，花瓣不同，能打和不能打完全不一样；
//   · 你到底多久升一级？不知道基线，就没法判断"现在是不是卡住了、该换策略了"。
// 这些只有打出来的数据才有。所以这里把每一局的实战记录存下来、聚合出可执行的结论，
// 再和外部攻略一起注进每步决策的提示词里。
//
// 两个数据源，优先级不同（实测经验 > 外部攻略 > 静态 policy）：
//   ① 经验库 experience.jsonl —— 自己打出来的。append-only，每死一条命写一条，不会算错。
//   ② 攻略库 guides/*.md      —— 从网上找的。给人看的，只作补充，冲突时以实测为准。
//
// 存哪儿
// ------
//   ~/.ego-game/runs/<game>/experience.jsonl
//   ~/.ego-game/runs/<game>/guides/*.md
// 和 runs/stats 放一起，删了只是"忘掉经验"，不影响游戏定义。

import os from "node:os";
import fsp from "node:fs/promises";
import path from "node:path";
import { strategyEffectiveness, describeEffectiveness } from "./strategy.mjs";

const RUNS = process.env.EGO_RUNS_DIR || path.join(os.homedir(), ".ego-game", "runs");

export const gameDir = (game) => path.join(RUNS, String(game));
export const expPath = (game) => path.join(gameDir(game), "experience.jsonl");
export const guideDir = (game) => path.join(gameDir(game), "guides");
// "踩过的坑"单独存一个文件：experience.jsonl 是"战果"口径（summarize/prune 都按命来算），
// 混进去会被 prune 的 2000 条上限挤掉，也会让 summarize 的统计口径变脏。
export const mistakePath = (game) => path.join(gameDir(game), "mistakes.jsonl");

async function ensureDir(p) {
  await fsp.mkdir(p, { recursive: true });
}

// ---------------------------------------------------------------- 写：经验记录

/** 追加一条记录。写失败不能影响主循环，所以内部吞掉异常。 */
async function append(game, rec) {
  try {
    await ensureDir(gameDir(game));
    await fsp.appendFile(expPath(game), JSON.stringify(rec) + "\n");
    return true;
  } catch {
    return false;
  }
}

/**
 * 记一条命。
 * @param {number|null} cause     死因；null 表示这条命活到了收尾（时间到/被叫停）
 * @param {number|null} level     死亡（或收尾）时的等级
 * @param {number|null} levelStart 本条命开始时的等级 —— 升级速度的分母
 * @param {number} livedMs        本条命存活时长（**从上次复活算起**，不是从本局开始）
 * @param {string|null} strategy  这条命期间用的打法（farm/explore/cautious/rebuild）。
 *   记下来是为了**评估哪种打法真的更有效** —— 否则策略切换就只是我拍脑袋定的规则，
 *   永远没法从实战里纠正。聚合见 strategy.mjs 的 strategyEffectiveness()。
 */
export function recordLife(game, { runId, cause, level, levelStart, livedMs, survived = false, strategy = null } = {}) {
  return append(game, {
    kind: "life",
    ts: new Date().toISOString(),
    runId: runId ?? null,
    cause: cause ?? null,
    survived: !!survived || cause == null,
    level: Number.isFinite(level) ? level : null,
    levelStart: Number.isFinite(levelStart) ? levelStart : null,
    livedMs: Number.isFinite(livedMs) ? Math.max(0, Math.round(livedMs)) : null,
    strategy: strategy || null,
  });
}

/** 记一次升级。from→to 的耗时就是"升级速度"的原始样本。 */
export function recordLevelUp(game, { runId, from, to, lifeMs } = {}) {
  return append(game, {
    kind: "levelup",
    ts: new Date().toISOString(),
    runId: runId ?? null,
    from: Number.isFinite(from) ? from : null,
    to: Number.isFinite(to) ? to : null,
    lifeMs: Number.isFinite(lifeMs) ? Math.max(0, Math.round(lifeMs)) : null,
  });
}

/** 记一条人工/外部结论（比如从攻略里摘的一句）。 */
export function recordNote(game, text, source = "manual") {
  return append(game, {
    kind: "note", ts: new Date().toISOString(), text: String(text).slice(0, 400), source,
  });
}

/** 只保留最近 max 条，防止经验库无限膨胀（读的时候还是要全量聚合）。 */
export async function prune(game, max = 2000) {
  try {
    const rows = await loadRecords(game);
    if (rows.length <= max) return 0;
    const keep = rows.slice(-max);
    await fsp.writeFile(expPath(game), keep.map((r) => JSON.stringify(r)).join("\n") + "\n");
    return rows.length - keep.length;
  } catch {
    return 0;
  }
}

export async function loadRecords(game) {
  try {
    const txt = await fsp.readFile(expPath(game), "utf8");
    const out = [];
    for (const line of txt.split("\n")) {
      const s = line.trim();
      if (!s) continue;
      try { out.push(JSON.parse(s)); } catch { /* 半行/坏行直接跳过，不能因为一行坏掉丢掉全部经验 */ }
    }
    return out;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------- 聚合（纯函数，可单测）

const median = (xs) => {
  if (!xs.length) return null;
  const a = [...xs].sort((x, y) => x - y);
  const h = Math.floor(a.length / 2);
  return a.length % 2 ? a[h] : Math.round((a[h - 1] + a[h]) / 2);
};
const avg = (xs) => (xs.length ? Math.round(xs.reduce((s, x) => s + x, 0) / xs.length) : null);

/**
 * 把原始记录聚合成策略需要的几个量。
 * 全部是纯函数，不碰文件系统 —— 这段是"策略怎么算"的核心，必须能脱离浏览器和真实数据单测。
 */
export function summarize(records = []) {
  const lives = records.filter((r) => r.kind === "life");
  const ups = records.filter((r) => r.kind === "levelup");

  const lived = lives.map((r) => r.livedMs).filter(Number.isFinite);
  const died = lives.filter((r) => !r.survived);
  // 注意"存活时长"有两种口径，混在一起算会骗自己：
  //   ① 全部命：活到收尾的那几条是被"时间到"截断的（右删失），不是真的只活了这么久，
  //      它们会把中位数往上拉（实测合成数据里 12 条命的中位数被拉到整轮时长 240s）。
  //   ② 只看死掉的命：这才是"你在死之前能撑多久"，是真正要突破的那条线。
  // 两个都算出来，让上层按场景选。
  const diedLived = died.map((r) => r.livedMs).filter(Number.isFinite);

  // 死因分布
  const causeCount = {};
  for (const r of died) {
    const c = r.cause || "未知";
    causeCount[c] = (causeCount[c] || 0) + 1;
  }

  // **按等级段**看死因 —— 这是最有用的那一维：3 级死于蚂蚁，跟 8 级死于蚂蚁，
  // 是两件完全不同的事，混在一起算平均会得出没用的结论。
  const byLevel = {};
  for (const r of died) {
    const lv = Number.isFinite(r.level) ? r.level : null;
    const band = lv == null ? "未知" : `Lv${lv}`;
    byLevel[band] = byLevel[band] || {};
    const c = r.cause || "未知";
    byLevel[band][c] = (byLevel[band][c] || 0) + 1;
  }

  // 升级耗时：按"升到几级"归组。to=3 表示"升到 3 级花了多久"。
  const upByTo = {};
  for (const r of ups) {
    if (!Number.isFinite(r.to) || !Number.isFinite(r.lifeMs)) continue;
    (upByTo[r.to] = upByTo[r.to] || []).push(r.lifeMs);
  }
  const levelSpeed = {};
  for (const [to, arr] of Object.entries(upByTo)) {
    levelSpeed[to] = { n: arr.length, medianMs: median(arr), avgMs: avg(arr) };
  }

  // 每条命能升几级（存活 + 升级的综合效率）
  const levelGain = lives
    .filter((r) => Number.isFinite(r.level) && Number.isFinite(r.levelStart))
    .map((r) => r.level - r.levelStart)
    .filter((d) => d >= 0);

  return {
    lives: lives.length,
    survived: lives.length - died.length,
    deaths: died.length,
    medianLivedMs: median(lived),
    avgLivedMs: avg(lived),
    medianDiedMs: median(diedLived),
    avgDiedMs: avg(diedLived),
    causeCount,
    byLevel,
    levelSpeed,
    avgLevelGain: lives.length ? Number((levelGain.reduce((s, x) => s + x, 0) / Math.max(1, lives.length)).toFixed(2)) : null,
    topCause: Object.entries(causeCount).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
  };
}

const mmss = (ms) => {
  if (!Number.isFinite(ms)) return "?";
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
};

/**
 * 把聚合结果变成**可以直接写进提示词的中文结论**。
 *
 * 两条硬规矩：
 *  1. **样本不够就不说**。只打了两条命就断言"Lv3 必死于蚂蚁"会把策略带偏。
 *     所以每条结论都带样本量，且低于阈值直接不输出。
 *  2. **只说能指导行动的话**。"死因分布均衡"这种没有信息量的结论不要写。
 */
export function deriveLessons(summary, opts = {}) {
  const minLives = opts.minLives ?? 3;
  const minDeaths = opts.minDeaths ?? 2;
  const out = [];
  if (!summary || summary.lives < minLives) {
    return [{ text: `实战样本还太少（${summary?.lives ?? 0} 条命，至少 ${minLives} 条才敢下结论），先按通用策略打`, confidence: "low" }];
  }

  // 存活基线：优先说"死之前能撑多久"（可突破的那条线），并补上"含苟活到收尾"的口径
  if (summary.medianDiedMs != null && summary.deaths >= minDeaths) {
    let t = `你在死之前通常只能撑 ${mmss(summary.medianDiedMs)}（${summary.deaths} 次死亡的中位数）—— 这是当前最该突破的一条线`;
    if (summary.medianLivedMs != null && summary.medianLivedMs > summary.medianDiedMs * 1.5) {
      t += `；算上活到收尾的那些能到 ${mmss(summary.medianLivedMs)}，说明只要不犯致命错误就能站住`;
    }
    out.push({ text: t, confidence: "high" });
  } else if (summary.medianLivedMs != null) {
    out.push({
      text: `你每条命通常能活 ${mmss(summary.medianLivedMs)}（${summary.lives} 条命的中位数）`,
      confidence: "medium",
    });
  }

  // 头号威胁（占比过半才值得单独强调）
  const total = summary.deaths || 0;
  if (summary.topCause && total >= minDeaths) {
    const n = summary.causeCount[summary.topCause];
    const pct = Math.round((n / total) * 100);
    if (pct >= 50) {
      out.push({
        text: `头号威胁是「${summary.topCause}」：${total} 次死亡里占 ${n} 次（${pct}%），看到它优先规避`,
        confidence: "high",
      });
    }
  }

  // 按等级段的最致命敌人
  for (const [band, causes] of Object.entries(summary.byLevel)) {
    const entries = Object.entries(causes).sort((a, b) => b[1] - a[1]);
    if (!entries.length || band === "未知") continue;
    const [cause, n] = entries[0];
    const seg = Object.values(causes).reduce((s, x) => s + x, 0);
    if (seg >= minDeaths) {
      out.push({ text: `在 ${band} 阶段最容易被「${cause}」杀死（${seg} 次里占 ${n} 次）`, confidence: "medium" });
    }
  }

  // 升级速度：给出"升到几级通常要多久"，用来判断卡住
  const speeds = Object.entries(summary.levelSpeed)
    .filter(([, v]) => v.n >= 2)
    .sort((a, b) => Number(a[0]) - Number(b[0]));
  for (const [to, v] of speeds.slice(-3)) {
    out.push({
      text: `升到 ${to} 级通常要 ${mmss(v.medianMs)}（${v.n} 次样本）；明显超过这个时间说明当前打法效率低，该换区域或换目标`,
      confidence: "medium",
    });
  }

  if (summary.avgLevelGain != null && summary.lives >= minLives) {
    out.push({ text: `平均每条命净升 ${summary.avgLevelGain} 级`, confidence: "medium" });
  }

  return out;
}

// ---------------------------------------------------------------- 攻略库

/** 加一份攻略。source 记来源（URL 或"人工"），便于日后核对可信度。 */
export async function addGuide(game, { title, source = "manual", text } = {}) {
  const dir = guideDir(game);
  await ensureDir(dir);
  const safe = String(title || "guide").replace(/[^\p{L}\p{N}._-]/gu, "_").slice(0, 60);
  const file = path.join(dir, `${Date.now()}-${safe}.md`);
  const body = `---\ntitle: ${title || safe}\nsource: ${source}\naddedAt: ${new Date().toISOString()}\n---\n\n${String(text || "").trim()}\n`;
  await fsp.writeFile(file, body);
  return file;
}

export async function listGuides(game) {
  try {
    const files = (await fsp.readdir(guideDir(game))).filter((f) => f.endsWith(".md")).sort();
    const out = [];
    for (const f of files) {
      const raw = await fsp.readFile(path.join(guideDir(game), f), "utf8");
      const m = raw.match(/^---\n([\s\S]*?)\n---\n?/);
      const fm = m ? m[1] : "";
      out.push({
        file: f,
        title: (fm.match(/^title:\s*(.+)$/m)?.[1] || f).trim(),
        source: (fm.match(/^source:\s*(.+)$/m)?.[1] || "").trim(),
        body: (m ? raw.slice(m[0].length) : raw).trim(),
      });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 按关键词给攻略打分（纯函数）。
 * 用**字符二元组**而不是按词切：中文没有空格，按词切会全军覆没。
 * 打分 = 命中关键词的条目数 + 正文里出现关键词的次数（取对数，避免长文靠堆词霸榜）。
 */
export function scoreGuides(guides = [], keywords = []) {
  const kw = keywords.filter(Boolean).map((k) => String(k).toLowerCase());
  return guides
    .map((g) => {
      const hay = `${g.title}\n${g.body}`.toLowerCase();
      let hits = 0;
      let count = 0;
      for (const k of kw) {
        if (!k) continue;
        if (hay.includes(k)) hits += 1;
        count += hay.split(k).length - 1;
      }
      return { ...g, hits, count, score: hits * 10 + Math.log1p(count) };
    })
    .sort((a, b) => b.score - a.score || a.file.localeCompare(b.file));
}

/** 关键词：游戏名 + 注册表里提到的敌人/功能名，用来挑"和当前游戏最相关"的攻略。 */
export function keywordsFor(game, def) {
  const bag = new Set([String(game)]);
  const push = (s) => {
    const t = String(s || "").trim();
    if (t && t.length <= 12) bag.add(t);
  };
  const raw = JSON.stringify(def || {});
  for (const m of raw.matchAll(/[\p{Script=Han}]{2,6}/gu)) push(m[0]);
  // 只留真正有辨识度的：太长（句子）或太泛（如 "游戏"）的丢掉
  const stop = new Set(["游戏", "画面", "角色", "中心", "屏幕", "实测", "按钮", "坐标", "自动", "当前", "不要", "可以"]);
  return [...bag].filter((k) => !stop.has(k)).slice(0, 40);
}

// ---------------------------------------------------------------- 避坑记忆（避免重复试错）
//
// 为什么单开一层
// --------------
// 上面那套只记"战果"（活多久、死于谁），**记不住"我试过什么、失败了"**。于是每一轮
// 都从零开始踩同样的坑，最典型的三类：
//   ① 某个浮层按钮明明点不动（实测 florr.io 教程『继续』39×19px，点正中心也没反应），
//      daemon 里虽然记了 inertClicks，但**只活在内存里**，进程一退就忘，下一轮接着试；
//   ② 把 loading 谎报成 menu，对着没画出来的「开始」按钮连点，白等一整轮再重开；
//   ③ 反复把 aim 停在中心原地不动，被 anti_idle 强制改向了一遍又一遍。
// 这些都不是"战果"能表达的，所以单独记成一个 append-only 的 mistakes.jsonl，
// 再把它们提炼成**能直接照做的"别再做 X"**，注进每步决策。
//
// 三类记录：
//   inert   { fx, fy, tries, screen }  —— 点过确认没反应的界面位置（死按钮/挡不住的浮层）
//   stall   { streak, screen }         —— 因为原地不动被强制改向
//   restart { screen, reason }         —— 因为判断错而整页重开

async function appendMistake(game, rec) {
  try {
    await ensureDir(gameDir(game));
    await fsp.appendFile(mistakePath(game), JSON.stringify(rec) + "\n");
    return true;
  } catch {
    return false;
  }
}

/** 记一个"点不动的界面位置"。坐标是**相对坐标**（0..1），和 ui-cache 一样与分辨率无关。 */
export function recordInert(game, { fx, fy, tries = 1, screen = null, runId = null } = {}) {
  if (!Number.isFinite(fx) || !Number.isFinite(fy)) return Promise.resolve(false);
  return appendMistake(game, {
    kind: "inert", ts: new Date().toISOString(), runId,
    fx: Number(Number(fx).toFixed(4)), fy: Number(Number(fy).toFixed(4)),
    tries: Number(tries) || 1, screen: screen || null,
  });
}

/** 记一次"原地不动被强制改向"。 */
export function recordStall(game, { streak = 0, screen = null, runId = null } = {}) {
  return appendMistake(game, {
    kind: "stall", ts: new Date().toISOString(), runId,
    streak: Number(streak) || 0, screen: screen || null,
  });
}

/**
 * 记一次**读数类异常**（识别侧"看走了眼"），`kind: "read"`。
 *
 * 🔴 为什么必须有这条通道（2026-10-04）：
 *    mistakes 原来只认 inert / stall / restart —— 全是"手/屏"上的错，**一个"眼"的错都没有**。
 *    而挂机路上真正卡人的那几条恰好全在读数侧：
 *      · 等级 OCR 吐垃圾值（`level_up_rejected from=14 → to=28`）；
 *      · 稀有度分类漂移（`byRarity` 在 {unusual,common} ↔ {epic,common} 之间跳）；
 *      · 背包效率读数反向（total 在涨、efficiency 35065→12388 却在跌）。
 *    这些事件 daemon 一直在 emit，可**没有任何一条进了知识库** ⇒ RSI 看不见 ⇒
 *    "让 RSI 自己把识别问题练出来"这句话是空的，它连问题在哪儿都不知道。
 *
 *    ⚠️ 这条通道**只记观测、不做修正**：不去改 OCR 阈值、不去改分类逻辑，
 *       那是 RSI 该干的事。这里唯一负责的是"让 RSI 能看见"——
 *       记下来 → 聚合成一句"你最近有 N 次读数异常、最常是 X" → 注进决策提示词，
 *       于是随机探索/reflect 有得可学、有得可查。
 *
 * `type` 用稳定短码，便于聚合成排名；`detail` 只做展示，不参与聚类。
 */
export function recordReadIssue(game, { type = null, detail = null, screen = null, runId = null } = {}) {
  const t = type || null;
  if (!t) return Promise.resolve(false);
  return appendMistake(game, {
    kind: "read", ts: new Date().toISOString(), runId,
    type: String(t).slice(0, 32),
    detail: detail == null ? null : String(detail).slice(0, 120),
    screen: screen || null,
  });
}

/** 记一次"判断错 → 整页重开"。reason 用稳定短码（loading_timeout / menu / dead）。 */
export function recordRestart(game, { screen = null, reason = null, runId = null } = {}) {
  return appendMistake(game, {
    kind: "restart", ts: new Date().toISOString(), runId,
    screen: screen || null, reason: reason || null,
  });
}

export async function loadMistakes(game, { max = 3000 } = {}) {
  try {
    const txt = await fsp.readFile(mistakePath(game), "utf8");
    const out = [];
    for (const line of txt.split("\n")) {
      const s = line.trim();
      if (!s) continue;
      try { out.push(JSON.parse(s)); } catch { /* 坏行跳过，不能因一行坏掉丢掉全部 */ }
    }
    return out.slice(-max);
  } catch {
    return [];
  }
}

/** 只保留最近 max 条，防止无限膨胀（同 prune）。 */
export async function pruneMistakes(game, max = 3000) {
  try {
    const rows = await loadMistakes(game, { max: Infinity });
    if (rows.length <= max) return 0;
    const keep = rows.slice(-max);
    await fsp.writeFile(mistakePath(game), keep.map((r) => JSON.stringify(r)).join("\n") + "\n");
    return rows.length - keep.length;
  } catch {
    return 0;
  }
}

/**
 * 把"踩过的坑"聚合出来。**纯函数**（除了取 now），可单测。
 *
 * 死点要做**聚类**：同一个按钮被点爆几次会写出好几条 inert，坐标每次差一两像素；
 * 不聚类就会在同一位置刷出一长串重复提示，既占提示词又没法读。
 *
 * @param opts.clusterEps 相对坐标下"算同一个点"的半径（默认 0.03 = 3% 屏宽）
 * @param opts.maxAgeMs   只看最近这么久内的记录（默认不限，传了就忽略过期的 —— 游戏更新后
 *                        旧死点可能已经能点了，不能让陈年记录永久封死一个坐标）
 */
export function summarizeMistakes(rows = [], opts = {}) {
  const clusterEps = opts.clusterEps ?? 0.03;
  const maxAgeMs = opts.maxAgeMs ?? null;
  const nowMs = opts.nowMs ?? Date.now();
  const fresh = (r) => {
    if (maxAgeMs == null) return true;
    const t = Date.parse(r?.ts || "");
    return Number.isFinite(t) ? nowMs - t <= maxAgeMs : true;
  };

  const deadSpots = [];
  let stall = 0;
  let restarts = 0;
  let reads = 0;
  const restartByReason = {};
  const readByType = {};

  for (const r of rows) {
    if (!r || !fresh(r)) continue;
    if (r.kind === "read") {
      reads += 1;
      const k = r.type || "未知";
      readByType[k] = (readByType[k] || 0) + 1;
      continue;
    }
    if (r.kind === "inert") {
      if (!Number.isFinite(r.fx) || !Number.isFinite(r.fy)) continue;
      let s = deadSpots.find((p) => Math.hypot(p.fx - r.fx, p.fy - r.fy) <= clusterEps);
      if (!s) { s = { fx: r.fx, fy: r.fy, n: 0, tries: 0, lastTs: r.ts || null }; deadSpots.push(s); }
      s.n += 1;
      s.tries = Math.max(s.tries, Number(r.tries) || 1);
      // 用增量均值把聚类中心拉回重心，避免第一条样本把整簇拽偏
      s.fx += (r.fx - s.fx) / s.n;
      s.fy += (r.fy - s.fy) / s.n;
      if ((r.ts || "") > (s.lastTs || "")) s.lastTs = r.ts;
    } else if (r.kind === "stall") {
      stall += 1;
    } else if (r.kind === "restart") {
      restarts += 1;
      const k = r.reason || r.screen || "未知";
      restartByReason[k] = (restartByReason[k] || 0) + 1;
    }
  }

  deadSpots.sort((a, b) => b.n - a.n || b.tries - a.tries || String(b.lastTs).localeCompare(String(a.lastTs)));
  return { deadSpots, stall, restarts, restartByReason, reads, readByType, total: rows.length };
}

const REASON_LABEL = {
  loading_timeout: "把还在连接/加载的画面当成能操作（对着没出现的按钮白点）",
  // 注意别在内层再用「」：外层模板已经是「${label}」，套两层会读成病句
  menu: "在菜单上连点『开始』却毫无进展（按钮其实还没画出来，本该报 loading）",
  dead: "死亡页找不到能点的『继续』",
};

/**
 * 把聚合结果翻成"别再做 X"。纯函数。
 * 和 deriveLessons 同一条规矩：**样本不够就不说**，只说能指导行动的话。
 */
export function deriveAvoidHints(sm, opts = {}) {
  const maxSpots = opts.maxSpots ?? 3;
  const out = [];
  if (!sm) return out;

  const spots = (sm.deadSpots || []).slice(0, maxSpots);
  if (spots.length) {
    // 给出相对坐标只作"位置感"，真正要传的是"别再点它"这个决定
    const list = spots.map((s) => `约(${s.fx.toFixed(2)},${s.fy.toFixed(2)})`).join("、");
    out.push({
      text: `这些界面位置你**反复点过都没反应**（死按钮或挡不住的浮层）：${list}。`
        + `别再对着它们点、也别指望点掉它就能继续 —— 换别处点，或直接重开。`,
      confidence: "high",
    });
  }

  const rr = Object.entries(sm.restartByReason || {}).sort((a, b) => b[1] - a[1]);
  if (rr.length && sm.restarts >= 2) {
    const [reason, n] = rr[0];
    const label = REASON_LABEL[reason] || reason;
    out.push({
      text: `你已经因为「${label}」重开了 ${n} 次（累计 ${sm.restarts} 次）—— 这是你最常重复的一个错：`
        + `遇到看不清是 menu 还是 loading 时，**宁可先如实报 loading 等一等**，也不要对着不存在的按钮连点。`,
      confidence: n >= 2 ? "high" : "medium",
    });
  }

  if (sm.stall >= 3) {
    out.push({
      text: `你已经 ${sm.stall} 次因为**原地不动**被系统强制改向（aim 停在中心）。`
        + `只要画面里还有能打的敌人或没走过的方向，就不要让 aim 落在中心。`,
      confidence: "high",
    });
  }

  // 🔴 读数异常（2026-10-04 新增）：只陈述"你眼花了几次、最常花在哪儿"，**不给修正方案** ——
  //    改阈值/改分类是 RSI 自己该练出来的，这里越俎代庖就把 RSI 的活儿抢了。
  //    但仍然必须说，而且要说清"这不是没跑起来"：实测最容易把它当成"读数通道没开"，
  //    于是一路往阈值里调参，越调越离谱（hudBarFrac 0.04→0.03→0.011→0.002 就是这么来的）。
  const readTop = Object.entries(sm.readByType || {})
    .sort((a, b) => b[1] - a[1]).slice(0, 3)
    .map(([k, n2]) => `${k} ${n2} 次`).join("、");
  if (sm.reads >= 2) {
    out.push({
      text: `你最近有 ${sm.reads} 次**读数异常**（等级/稀有度/效率这类识别值明显不对，已按无效丢弃）：`
        + `${readTop}。这**不是**读数通道没开 —— 通道是通的，是识别值本身在飘；`
        + `别去改阈值硬凑，如实报"看不清"比硬猜更有用。`,
      confidence: "medium",
    });
  }

  return out;
}

/** 生成"避免重复试错"提示块；没有可说的就返回 ""（不要把空块塞进提示词）。 */
export async function buildAvoidBlock(game, opts = {}) {
  const rows = await loadMistakes(game);
  const sm = summarizeMistakes(rows, opts);
  const hints = deriveAvoidHints(sm, opts);
  if (!hints.length) return "";
  const L = ["【避免重复试错（你自己踩过的坑，别再犯）】"];
  for (const h of hints) L.push(`- ${h.text}`);
  return L.join("\n");
}

/**
 * 给 daemon 用：上一轮/以前学到的"死按钮"位置，直接预置进 inertClicks。
 * 默认只取最近 30 天的记录 —— 太老的可能是游戏改版前的位置，封死它反而会误伤。
 */
export async function loadDeadSpots(game, opts = {}) {
  const maxAgeMs = opts.maxAgeMs ?? 30 * 24 * 3600 * 1000;
  const rows = await loadMistakes(game);
  const sm = summarizeMistakes(rows, { ...opts, maxAgeMs });
  return sm.deadSpots.map((s) => [s.fx, s.fy]);
}

// ---------------------------------------------------------------- 模型经验：让"大模型自己积累经验"
//
// 和上面两层的区别（玩家 2026-09-22 明确要的「让大模型积累经验」）：
//   · experience.jsonl 是**引擎**算出来的战果（活多久 / 死于谁 / 升级快不快）—— 数据，不是教训；
//   · mistakes.jsonl   是**引擎**观察到的"动作没生效"（死按钮 / 原地 / 误判重开）—— 现象，不是因果；
//   · lessons.jsonl    是**模型自己写的**经验（本局学到了什么、下次该怎么做）—— 因果 + 可执行。
// 三者互补：引擎给"是什么"，模型给"为什么 / 怎么办"。模型写的经验会被重新注入后续每一步决策，
// 于是它**跨轮、跨天**地积累 —— 这正是"让大模型积累经验"。
//
// 为什么单独一个文件 + 必须防噪声：
//   · 模型爱写废话 / 重复话 / 大而空的"要小心别死" → 结构化输出 + 长度约束 + 相似度去重 + 条数上限；
//   · 不混进 experience.jsonl：那份是"按命计"的战果口径（summarize/prune 都按命算），混进去污染统计。

export const lessonPath = (game) => path.join(gameDir(game), "lessons.jsonl");

/** 字符二元组集合（中文没空格，按词切会全军覆没 —— 与 scoreGuides 同思路）。 */
export function bigrams(s) {
  const t = String(s || "").replace(/[\s\p{P}\p{S}]/gu, "");
  const out = new Set();
  for (let k = 0; k + 1 < t.length; k++) out.add(t.slice(k, k + 2));
  return out;
}

/**
 * 两条经验是不是"在说同一件事"。纯函数、可单测。
 *
 * 用**重叠系数**（inter / min(|A|,|B|)）而不是 Jaccard：中文经验句很短，多写一个"不要/别"
 * 会让 Jaccard 掉到 0.55 以下（被误判成两条不同的），而重叠系数对这种"一句话是多写词的超集"
 * 更宽容 —— 这正是我们想折叠的情况。代价是"短句是长句子集"时也会判相似（可接受：
 * 那句短的本就被长的涵盖）。阈值默认 0.7。
 */
export function lessonSimilar(a, b, thr = 0.7) {
  const A = bigrams(a), B = bigrams(b);
  if (!A.size || !B.size) return false;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter += 1;
  const denom = Math.min(A.size, B.size);
  return denom > 0 && inter / denom >= thr;
}

async function appendLesson(game, rec) {
  try {
    await ensureDir(gameDir(game));
    await fsp.appendFile(lessonPath(game), JSON.stringify(rec) + "\n");
    return true;
  } catch {
    return false;
  }
}

/** 写一条"模型自己写的经验"。text 空/太短直接不记（防噪声）。 */
export function recordLesson(game, { text, tag = "other", level = null, zone = null, cause = null, strategy = null, runId = null } = {}) {
  const t = String(text || "").trim().slice(0, 200);
  if (t.length < 4) return Promise.resolve(false);   // "记不住"比"记一堆垃圾"好
  return appendLesson(game, {
    kind: "lesson", ts: new Date().toISOString(), runId,
    text: t, tag: String(tag || "other").slice(0, 20),
    level: Number.isFinite(level) ? level : null,
    zone: zone || null, cause: cause || null, strategy: strategy || null,
  });
}

export async function loadLessons(game, { max = 400 } = {}) {
  try {
    const txt = await fsp.readFile(lessonPath(game), "utf8");
    const out = [];
    for (const line of txt.split("\n")) {
      const s = line.trim();
      if (!s) continue;
      try { out.push(JSON.parse(s)); } catch { /* 坏行跳过，不能因一行坏掉丢全部 */ }
    }
    return out.slice(-max);
  } catch {
    return [];
  }
}

/** 只保留最近 max 条（同 prune / pruneMistakes）。 */
export async function pruneLessons(game, max = 400) {
  try {
    const rows = await loadLessons(game, { max: Infinity });
    if (rows.length <= max) return 0;
    const keep = rows.slice(-max);
    await fsp.writeFile(lessonPath(game), keep.map((r) => JSON.stringify(r)).join("\n") + "\n");
    return rows.length - keep.length;
  } catch {
    return 0;
  }
}

/**
 * 从全部经验里挑要注入的那几条。**纯函数**。
 * 口径：**取最近的，把重复的说法折叠掉**（同一条教训模型常写好几遍），默认最多 6 条。
 * 折叠顺序 = 从新到旧，先到先得 —— 保留的是"最近一次这么说"的版本。
 */
export function selectLessons(rows = [], { max = 6, simThr = 0.7 } = {}) {
  const out = [];
  for (const r of [...rows].reverse()) {          // 新的在前
    const text = String(r?.text || "").trim();
    if (!text) continue;
    if (out.some((o) => lessonSimilar(o.text, text, simThr))) continue;   // 跟已选的重复 → 跳过
    out.push({ text, tag: r.tag || "other", ts: r.ts || null, zone: r.zone || null });
    if (out.length >= max) break;
  }
  return out;
}

/** 生成"模型自己总结的经验"块；没有就返回 ""（不要把空块塞进提示词）。 */
export async function buildLessonBlock(game, opts = {}) {
  const rows = await loadLessons(game, { max: opts.lessonMax ?? 400 });
  const picked = selectLessons(rows, { max: opts.maxLessons ?? 6, simThr: opts.simThr ?? 0.7 });
  if (!picked.length) return "";
  const L = ["【你自己总结的经验（大模型积累，跨轮有效）】"];
  for (const p of picked) {
    const where = p.zone ? `（${p.zone}）` : "";
    L.push(`- [${p.tag}] ${p.text}${where}`);
  }
  return L.join("\n");
}

// ---------------------------------------------------------------- 组装提示词块

/** 只取聚合结果（策略层要用它算"停滞基线"，但不需要拼提示词文本）。 */
export async function loadSummary(game) {
  return summarize(await loadRecords(game));
}

/**
 * 生成注入提示词的知识块。
 * 结构固定为「你自己的实测经验 → 外部攻略」，并**明确告诉模型冲突时听谁的** ——
 * 不写这句话，模型会平等对待两者，实测结论会被通用攻略覆盖掉。
 */
export async function buildKnowledgeBlock(game, opts = {}) {
  // guideChars 要够放下一份"关键机制速查"（实测这类速查约 1.2~1.5k 字）。
  // 截太狠会把后半段的机制（成功率、键位）切掉，等于白抓。
  const { def, maxGuides = 2, guideChars = 1500 } = opts;
  const records = await loadRecords(game);
  const summary = summarize(records);
  const lessons = deriveLessons(summary, opts);

  const guides = scoreGuides(await listGuides(game), keywordsFor(game, def)).slice(0, maxGuides);
  const notes = records.filter((r) => r.kind === "note").slice(-3);

  // 策略成效：让"该用哪种打法"这件事也能从实战里纠正，而不是只靠写死的规则
  const effLine = describeEffectiveness(strategyEffectiveness(records));
  // 避坑记忆：独立于"战果"，记的是"我试过什么、失败了"（死按钮 / 误判重开 / 原地不动）
  const avoid = await buildAvoidBlock(game, opts);
  // 模型自己写的经验（反思循环）：跨轮累积，直接指导"下次怎么做"
  const modelLessons = await buildLessonBlock(game, opts);

  if (!lessons.length && !guides.length && !notes.length && !effLine && !avoid && !modelLessons) return "";

  const L = [];
  L.push("【你自己的实战经验（优先）】");
  if (!records.length) {
    L.push("- 还没有任何实战记录，这是第一局 —— 按通用策略打，我会从这一局开始积累。");
  } else {
    for (const l of lessons) L.push(`- ${l.text}`);
  }
  if (effLine) L.push(`- ${effLine}`);
  for (const n of notes) L.push(`- （人工经验）${n.text}`);

  // 避坑块自己带小标题，和"战果结论"并列 —— 它是最该被立刻执行的一类经验
  if (avoid) {
    L.push("");
    L.push(avoid);
  }

  // 模型自己写的经验也带小标题，单独一段 —— 它是"因果+做法"，比引擎统计更贴近"为什么/怎么办"
  if (modelLessons) {
    L.push("");
    L.push(modelLessons);
  }

  if (guides.length) {
    L.push("");
    L.push("【外部攻略（仅作补充）】");
    L.push("以下是别人的攻略，可能与你的实测不符：**冲突时以上面的实测经验为准**。");
    for (const g of guides) {
      const body = g.body.length > guideChars ? g.body.slice(0, guideChars) + "…" : g.body;
      L.push(`—《${g.title}》${g.source ? `（${g.source}）` : ""}`);
      L.push(body);
    }
  }

  L.push("");
  L.push("把这些经验用起来，但**每一条都要先和眼前这张图对照**：经验是过去的数据，画面才是现在的事实。");
  return L.join("\n");
}
