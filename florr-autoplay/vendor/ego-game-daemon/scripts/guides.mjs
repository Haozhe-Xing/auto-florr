// guides.mjs —— 联网查攻略：把网上的 florr.io 攻略抓进知识库 guides/，供挂机决策参考。
//
// 用法（CLI）：
//   node guides.mjs florr.io                 # 抓 curated 的高质量攻略列表
//   node guides.mjs florr.io "最佳配卡" "怎么刷经验"   # 额外按关键词 Bing 检索
//
// 被 daemon.sh 的 --guides 调用时，会在每轮开局前自动刷新一次。
//
// 设计要点：
//   - 直接联网可达 bing.com（duckduckgo/google/brave 在本沙箱被墙），故用 Bing 做检索。
//   - 抓页用最小化的 HTML 清洗（去 script/style、去标签、解实体），不引入第三方依赖。
//   - 任何一步失败都跳过、不抛错 —— 攻略是"补充"，绝不让它拖垮主循环。

import { addGuide, guideDir } from "./knowledge.mjs";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/120 Safari/537.36";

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
    return stripHtml(await r.text());
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

function stripHtml(html) {
  let s = html.replace(/<(script|style|noscript|svg|head)[^>]*>[\s\S]*?<\/\1>/gi, " ");
  s = s.replace(/<[^>]+>/g, " ");
  s = s
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));
  return s.replace(/[ \t]+/g, " ").replace(/\n{2,}/g, "\n").trim();
}

// 从 Bing 结果页抽 outward URL（尽力而为；抽不到就回退到 curated 列表）
async function searchBing(query) {
  const urls = [];
  const html = await fetchText(
    "https://www.bing.com/search?q=" + encodeURIComponent(query + " florr.io guide"),
    12000
  );
  if (!html) return urls;
  const re = /https?:\/\/[^\s"'<>]+/g;
  let m;
  while ((m = re.exec(html))) {
    const u = m[0];
    if (/bing\.com|microsoft\.com|msn\.com/.test(u)) continue;
    if (/\.(css|js|png|jpg|jpeg|gif|xml|json|ico)$/i.test(u)) continue;
    if (u.length > 250) continue;
    urls.push(u);
  }
  return urls.slice(0, 6);
}

// 已知高质量攻略源（Bing 抽不到时也能保底）
const CURATED = {
  "florr.io": [
    "https://gamocean.com/game/florr-io",
    "https://www.cnblogs.com/ljzhh/articles/17626414.html",
    "https://iogameguide.com/guides/florr-io-guide.html",
    "https://www.acgo.cn/discuss/rest/93160",
    "https://down.7po.com/apps/19192.html",
  ],
};

function deriveTitle(u, text) {
  const m = text.match(/(?:<title>|title:\s*)([^<\n]{4,60})/i);
  const base = (m ? m[1] : u).replace(/\s+/g, " ").trim();
  return `联网攻略·${base}`.slice(0, 80);
}

export async function refreshGuides(game, { queries = [], topN = 5, perChars = 1400 } = {}) {
  const urls = new Set(CURATED[game] || []);
  for (const q of queries) {
    for (const u of await searchBing(q)) urls.add(u);
  }
  let added = 0;
  for (const u of [...urls].slice(0, topN + queries.length)) {
    const text = await fetchText(u);
    if (!text || text.length < 300) continue;
    const body = text.length > perChars ? text.slice(0, perChars) + "…" : text;
    await addGuide(game, { title: deriveTitle(u, text), source: u, text: body });
    added++;
  }
  return added;
}

// CLI 直跑
if (import.meta.url === `file://${process.argv[1]}`) {
  const game = process.argv[2] || "florr.io";
  const queries = process.argv.slice(3);
  console.log(`[guides] 联网查攻略：${game}${queries.length ? " 关键词=" + queries.join("/") : ""}`);
  const n = await refreshGuides(game, { queries, topN: 5 }).catch((e) => {
    console.error("[guides] 失败：", e.message);
    return 0;
  });
  console.log(`[guides] 已写入 ${n} 份攻略 → ${guideDir(game)}`);
}
