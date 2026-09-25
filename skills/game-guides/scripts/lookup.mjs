#!/usr/bin/env node
// game-guides / lookup.mjs —— 查攻略：**按问题**联网检索 + 抽取要点，可选写入 bot 知识库。
//
// 用法：
//   node lookup.mjs <game> "<问题或关键词>" [--top N] [--per-chars N] [--excerpts N]
//                                          [--save <标题>] [--json] [--quiet]
//
// 例：
//   node lookup.mjs florr.io "怎么快速升级"
//   node lookup.mjs florr.io "最佳配卡 花瓣搭配" --save "配卡速查"
//
// 设计（都与 ego-game-daemon/guides.mjs 同源，但**自包含**，不 import 任何兄弟 skill）：
//   · 检索用 Bing —— 本沙箱里 duckduckgo/google/brave 被墙，只有 bing.com 可达（实测）。
//   · 抓页做最小 HTML 清洗（去 script/style、去标签、解实体），不引入任何第三方依赖。
//   · 抽取是**纯确定性**的：把正文切句，按与问题的词元重合度打分，取 top 若干条。
//     不调模型 —— 这样它能离线跑、可复现；"把要点讲成人话"交给调用它的 agent。
//   · `--save` 按 ego-game-daemon 知识库的格式写入 <runs>/<game>/guides/*.md，
//     bot 每轮会按关键词挑最相关的攻略注入决策上下文（见 knowledge.mjs/buildKnowledgeBlock）。
//   · 任何一步失败都**跳过、不抛错** —— 攻略是补充，绝不能拖垮调用方。

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120 Safari/537.36";

const RUNS_DIR =
  process.env.EGO_RUNS_DIR || path.join(os.homedir(), ".workbuddy", "ego-game-runs");

// 已知高质量攻略源：Bing 抽不到结果时也能保底（按 game 分）。
const CURATED = {
  "florr.io": [
    "https://gamocean.com/game/florr-io",
    "https://www.cnblogs.com/ljzhh/articles/17626414.html",
    "https://iogameguide.com/guides/florr-io-guide.html",
    "https://www.acgo.cn/discuss/rest/93160",
    "https://down.7po.com/apps/19192.html",
  ],
};

