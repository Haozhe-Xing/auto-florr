// 通用探测器：不认识任何具体游戏，只依赖可测量的机制。
// 产出 spec：观测通道 / 动作通道 / 通道来源 / 分数候选 / 空闲自变 / 时间压力 / 可点击元素
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const md5 = (s) => crypto.createHash("md5").update(String(s || "")).digest("hex");

let HASH_SEQ = 0;

/**
 * 状态指纹 = 视口截图的字节哈希。
 * 实测依据：CSS/SVG 绘制的棋盘改状态时会复用节点、innerText 不变（tictactoe 点击落子 n 恒为 216），
 * 而同一画面重复截图字节完全一致（4 次空闲 md5 全等）。
 */
export async function hash(page) {
  // 每次用全新文件名并读完即删：循环复用文件名会读到上上次的残留字节，把"在动"误判成"静止"
  fs.mkdirSync("/tmp/team-game", {recursive:true});
  const p = `/tmp/team-game/.hash-${process.pid}-${HASH_SEQ++}.png`;
  try {
    await page.screenshot({ path: p });
    const h = md5(fs.readFileSync(p));
    try { fs.unlinkSync(p); } catch {}
    return h;
  } catch { return "hash-error"; }
}

/**
 * 等待画面稳定：连续两次采样哈希相同即认为稳定。
 * 这是"动作是否落地"能判准的前提——不做稳定采样会把上一步动画的尾帧误判成本步生效。
 */
export async function settle(page, maxMs = 1600, interval = 140) {
  const t0 = Date.now();
  let prev = await hash(page);
  let h = prev;
  while (Date.now() - t0 < maxMs) {
    await page.waitForTimeout(interval);
    h = await hash(page);
    if (h === prev) return { hash: h, stable: true, ms: Date.now() - t0 };
    prev = h;
  }
  return { hash: h, stable: false, ms: Date.now() - t0 };
}

// ── 页内：文本/分数候选/可点击元素/画布/输入框 ──────────────────────────────
const SCAN_FN = () => {
  const vis = (e) => {
    if (!e) return false;
    const r = e.getBoundingClientRect();
    return r.width > 4 && r.height > 4 && e.offsetParent !== null;
  };
  const txt = (document.body.innerText || "").replace(/[ \t]+/g, " ").trim();

  const labeled = [];
  const re = /([A-Za-z\u4e00-\u9fa5][A-Za-z\u4e00-\u9fa5 \/]{0,16})[ \t]*[:：]?[ \t]*(-?\d+(?:[.,]\d+)?)/g;
  let m;
  while ((m = re.exec(txt)) && labeled.length < 30) {
    const label = m[1].trim();
    const val = Number(String(m[2]).replace(",", "."));
    if (label.length && Number.isFinite(val)) labeled.push({ label, val });
  }
  const bare = (txt.match(/(?<![\w.])\d+(?:\.\d+)?(?![\w.])/g) || []).slice(0, 24).map(Number);

  const clickables = Array.from(document.querySelectorAll("button,a,[role=button],input[type=button],input[type=submit],[class*=btn],[class*=button]"))
    .filter(vis)
    .map((e) => {
      const r = e.getBoundingClientRect();
      const label = (e.getAttribute("aria-label") || e.textContent || e.value || "").replace(/\s+/g, " ").trim().slice(0, 40);
      return { label, tag: e.tagName.toLowerCase(), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: Math.round(r.width), h: Math.round(r.height), area: Math.round(r.width * r.height) };
    })
    .filter((c) => c.w > 8 && c.h > 8)
    .sort((a, b) => b.area - a.area)
    .slice(0, 14)
    .map((c, i) => ({ ...c, i }));

  const inputs = Array.from(document.querySelectorAll("input,textarea"))
    .filter(vis)
    .filter((e) => !["hidden", "checkbox", "radio", "range", "file", "submit", "button"].includes(e.type))
    .map((e) => {
      const r = e.getBoundingClientRect();
      return { tag: e.tagName.toLowerCase(), type: e.type || "", w: Math.round(r.width), cy: Math.round(r.y + r.height / 2) };
    });

  const canvases = Array.from(document.querySelectorAll("canvas"))
    .filter((c) => c.width > 20 && c.height > 20)
    .map((c) => {
      const r = c.getBoundingClientRect();
      return { w: c.width, h: c.height, cw: Math.round(r.width), ch: Math.round(r.height), x: Math.round(r.x), y: Math.round(r.y) };
    });

  // 通用网格读取：等尺寸重复子元素构成的棋盘，不依赖任何游戏知识
  const grid = (() => {
    const cands = Array.from(document.querySelectorAll("div,ul,section,table,tbody"));
    for (const el of cands) {
      const kids = Array.from(el.children);
      if (kids.length < 6 || kids.length > 100) continue;
      const rs = kids.map((k) => k.getBoundingClientRect());
      if (rs.some((r) => r.width < 8 || r.height < 8)) continue;
      const w = rs[0].width, h = rs[0].height;
      if (!rs.every((r) => Math.abs(r.width - w) < 8 && Math.abs(r.height - h) < 8)) continue;
      const rows = [...new Set(rs.map((r) => Math.round(r.y)))].sort((a, b) => a - b);
      const cols = [...new Set(rs.map((r) => Math.round(r.x)))].sort((a, b) => a - b);
      if (rows.length < 2 || cols.length < 2) continue;
      if (rows.length * cols.length !== kids.length) continue;
      const cells = kids.map((k, i) => {
        const cs = getComputedStyle(k);
        // 选中/光标态：描边或边框与多数格不同。不认 class 名，只认渲染结果。
        const hi = `${cs.outlineWidth}|${cs.outlineColor}|${cs.borderTopWidth}|${cs.borderTopColor}`;
        return { i, t: (k.textContent || "").trim().slice(0, 3), bg: cs.backgroundColor, hi, r: Math.round(rs[i].y), c: Math.round(rs[i].x) };
      });
      return { n: kids.length, rows: rows.length, cols: cols.length, cells, rowAt: rows, colAt: cols };
    }
    return null;
  })();

  return { text: txt.slice(0, 1200), labeled, bare, clickables, inputs, canvases, grid, viewport: { w: innerWidth, h: innerHeight } };
};

