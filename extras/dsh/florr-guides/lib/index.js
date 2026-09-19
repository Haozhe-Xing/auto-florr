// dsh-florr-guides — dsh（DeepSeek Harness）插件：定期联网抓 florr.io 攻略，写进知识库。
//
// 设计约束（用户明确要求）
// ------------------------
//   · 功能/定时需求写成 **dsh 插件**，不建 WorkBuddy 定时任务。
//   · 项目要能在**没有 WorkBuddy** 的情况下运行 → 本文件只用 Node 内置能力
//     （fetch / fs / path / os），**不 import 任何 WorkBuddy 脚本或包**，
//     也不假设 WorkBuddy 进程在跑。它只是往一个**数据目录**里写 .md 文件。
//
// 定时机制
// --------
//   按 cordis 惯例：全局 setInterval + timer.unref() + ctx.effect 析构。
//   apply() 后先等 initialDelaySec（避开 dsh 启动高峰），随后每 intervalHours 跑一轮。
//   每轮只处理 topicsPerRun 个话题（**轮转**），所以单次很轻、长期持续刷新。
//
// 幂等（关键）
// -----------
//   每个话题写**固定文件名** `<slug>.md` 覆盖旧的，而不是每次堆一份带时间戳的新文件。
//   原因：注入决策时只取 top-2 份攻略，堆积近重复内容会把相关性稀释掉。
//
// 可观测
// ------
//   状态与日志落在 ~/.dsh/dsh-florr-guides/（status.json + run.log，ASCII 标记便于 grep），
//   不依赖读 dsh 主日志。

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const TAG = "[dsh-florr-guides]";

// ---------------------------------------------------------------- 默认配置

const DEFAULTS = {
  enabled: true,
  game: "florr.io",
  intervalHours: 24,      // 每轮间隔
  initialDelaySec: 45,    // 启动后首次运行延迟（避峰）
  topicsPerRun: 3,        // 每轮处理几个话题（轮转）
  perTopicTimeoutMs: 15000,
  top: 3,                 // 每个话题最多取几篇命中页
  excerpts: 3,            // 每页最多抽几条要点
  perChars: 20000,
};

// 兜底源：Bing 抽不到结果时也能保底（按 game 分）
const CURATED = {
  "florr.io": [
    "https://gamocean.com/game/florr-io",
    "https://www.cnblogs.com/ljzhh/articles/17626414.html",
    "https://iogameguide.com/guides/florr-io-guide.html",
    "https://www.acgo.cn/discuss/rest/93160",
  ],
};

// 话题轮转表。写进知识库的标题里带上关键词，更容易被注入决策时选中。
const TOPICS = [
  { slug: "快速升级", q: "怎么快速升级 刷经验 效率" },
  { slug: "配卡流派", q: "最佳配卡 花瓣搭配 Build 流派" },
  { slug: "天赋加点", q: "天赋树 加点 顺序 推荐" },
  { slug: "合成稀有度", q: "合成 成功率 稀有度 提升" },
  { slug: "Boss打法", q: "boss 打法 走位 技巧" },
  { slug: "地图刷怪", q: "地图 区域 刷怪 路线" },
  { slug: "生存避坑", q: "新手 生存 避坑 容易死" },
  { slug: "关键机制", q: "机制 数值 冷却 上限" },
];

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120 Safari/537.36";

// ---------------------------------------------------------------- 小工具

const stateDir = () => path.join(os.homedir(), ".dsh", "dsh-florr-guides");

/**
 * 攻略写到哪。
 *   1) 显式配了 guidesDir → 用它；
 *   2) 有 EGO_RUNS_DIR → 用它（bot 的运行目录可以被环境变量搬走）；
 *   3) `~/.workbuddy/ego-game-runs/<game>/guides` **已存在** → 用它（bot 正在读的位置）；
 *   4) 否则落到 `~/.dsh/florr-runs/<game>/guides`（无 WorkBuddy 的机器上自持）。
 * 注意：这里只是**数据路径**，不构成对 WorkBuddy 运行的依赖。
 */
async function resolveGuidesDir(cfg) {
  if (cfg.guidesDir) return cfg.guidesDir;
  const env = process.env.EGO_RUNS_DIR;
  if (env) return path.join(env, cfg.game, "guides");
  const wb = path.join(os.homedir(), ".workbuddy", "ego-game-runs", cfg.game, "guides");
  try {
    await fs.access(wb);
    return wb;
  } catch {
    return path.join(os.homedir(), ".dsh", "florr-runs", cfg.game, "guides");
  }
}

function stripHtml(html) {
  let s = String(html).replace(
    /<(script|style|noscript|svg|head|nav|footer)[^>]*>[\s\S]*?<\/\1>/gi,
    " ",
  );
  s = s.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n");
  s = s.replace(/<[^>]+>/g, " ");
  s = s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
  return s.replace(/[ \t\u00a0]+/g, " ").replace(/\n{2,}/g, "\n").trim();
}