async function fetchText(url, timeoutMs = 12000) {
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

function stripHtml(html) {
  let s = String(html).replace(/<(script|style|noscript|svg|head|nav|footer)[^>]*>[\s\S]*?<\/\1>/gi, " ");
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

// 从 Bing 结果页抽外向链接（尽力而为；抽不到就回退 curated）
async function searchBing(query) {
  const html = await fetchText(
    "https://www.bing.com/search?q=" + encodeURIComponent(query),
    12000,
  );
  if (!html) return [];
  const out = [];
  const seen = new Set();
  const re = /https?:\/\/[^\s"'<>()]+/g;
  let m;
  while ((m = re.exec(html))) {
    const u = m[0].replace(/[.,;)]+$/, "");
    if (/bing\.com|microsoft\.com|msn\.com|w3\.org|schema\.org/i.test(u)) continue;
    if (busyWord(u)) continue;
    if (/\.(css|js|png|jpe?g|gif|svg|xml|json|ico|woff2?)$/i.test(u)) continue;
    if (u.length > 250) continue;
    if (seen.has(u)) continue;
    seen.add(u);
    out.push(u);
    if (out.length >= 8) break;
  }
  return out;
}

// 常见"不是攻略正文"的站点，避免把导航/统计页当攻略
const JUNK_HOST = /(bing|microsoft|msn|w3|schema|facebook|twitter|x\.com|youtube|doubleclick|googletagmanager|baidu|so\.com|zhihu\.com\/search)/i;
const busyWord = (u) => JUNK_HOST.test(u);

// 疑问词/功能词做成的 2-gram（"怎么""什么""可以"…）几乎不携带主题信息，却会疯狂命中正文里
// 的无关句子（实测："天赋怎么点" 曾被 "discord太卡怎么办" 命中）。过滤掉它们。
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

// 修饰词：只说明"要什么样的答案"，**不是主题本身**。
// 留着它们会让"R键：快速交换"这类句子靠"快速"蹭到和真答案一样的分（实测踩到）。
const MODIFIER = new Set([
  "快速", "最快", "最快", "最佳", "最好", "最优", "最强", "高效", "迅速", "简单",
  "容易", "正确", "合理", "新手", "进阶", "实用", "完整", "详细", "全面", "最新",
]);

const TOPIC_W = 3;             // 主题词权重；权重 ≥ 此值的叫**主题词**
const SPECIFIC_W = TOPIC_W;    // excerptOf 的门禁用（必须命中主题词）

/**
 * 从问题里揪出**主题词**：剥掉疑问词（怎么/如何…）和修饰词（快速/最佳…）后剩下的部分。
 *   "怎么快速升级" → ["升级"]        （"怎么"是疑问词，"快速"是修饰词）
 *   "最佳配卡"     → ["配卡"]
 *   "天赋怎么点"   → ["天赋"]
 *   "合成成功率"   → ["合成成功率"]  （没有疑问词/修饰词，整块就是主题）
 * ⚠️ 剥的是**疑问词和修饰词**，不是"越长越好" —— 中间那版试过用 3-gram 当门禁
 *    （要求命中"快速升""速升级"），结果全部 0 命中：正文里写的是"升级"，
 *    压根不会跟修饰词连着出现。**主题词必须能从问题里单独抽出来**。
 */
function topicRuns(q) {
  const out = [];
  for (const run of String(q || "").match(/[\u4e00-\u9fff]+/g) || []) {
    let s = run;
    for (const w of [...CJK_STOP, ...MODIFIER]) s = s.split(w).join(" ");
    for (const p of s.split(/\s+/)) if (p.length >= 2) out.push(p);
  }
  return out;
}

/**
 * 词元**带权**：主题词权重 3，其余 2-gram 权重 1。
 *
 * 🔴 为什么不能等权（2026-09-25 实测改的）：
 *    问「怎么快速升级」，老版词元 `么快/快速/速升/升级` 一律等权，于是
 *    "R键：快速交换上方装备栏" 靠修饰词"快速"拿到 1/4 分，
 *    "c是升级和合成" 靠"升级"也拿到 1/4 分 —— **跟真答案同分**，
 *    返回的就全是按键说明。现在"升级"是主题词（w=3），"快速"只是 w=1，
 *    两句立刻拉开 0.5 vs 0.17，再加"必须命中主题词"的门禁，噪声句直接出局。
 */
function tokensOf(q) {
  const map = new Map();
  const bump = (t, w) => { if (t && w > (map.get(t) || 0)) map.set(t, w); };
  const topics = topicRuns(q);
  const s = String(q || "");
  for (const w of s.toLowerCase().match(/[a-z0-9]{2,}/g) || []) {
    if (EN_STOP.has(w)) continue;
    bump(w, w.length >= 5 ? TOPIC_W : 1);
  }
  for (const run of s.match(/[\u4e00-\u9fff]+/g) || []) {
    for (let i = 0; i + 2 <= run.length; i++) {
      const bg = run.slice(i, i + 2);
      if (CJK_STOP.has(bg)) continue;
      bump(bg, topics.some((t) => t.includes(bg)) ? TOPIC_W : 1);
    }
    // 主题词整块（≥3 字）更准："合成成功率"整块命中 >> 只命中"成功"
    for (const t of topics) if (t.length >= 3 && run.includes(t)) bump(t, TOPIC_W + 1);
  }
  // 一个问题都没剩下（比如只写了"怎么"）→ 至少保住原串，别让 total 塌成 0
  if (!map.size) for (const run of s.match(/[\u4e00-\u9fff]{2,}/g) || []) bump(run, TOPIC_W);
  return [...map].map(([t, w]) => ({ t, w }));
}

function sentencesOf(text) {
  return String(text)
    .split(/(?<=[。！？!?；;\n])/)
    .map((x) => x.replace(/\s+/g, " ").trim())
    .filter((x) => x.length >= 12 && x.length <= 300);
}

/**
 * 加权打分。返回 { v: 0~1, specific: 命中了几个"具体词" }。
 * `specific` 是**门禁**用的一票否决项：只蹭到零碎 2-gram 的句子（如"R键：快速交换"
 * 只命中"快速"）分数再高也不算相关 —— 那是修饰词碰运气，不是答案。
 */
function scoreOf(sentence, toks) {
  if (!toks.length) return { v: 0, specific: 0 };
  const low = sentence.toLowerCase();
  let got = 0, total = 0, specific = 0;
  for (const { t, w } of toks) {
    total += w;
    if (low.includes(t)) { got += w; if (w >= SPECIFIC_W) specific++; }
  }
  return { v: total ? got / total : 0, specific };
}

// ⚠️ 阈值故意**放得很低**：相关性主要由 specific 门禁（必须命中主题词）把关，
//    这里只挡"几乎什么都没命中"的凑数句。
//    吃过亏：早先设 0.2，结果问「合成成功率」时 0 命中 —— 分母是所有词元权重之和，
//    问题越长分母越大（"合成成功率" 的 total=16），只命中"合成"的句子被稀释到 0.1875，
//    明明命中了主题词却被阈值卡掉。**绝对阈值 + 随长度膨胀的分母 = 必然踩坑**。
const MIN_SCORE = 0.08;

// 按键/UI 说明类句子：不是攻略内容，却是页面里最常见的"含主题词"噪声。
// 实测 "z是物品，x是技能，c是升级和合成" 和 "R 键：快速交换上方装备栏" 都会命中主题词
// 混进结果，靠分数分不掉（它们跟真答案同分），只能按形态直接滤掉。
const NOISE_SENTENCE =
  /^\s*[a-zA-Z]\s*是|[a-zA-Z]\s*键\s*[:：]|\b按键\b|\b快捷键\b|^\s*[a-zA-Z]\s*[:：]\s*\S/;

// 讲"怎么做"的句子（有建议/因果/程度/数量），给**排序**加分 —— 让"真正的答案"排在
// "只是提到了这个词"的句子前面。加分不参与门禁，所以不会误杀。
const ADVICE =
  /建议|推荐|优先|最好|最佳|应该|适合|用来|方法|技巧|注意|不要|避免|因为|所以|越|提升|增加|提高|效率|更快|最强|首先|其次|最后|第一|第二/;

function excerptOf(text, toks, max) {
  const scored = sentencesOf(text)
    // ① 去掉按键/UI 说明（形态噪声，先滤）
    .filter((s) => !NOISE_SENTENCE.test(s))
    .map((s) => ({ s, ...scoreOf(s, toks) }))
    // ② 门禁：必须命中**主题词**（只蹭到修饰词的不算相关）
    // ③ 分数兜底：几乎什么都没命中的凑数句
    .filter((x) => x.specific > 0 && x.v >= MIN_SCORE)
    // ④ 讲"怎么做"的句子加分，排在"只是提到这个词"的句子前面
    .map((x) => ({ ...x, v: x.v + (ADVICE.test(x.s) ? 0.15 : 0) }))
    .sort((a, b) => b.v - a.v);
  const out = [];
  const seen = new Set();
  for (const { s, v } of scored) {
    const key = s.slice(0, 40);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ s, v });
    if (out.length >= max) break;
  }
  return out;
}