export async function scan(page) {
  try { return await page.evaluate(SCAN_FN); } catch { return null; }
}

// ── 棋面探测：等大格子阵列 ────────────────────────────────────────────────
// 真站点把游戏画在页面正中，左右是广告/侧栏。坐标若按"整页 0-1000"归一化，
// 点就会落到棋盘外（实测井字棋 4 拍全落在 (316,141) 这种棋盘外的空白上，
// distinctStates 恒为 1）。这里的判据完全结构性：一个容器里有 ≥4 个同尺寸的
// 可点兄弟元素、铺满自身包围盒、且行列都 ≥2 —— 这就是一块格子棋面。
// 不认识任何具体游戏，也不读游戏名。
const BOARD_FN = () => {
  const vw = innerWidth, vh = innerHeight;
  const hosts = [...document.querySelectorAll("div,ul,ol,table,tbody,section,main,form")];
  const cluster = (vals, tol) => {
    const out = [];
    for (const v of vals.slice().sort((a, b) => a - b)) {
      if (!out.length || v - out[out.length - 1] > tol) out.push(v);
      else out[out.length - 1] = (out[out.length - 1] + v) / 2;
    }
    return out;
  };
  let best = null;
  for (const el of hosts) {
    // 两级嵌套的格子（tbody>tr>td 的棋盘）在"孙辈"这一层才是格子；
    // 单层容器只有 9 个 <tr>（cols=1）会被误拒。
    for (const depth of [1, 2]) {
    const kids = depth === 1 ? [...el.children] : [...el.children].flatMap((k) => [...k.children]);
    if (kids.length < 4 || kids.length > 240) continue;
    const rs = kids
      .map((k) => ({ r: k.getBoundingClientRect(), cur: getComputedStyle(k).cursor }))
      .filter((k) => k.r.width >= 14 && k.r.height >= 14 && k.r.width < vw * 0.9 && k.r.height < vh * 0.9)
      .map((k) => k.r);
    if (rs.length < 4) continue;
    const meanW = rs.reduce((a, r) => a + r.width, 0) / rs.length;
    const meanH = rs.reduce((a, r) => a + r.height, 0) / rs.length;
    if (rs.some((r) => Math.abs(r.width - meanW) > meanW * 0.3 || Math.abs(r.height - meanH) > meanH * 0.3)) continue;
    const bx = Math.min(...rs.map((r) => r.left)), by = Math.min(...rs.map((r) => r.top));
    const bw = Math.max(...rs.map((r) => r.right)) - bx, bh = Math.max(...rs.map((r) => r.bottom)) - by;
    if (bw < 80 || bh < 80) continue;
    if (by < -5 || bx < -5 || by + bh > vh + 5) continue;          // 棋面必须在当前视口内
    if (bw * bh > vw * vh * 0.75) continue;                       // 整页包裹层不是棋面
    const cover = rs.reduce((a, r) => a + r.width * r.height, 0) / (bw * bh);
    if (cover < 0.45) continue;                                    // 必须基本铺满
    const cols = cluster(rs.map((r) => r.left + r.width / 2), meanW * 0.5);
    const rows = cluster(rs.map((r) => r.top + r.height / 2), meanH * 0.5);
    if (rows.length < 2 || cols.length < 2) continue;               // 竖排菜单不是棋面
    if (rows.length * cols.length > rs.length * 1.6) continue;      // 行列数与格子数对不上
    // 格子可以小到 14px（扫雷初级一格 16px），但只有"格子数 ≥ 36 的真棋盘"才豁免；
    // 大格子页脚/工具条（>28px）不受这条限制。
    if ((meanW < 28 || meanH < 28) && rows.length * cols.length < 36) continue;
    const area = bw * bh;
    if (!best || area > best.area) {
      best = {
        area: Math.round(area), x: Math.round(bx), y: Math.round(by),
        w: Math.round(bw), h: Math.round(bh),
        rows: rows.length, cols: cols.length, n: rs.length,
        cw: Math.round(meanW), ch: Math.round(meanH),
      };
    }
    }
  }
  return best;
};

