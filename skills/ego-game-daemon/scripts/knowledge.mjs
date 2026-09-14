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
//   ~/.workbuddy/ego-game-runs/<game>/experience.jsonl
//   ~/.workbuddy/ego-game-runs/<game>/guides/*.md
// 和 runs/stats 放一起，删了只是"忘掉经验"，不影响游戏定义。

import os from "node:os";
import fsp from "node:fs/promises";
import path from "node:path";
import { strategyEffectiveness, describeEffectiveness } from "./strategy.mjs";

const RUNS = process.env.EGO_RUNS_DIR || path.join(os.homedir(), ".workbuddy", "ego-game-runs");

export const gameDir = (game) => path.join(RUNS, String(game));
export const expPath = (game) => path.join(gameDir(game), "experience.jsonl");
export const guideDir = (game) => path.join(gameDir(game), "guides");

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

  if (!lessons.length && !guides.length && !notes.length && !effLine) return "";

  const L = [];
  L.push("【你自己的实战经验（优先）】");
  if (!records.length) {
    L.push("- 还没有任何实战记录，这是第一局 —— 按通用策略打，我会从这一局开始积累。");
  } else {
    for (const l of lessons) L.push(`- ${l.text}`);
  }
  if (effLine) L.push(`- ${effLine}`);
  for (const n of notes) L.push(`- （人工经验）${n.text}`);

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