// 疑问词/功能词做成的 2-gram 几乎不携带主题信息，却会疯狂误命中正文里的无关句子
// （实测："天赋怎么点" 曾被 "discord太卡怎么办" 命中）。过滤掉。
const CJK_STOP = new Set([
  "怎么", "什么", "如何", "怎样", "为何", "为什", "多少", "哪些", "哪个", "是否",
  "可以", "需要", "应该", "一个", "这个", "那个", "这些", "那些", "这样", "那样",
  "就是", "因为", "所以", "但是", "如果", "而且", "以及", "或者", "还是", "已经",
  "没有", "现在", "以后", "之前", "之后", "我们", "你们", "他们", "自己",
]);
const EN_STOP = new Set([
  "the", "and", "for", "with", "how", "what", "when", "where", "which", "that",
  "this", "you", "your", "are", "can", "get", "best", "guide", "tips", "off",
]);

function tokensOf(q) {
  const toks = new Set();
  const s = String(q || "");
  for (const w of s.toLowerCase().match(/[a-z0-9]{2,}/g) || []) {
    if (!EN_STOP.has(w)) toks.add(w);
  }
  for (const run of s.match(/[\u4e00-\u9fff]+/g) || []) {
    if (run.length <= 4) toks.add(run);
    for (let i = 0; i + 2 <= run.length; i++) {
      const bg = run.slice(i, i + 2);
      if (!CJK_STOP.has(bg)) toks.add(bg);
    }
  }
  return [...toks];
}

const sentencesOf = (text) =>
  String(text)
    .split(/(?<=[。！？!?；;\n])/)
    .map((x) => x.replace(/\s+/g, " ").trim())
    .filter((x) => x.length >= 12 && x.length <= 300);

function scoreOf(sentence, toks) {
  if (!toks.length) return 0;
  const low = sentence.toLowerCase();
  let n = 0;
  for (const t of toks) if (low.includes(t)) n++;
  return n / toks.length;
}