export async function detectBoard(page) {
  try { return await page.evaluate(BOARD_FN); } catch { return null; }
}

// ── 主按钮探测 ────────────────────────────────────────────────────────────
// 真站点（尤其是 io 类）进门要先点一个 CTA：Play / 开玩 / 开始 / 单人。
// 这跟"点棋盘格子"是两回事，侦察员经常给不出坐标（它只会说"这是射击游戏"），
// 于是整局停在菜单上。判据是纯文本的结构规则，不认识任何具体游戏。
const CTA_FN = () => {
  const re = /^(play|start|play now|start game|quick play|quick start|single ?player|solo|join|spawn|enter|开玩|开始|开始游戏|快速开始|单人|进入游戏|点击开始)/i;
  const els = [...document.querySelectorAll("button,a,[role=button],input[type=button],input[type=submit],div,span")]
    .filter((e) => {
      const r = e.getBoundingClientRect();
      if (r.width < 60 || r.height < 24 || r.width > innerWidth * 0.9) return false;
      if (r.top < 0 || r.left < 0 || r.bottom > innerHeight) return false;
      const st = getComputedStyle(e);
      if (st.visibility === "hidden" || st.display === "none" || Number(st.opacity) < 0.3) return false;
      const t = (e.getAttribute("aria-label") || e.textContent || "").replace(/\s+/g, " ").trim();
      return t.length >= 2 && t.length <= 18 && re.test(t);
    })
    .map((e) => ({ r: e.getBoundingClientRect(), t: (e.textContent || "").trim().slice(0, 18) }))
    .sort((a, b) => b.r.width * b.r.height - a.r.width * a.r.height);
  if (!els.length) return null;
  const r = els[0].r;
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), label: els[0].t };
};

export async function primaryCTA(page) {
  try { return await page.evaluate(CTA_FN); } catch { return null; }
}