function titleOf(text, url) {
  const m = String(text).match(/^\s*([^\n]{4,60})\n/);
  const base = (m ? m[1] : url).replace(/\s+/g, " ").trim();
  return base.slice(0, 70);
}

async function lookup(game, question, opts = {}) {
  const { top = 4, perChars = 20000, excerpts = 3 } = opts;
  const toks = tokensOf(question);
  const urls = new Set(CURATED[game] || []);
  for (const u of await searchBing(`${question} ${game} 攻略`)) urls.add(u);
  const candidates = [...urls].slice(0, top + 3);
  const hits = [];
  let fetched = 0;
  for (const u of candidates) {
    const text = await fetchText(u);
    if (!text || text.length < 200) continue;
    fetched++;
    const body = text.length > perChars ? text.slice(0, perChars) : text;
    const ex = excerptOf(body, toks, excerpts);
    if (ex.length) hits.push({ url: u, title: titleOf(text, u), excerpts: ex });
    if (hits.length >= top) break;
  }
  return { game, question, tokens: toks, fetched, hits };
}

function renderText(res) {
  const L = [];
  L.push(`# 查攻略 · ${res.game}`);
  L.push(`问题：${res.question}`);
  L.push(`词元：${(res.tokens || []).map((t) => t.t).join(" / ") || "(无)"}`);
  L.push(`抓取 ${res.fetched} 篇，命中 ${res.hits.length} 篇`);
  L.push("");
  if (!res.hits.length) {
    L.push("（没有抓到相关段落。换个说法，或先跑 ego-game-daemon 的 guides.sh 抓一批 curated 攻略）");
    return L.join("\n");
  }
  res.hits.forEach((h, i) => {
    L.push(`## ${i + 1}. ${h.title}`);
    L.push(h.url);
    // 分数一并打出来：调用方（人或 agent）能一眼看出这条是"真命中"还是"勉强蹭到"。
    for (const { s, v } of h.excerpts) L.push(`  · ${s}   [${v.toFixed(2)}]`);
    L.push("");
  });
  return L.join("\n");
}

function safeName(s) {
  return String(s || "guide").replace(/[^\p{L}\p{N}._-]/gu, "_").slice(0, 60);
}

// game 会直接拼进路径。bot 侧是按**原始** game 名读的（knowledge.mjs/guideDir），
// 所以这里只做最小剔除：干掉路径分隔符与开头的点（防 ../ 穿越），其余原样保留，
// 保证 "florr.io" 这类正常名字拼出来和 bot 完全一致。
function safeGame(s) {
  return (
    String(s || "game").replace(/[/\\]/g, "_").replace(/^\.+/, "_").slice(0, 60) || "game"
  );
}