function excerptOf(text, toks, max) {
  const scored = sentencesOf(text)
    .map((s) => ({ s, v: scoreOf(s, toks) }))
    .filter((x) => x.v > 0)
    .sort((a, b) => b.v - a.v);
  const out = [];
  const seen = new Set();
  for (const { s } of scored) {
    const key = s.slice(0, 40);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

const safeSlug = (s) =>
  String(s || "guide").replace(/[^\p{L}\p{N}._-]/gu, "_").slice(0, 60) || "guide";

// ---------------------------------------------------------------- 抓取

async function fetchText(url, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(url, {
      headers: { "User-Agent": UA, "Accept-Language": "zh-CN,en;q=0.8" },
      redirect: "follow",
      signal: ctrl.signal,
    });
    if (!r.ok) return null;
    const ct = String(r.headers.get("content-type") || "");
    if (ct && !/text\/html|text\/plain|application\/xhtml/i.test(ct)) return null;
    return stripHtml(await r.text());
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

const JUNK_HOST =
  /(bing|microsoft|msn|w3|schema|facebook|twitter|x\.com|youtube|doubleclick|googletagmanager|baidu|zhihu\.com\/search)/i;

async function searchBing(query, timeoutMs) {
  const html = await fetchText(
    "https://www.bing.com/search?q=" + encodeURIComponent(query),
    timeoutMs,
  );
  if (!html) return [];
  const out = [];
  const seen = new Set();
  const re = /https?:\/\/[^\s"'<>()]+/g;
  let m;
  while ((m = re.exec(html))) {
    const u = m[0].replace(/[.,;)]+$/, "");
    if (JUNK_HOST.test(u)) continue;
    if (/\.(css|js|png|jpe?g|gif|svg|xml|json|ico|woff2?)$/i.test(u)) continue;
    if (u.length > 250 || seen.has(u)) continue;
    seen.add(u);
    out.push(u);
    if (out.length >= 8) break;
  }
  return out;
}

// ---------------------------------------------------------------- 一轮

async function lookupTopic(cfg, topic) {
  const toks = tokensOf(topic.q);
  const urls = new Set(CURATED[cfg.game] || []);
  for (const u of await searchBing(`${topic.q} ${cfg.game} 攻略`, cfg.perTopicTimeoutMs)) {
    urls.add(u);
  }
  const hits = [];
  let fetched = 0;
  for (const u of [...urls].slice(0, cfg.top + 3)) {
    const text = await fetchText(u, cfg.perTopicTimeoutMs);
    if (!text || text.length < 200) continue;
    fetched++;
    const body = text.length > cfg.perChars ? text.slice(0, cfg.perChars) : text;
    const ex = excerptOf(body, toks, cfg.excerpts);
    if (ex.length) {
      hits.push({ url: u, title: (text.match(/^\s*([^\n]{4,60})\n/)?.[1] || u).trim(), ex });
    }
    if (hits.length >= cfg.top) break;
  }
  return { topic, tokens: toks, fetched, hits };
}

function renderGuide(game, res) {
  const L = [];
  L.push(`# 攻略 · ${res.topic.slug} · ${game}`);
  L.push(`问题：${res.topic.q}`);
  L.push(`抓取 ${res.fetched} 篇，命中 ${res.hits.length} 篇`);
  L.push("");
  if (!res.hits.length) {
    L.push("（本次没有抓到相关段落。）");
    return L.join("\n");
  }
  res.hits.forEach((h, i) => {
    L.push(`## ${i + 1}. ${h.title}`);
    L.push(h.url);
    for (const e of h.ex) L.push(`  · ${e}`);
    L.push("");
  });
  return L.join("\n");
}

async function writeGuide(dir, game, res) {
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${safeSlug(res.topic.slug)}.md`);
  const body =
    `---\n` +
    `title: ${res.topic.slug}\n` +
    `source: dsh-florr-guides (联网检索)\n` +
    `addedAt: ${new Date().toISOString()}\n` +
    `---\n\n` +
    renderGuide(game, res).trim() +
    "\n";
  await fs.writeFile(file, body);
  return file;
}

// ---------------------------------------------------------------- 状态/日志

async function readState() {
  try {
    return JSON.parse(await fs.readFile(path.join(stateDir(), "status.json"), "utf8"));
  } catch {
    return { cursor: 0, runs: 0 };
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
  const msg = `${new Date().toISOString()} ${line}`;
  try {
    ctx.logger?.info?.(`${TAG} ${line}`);
  } catch {
    /* 日志不可用就只写文件 */
  }
  try {
    await fs.mkdir(stateDir(), { recursive: true });
    await fs.appendFile(path.join(stateDir(), "run.log"), msg + "\n");
  } catch {
    /* 同上 */
  }
}

// ---------------------------------------------------------------- 插件

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...config };
  if (!cfg.enabled) {
    ctx.logger?.info?.(`${TAG} disabled by config`);
    return;
  }

  let running = false;

  async function runOnce(trigger) {
    if (running) return;           // 上一轮还没跑完就跳过，绝不叠加
    running = true;
    const started = Date.now();
    const written = [];
    const errors = [];
    try {
      const guidesDir = await resolveGuidesDir(cfg);
      const st = await readState();
      const n = Math.max(1, Math.min(TOPICS.length, cfg.topicsPerRun | 0 || 1));
      const picked = [];
      for (let k = 0; k < n; k++) {
        picked.push(TOPICS[(st.cursor + k) % TOPICS.length]);
      }
      await logLine(ctx, `run start trigger=${trigger} game=${cfg.game} topics=${picked.map((t) => t.slug).join(",")} dir=${guidesDir}`);

      for (const topic of picked) {
        try {
          const res = await lookupTopic(cfg, topic);
          if (res.hits.length) {
            const file = await writeGuide(guidesDir, cfg.game, res);
            written.push({ slug: topic.slug, hits: res.hits.length, file });
            await logLine(ctx, `topic ${topic.slug} ok hits=${res.hits.length} -> ${path.basename(file)}`);
          } else {
            errors.push({ slug: topic.slug, why: "no-hits" });
            await logLine(ctx, `topic ${topic.slug} no-hits`);
          }
        } catch (e) {
          errors.push({ slug: topic.slug, why: String(e?.message || e) });
          await logLine(ctx, `topic ${topic.slug} error ${String(e?.message || e)}`);
        }
      }

      await writeState({
        lastRunAt: new Date().toISOString(),
        lastTrigger: trigger,
        tookMs: Date.now() - started,
        cursor: (st.cursor + n) % TOPICS.length,
        runs: (st.runs || 0) + 1,
        game: cfg.game,
        written,
        errors,
      });
      await logLine(ctx, `run done wrote=${written.length} errors=${errors.length} tookMs=${Date.now() - started}`);
    } catch (e) {
      await logLine(ctx, `run failed ${String(e?.message || e)}`);
    } finally {
      running = false;
    }
  }

  const firstMs = Math.max(0, Number(cfg.initialDelaySec) || 0) * 1000;
  const everyMs = Math.max(60_000, (Number(cfg.intervalHours) || 24) * 3600_000);

  ctx.logger?.info?.(`${TAG} active game=${cfg.game} every=${Math.round(everyMs / 3600000)}h first=${Math.round(firstMs / 1000)}s topicsPerRun=${cfg.topicsPerRun}`);

  const bootTimer = setTimeout(() => void runOnce("boot"), firstMs);
  bootTimer.unref?.();

  const timer = setInterval(() => void runOnce("interval"), everyMs);
  timer.unref?.();

  ctx.effect(() => () => {
    clearTimeout(bootTimer);
    clearInterval(timer);
  }, "dsh-florr-guides: clear guide timers");
}

export const name = "dsh-florr-guides";