const DISMISS_FN = () => {
  const re = /^(×|✕|✖|✗|close|skip|no thanks|not now|continue|got it|ok|okay|accept|agree|i agree|i understand|allow all|allow|consent|start|play|begin|new game|start game|play now|start test|let's go|yes)$/i;
  const els = Array.from(document.querySelectorAll("button,a,[role=button],[class*=btn],[class*=button],[class*=close]"))
    .filter((e) => {
      if (e.offsetParent === null) return false;
      const r = e.getBoundingClientRect();
      return r.width > 6 && r.height > 6;
    });
  const hit = els.filter((e) => {
    const t = (e.getAttribute("aria-label") || e.textContent || "").replace(/\s+/g, " ").trim();
    return t && t.length <= 24 && re.test(t);
  });
  const done = [];
  for (const e of hit.slice(0, 2)) {
    try { e.click(); done.push((e.textContent || e.getAttribute("aria-label") || "").trim().slice(0, 20)); } catch {}
  }
  return done;
};

// 用规范名而不是符号/字母本身：模型对 {"key":" "} 这种输出理解很差
const KEY_CANON = { " ": "Space", Enter: "Enter", a: "KeyA", z: "KeyZ" };
const KEY_LABEL = { Space: "空格（常见于确认/切换/动作）", Enter: "回车", KeyA: "字母 A", KeyZ: "字母 Z" };

const TIME_RE = /time|timer|秒|时间|remain|left|countdown/i;

async function detectTimePressure(page) {
  const a = await scan(page);
  await page.waitForTimeout(1250);
  const b = await scan(page);
  if (!a || !b) return { timePressure: false, evidence: null };
  for (const x of a.labeled) {
    const y = b.labeled.find((k) => k.label === x.label);
    if (!y) continue;
    const drop = x.val - y.val;
    if (drop >= 0.5 && drop <= 90 && TIME_RE.test(x.label)) {
      return { timePressure: true, evidence: `${x.label} ${x.val}→${y.val}` };
    }
  }
  return { timePressure: false, evidence: null };
}

export const GENRE_CN = {
  planning: "规划型：只在你动作后状态才变，可以慢慢想，重点是为之后几步留余地",
  realtime: "实时型：你不操作它自己也在变，动作必须快，优先级是不立刻死",
  precision: "精准型：限时内用指针对准目标，落点准不准比想得多细更重要",
  selection: "选择型：从画面上的候选项里挑一个，通常没有时间压力，重点是判断哪个候选收益最高",
  language: "语言型：需要输入文字，重点是输入的内容正确",
};

export function genreOf(spec) {
  if (spec.hasTextInput) return "language";
  const idle = !!spec.idleChange, tp = !!spec.timePressure;
  if (spec.channel === "keys") return idle ? "realtime" : "planning";
  if (spec.channel === "pointer") return tp ? "precision" : "selection";
  if (idle && tp) return "precision";
  if (idle) return "realtime";
  return "selection";
}

/**
 * 探测流程：
 *  1) 载入并等稳定 → 2) 通用遮挡层处理 → 3) 空闲自变 → 4) 时间压力
 *  5) 动作通道：稳定页用"按键/点击是否真的改变画面"实测；持续动画页无法实测，退化先验并标注来源
 */
export async function probe(page, url) {
  const t0 = Date.now();
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForTimeout(1200);

  // ★ 空闲检测必须抢在"画面还活着"的时候做：
  // 实测 runner 这类实时游戏无人操作 2~4 秒就撞死，晚采只能采到死局（表现为“静止”）。
  // 稳定页面会在 2 次采样内返回（约 0.2~0.3 秒），不会拖慢回合制游戏。
  const idleA = await settle(page, 1000, 150);
  const idleChange = !idleA.stable;

  let title = "";
  try { const t = page.title ? page.title() : ""; title = String(t && typeof t.then === "function" ? await t : t || ""); } catch {}
  if (!title) { try { title = String(await page.evaluate(() => document.title || "")); } catch {} }

  let dismissed = [];
  try { await page.keyboard.press("Escape"); } catch {}
  await page.waitForTimeout(200);
  try { dismissed = await page.evaluate(DISMISS_FN); } catch {}
  await page.waitForTimeout(400);

  const s0 = await scan(page);
  const vp = (s0 && s0.viewport) || { w: 1280, h: 800 };

  // 结构面：棋面或大画布。先于通道判定算好——有结构面的页面，键盘命中多半
  // 打在广告/焦点/动画上，不能作为 keys 的证据（同一站点两次探测一会 keys 一会 pointer，
  // 根因就是广告位被键盘实测"改变了画面"）。
  const board0 = await detectBoard(page);
  const structuredSurface = !!board0 ||
    ((s0?.canvases || []).some((c) => c.cw > 340 && c.cw * c.ch > 0.2 * vp.w * vp.h));

  let channel = "unknown";
  let channelSource = "none";
  const effectiveKeys = [];
  let pointerEvidence = null;

  if (!idleChange) {
    // 顺序：先指针（点一下画面，位置变化即认可），再按键（要过三道护栏）
    for (const [fx, fy] of [[0.5, 0.5], [0.35, 0.42]]) {
      const h0 = (await settle(page, 900, 120)).hash;
      try { await page.mouse.click(Math.round(vp.w * fx), Math.round(vp.h * fy), { label: "probe" }); } catch { continue; }
      const h1 = (await settle(page, 900, 120)).hash;
      if (h1 !== h0) { pointerEvidence = [fx, fy]; break; }
    }

    if (!pointerEvidence) {
      // 不只测四个方向：有些游戏的主操作是"确认/切换"类按键。
      // 这些键同样只能用"按两次产生不同状态"来证实，名称不参与判断。
      const CANDS = ["ArrowUp", "ArrowLeft", "ArrowDown", "ArrowRight", " ", "Enter", "a", "z"];
      const hits = [];
      for (const k of CANDS) {
        const pre = await page.evaluate(() => {
          const a = document.activeElement;
          return { y: Math.round(window.scrollY), act: a ? a.tagName + "|" + (a.id || a.className || "").slice(0, 20) : "-" };
        }).catch(() => ({ y: 0, act: "-" }));
        const h0 = (await settle(page, 700, 120)).hash;
        try { await page.keyboard.press(k); } catch { continue; }
        const h1 = (await settle(page, 700, 120)).hash;
        const post = await page.evaluate(() => {
          const a = document.activeElement;
          return { y: Math.round(window.scrollY), act: a ? a.tagName + "|" + (a.id || a.className || "").slice(0, 20) : "-" };
        }).catch(() => ({ y: 0, act: "-" }));
        if (post.act !== pre.act) continue;                        // 焦点移动 ≠ 游戏输入
        if (post.y !== pre.y) {                                     // 页面滚动 ≠ 游戏输入
          await page.evaluate((y) => window.scrollTo(0, y), pre.y).catch(() => {});
          await page.waitForTimeout(180);
          continue;
        }
        if (h1 === h0) continue;
        try { await page.keyboard.press(k); } catch { continue; }   // 同键再按：真输入会继续推进
        const h2 = (await settle(page, 700, 120)).hash;
        if (h2 !== h1) { hits.push(k); if (hits.length >= 3) break; }
      }
      if (hits.length && !structuredSurface) { channel = "keys"; channelSource = "effect"; effectiveKeys.push(...hits); }
    }
    // 结构面存在但两种实测都没通过：pointer 是唯一说得通的解释
    if (channel === "unknown" && structuredSurface) { channel = "pointer"; channelSource = "structure"; }
    // 都没有证据但页面有主输入框：打字型（速算/问答）
    if (channel === "unknown" && ((s0?.inputs || []).some((i) => i.w >= 100))) {
      channel = "typing"; channelSource = "input";
    }
  } else {
    // 持续动画：像素层面任何输入都"看起来有效"，实测不可行，用结构性先验并标注来源
    const canvas = (s0 && s0.canvases && s0.canvases.length) || 0;
    const fewClickables = ((s0 && s0.clickables) || []).length <= 3;
    if (structuredSurface) { channel = "pointer"; channelSource = "prior"; }
    else if (canvas && fewClickables) { channel = "keys"; channelSource = "prior"; }
    else if (canvas) { channel = "pointer"; channelSource = "prior"; }
    else { channel = "keys"; channelSource = "prior"; }
  }

  const tp = await detectTimePressure(page);

  if (pointerEvidence && channel !== "keys") { channel = "pointer"; channelSource = "effect"; }
  const s3 = await scan(page);
  const board = board0 ?? (await detectBoard(page));
  const spec = {
    url,
    host: (() => { try { return new URL(url).host; } catch { return url; } })(),
    title,
    viewport: vp,
    canvases: (s3 && s3.canvases) || [],
    hasCanvas: !!((s3 && s3.canvases) || []).length,
    board,
    channel,
    channelSource,
    effectiveKeys,
    keyActions: effectiveKeys
      .filter((k) => !/^Arrow/.test(k))
      .map((k) => ({ key: KEY_CANON[k] || k, label: KEY_LABEL[KEY_CANON[k] || k] || k })),
    keymap: { up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight" },
    pointerEvidence,
    idleChange,
    timePressure: tp.timePressure,
    timePressureEvidence: tp.evidence,
    hasTextInput: ((s3 && s3.inputs) || []).some((i) => i.w >= 100 && i.cy > vp.h * 0.2 && i.cy < vp.h * 0.95),
    scoreCandidates: Array.from(new Set(((s3 && s3.labeled) || []).map((x) => x.label))).slice(0, 14),
    clickables: (s3 && s3.clickables) || [],
    dismissed,
    probeMs: Date.now() - t0,
    probedAt: new Date().toISOString(),
  };
  spec.genre = genreOf(spec);
  spec.genreDoc = GENRE_CN[spec.genre];
  return spec;
}

// 同一个 host 下可能挂多个游戏（本地服务器就是如此），缓存键必须带路径
export function specKey(url) {
  try { const u = new URL(url); return (u.host + u.pathname).replace(/\/+$/, ""); } catch { return String(url); }
}

export function saveSpec(root, spec) {
  const dir = path.join(root, "specs");
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, specKey(spec.url).replace(/[^a-z0-9.-]/gi, "_") + ".json");
  fs.writeFileSync(p, JSON.stringify(spec, null, 1));
  return p;
}

export function loadSpec(root, url) {
  const p = path.join(root, "specs", specKey(url).replace(/[^a-z0-9.-]/gi, "_") + ".json");
  try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; }
}