/**
 * 写一份攻略进知识库。
 *   replace=false（默认）：`<ms>-<标题>.md`，每次都是新文件（会累积，和 bot 自带 addGuide 一致）。
 *   replace=true：先删掉本目录下同名旧文件（`<标题>.md` 或 `*-<标题>.md`），再写成**固定名** `<标题>.md`。
 *                 —— 让"定时刷新"是幂等的：同一话题永远只有一份，内容是最新的，
 *                    不会因为反复刷新把 knowledge.mjs 的 top-2 名额挤满近重复内容。
 * 只动 guides/ 目录下标题匹配的 .md，绝不碰目录外的东西。
 */
async function saveGuide(game, title, text, source, { replace = false } = {}) {
  const dir = path.join(RUNS_DIR, safeGame(game), "guides");
  await fs.mkdir(dir, { recursive: true });
  const safe = safeName(title);
  let removed = 0;
  if (replace) {
    try {
      for (const f of await fs.readdir(dir)) {
        if (!f.endsWith(".md")) continue;
        if (f === `${safe}.md` || f.endsWith(`-${safe}.md`)) {
          await fs.rm(path.join(dir, f), { force: true });
          removed++;
        }
      }
    } catch {
      /* 清旧失败不影响写入 */
    }
  }
  const file = path.join(dir, replace ? `${safe}.md` : `${Date.now()}-${safe}.md`);
  const body =
    `---\ntitle: ${title}\nsource: ${source}\naddedAt: ${new Date().toISOString()}\n---\n\n` +
    String(text).trim() + "\n";
  await fs.writeFile(file, body);
  return { file, removed };
}

// ---------------------------------------------------------------- CLI

function parseArgs(argv) {
  const out = { game: null, question: [], top: 4, perChars: 20000, excerpts: 3, save: null, replace: false, json: false, quiet: false };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--top") out.top = Math.max(1, Number(argv[++i]) || 4);
    else if (a === "--per-chars") out.perChars = Math.max(500, Number(argv[++i]) || 20000);
    else if (a === "--excerpts") out.excerpts = Math.max(1, Number(argv[++i]) || 3);
    else if (a === "--save") out.save = argv[++i] || "联网攻略";
    else if (a === "--replace") out.replace = true;
    else if (a === "--json") out.json = true;
    else if (a === "--quiet") out.quiet = true;
    else rest.push(a);
  }
  out.game = rest[0] || "florr.io";
  out.question = rest.slice(1).join(" ").trim();
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const opt = parseArgs(process.argv.slice(2));
  if (!opt.question) {
    console.error('用法: lookup.mjs <game> "<问题>" [--top N] [--per-chars N] [--excerpts N] [--save <标题>] [--json]');
    process.exit(2);
  }
  const res = await lookup(opt.game, opt.question, opt).catch((e) => ({
    game: opt.game, question: opt.question, tokens: [], fetched: 0, hits: [], error: String(e?.message || e),
  }));
  if (opt.json) {
    console.log(JSON.stringify(res, null, 2));
  } else if (!opt.quiet) {
    console.log(renderText(res));
  }
  if (opt.save && res.hits?.length) {
    // ⚠️ saveGuide 返回的是 { file, removed }，**不是**字符串。以前直接把整个对象塞进
    //    模板串，输出成 `[已写入知识库] [object Object]` —— 写了却看不出写哪了（2026-09-25 修）。
    // ⚠️ 第五个参数**必须传** `{ replace }`：以前漏传了，saveGuide 走默认 false，
    //    于是 `--replace` 解析了却没生效 —— 同一话题每刷新一次就多留一份，
    //    把 knowledge.mjs 的 top-2 名额挤满近重复内容（2026-09-25 修）。
    const { file, removed } = await saveGuide(
      opt.game, opt.save, renderText(res), "联网检索 (game-guides/lookup.mjs)",
      { replace: opt.replace },
    );
    console.log(`\n[已写入知识库] ${file}${opt.replace ? `（同话题旧版已替换，删掉 ${removed} 份）` : ""}`);
    console.log("（bot 每轮会按关键词挑最相关的攻略注入决策；也可用 ego-game-daemon/scripts/kb.sh <game> guides 查看）");
  } else if (opt.save) {
    console.log("\n[未写入] 没有命中任何段落，不写空攻略。");
  }
}

// 测试里直接 import 这几个纯函数（抽取是确定性的，能离线钉住性质，见 test-lookup.mjs）。
export { lookup, renderText, tokensOf, scoreOf, excerptOf, topicRuns };
