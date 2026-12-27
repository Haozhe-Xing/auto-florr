// v2 驱动：spec 驱动，零游戏专用分支。
// 角色：侦察员（探测+看画面定通道/开局）→ 决策员 → 操控员 → 校验员（哈希判定是否落地）
// 由 ego-browser 执行：ego-browser nodejs < run.mjs
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const ROOT = "__HOME__/.dsh/team-game/v2";
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, "run.json"), "utf8"));
const GW = await import("file://" + path.join(ROOT, "lib/gw.mjs"));
const VIEW = await import("file://" + path.join(ROOT, "lib/view.mjs"));
const P = await import("file://" + path.join(ROOT, "lib/probe.mjs"));

const MODE = CFG.mode ?? "team";
const VERIFY = MODE === "team";          // v2 的 team 自带校验员；teamopen 关掉它做对照
const STEPS = Number(CFG.steps ?? 24);
const MAX_MS = Number(CFG.maxMs ?? 600000);
const md5 = (s) => crypto.createHash("md5").update(String(s || "")).digest("hex");

const host = (() => { try { return new URL(CFG.url).host; } catch { return CFG.url; } })();
const name = CFG.name || host.replace(/^www\./, "").split(".")[0];
const stamp = new Date().toISOString().replace(/[-:.]/g, "").slice(0, 14);
const VARIANT = CFG.variant ? "-" + CFG.variant : "";
const runId = `${name}-${MODE}${VARIANT}-${stamp}`;
fs.mkdirSync(path.join(ROOT, "runs"), { recursive: true });
const logPath = path.join(ROOT, "runs", runId + ".jsonl");
const recs = [];
const say = (o) => { fs.appendFileSync(logPath, JSON.stringify(o) + "\n"); recs.push(o); };

const t0 = Date.now();
const task = await taskSpace("team-game-v2");
const page = task.page("p1");

// ── 真实页面的同步对话框：仿真环境里没有，真站点上到处都是 ───────────────
// pacman 在局末按任意键会弹 "Are you sure you want to restart?"，dialog 一开，
// evaluate / screenshot 全部挂到超时（15s），整局就废了。这里在每次页面操作前兜一层：
// 出错且错误里带 dialog / unresponsive，就先 dismiss 再重试一次。
// 只重试一次，避免在真的坏页面上无限转。
{
  const raw = {};
  for (const k of ["screenshot", "evaluate", "press", "click"]) raw[k] = page[k].bind(page);
  const wrap = (obj, key, fn) => {
    obj[key] = async (...args) => {
      try {
        return await fn(...args);
      } catch (e) {
        if (!/dialog|PageUnresponsive/i.test(String(e))) throw e;
        try { await page.dismissDialog(); } catch {}
        await page.waitForTimeout(120);
        return await fn(...args);
      }
    };
  };
  for (const k of ["screenshot", "evaluate", "press", "click"]) wrap(page, k, raw[k]);
  for (const k of ["press", "down", "up"]) wrap(page.keyboard, k, page.keyboard[k].bind(page.keyboard));
  try { await page.dismissDialog(); } catch {}   // 清掉上一次会话残留的对话框
}

// ── 1. 侦察：拿 spec（有缓存就复用，保证同一条 URL 的两次运行起点一致） ───────
const cached = CFG.reuseSpec === false ? null : P.loadSpec(ROOT, CFG.url);
let spec = cached;
let probedNow = false;
if (!spec) {
  spec = await P.probe(page, CFG.url);
  P.saveSpec(ROOT, spec);
  probedNow = true;
} else {
  await page.goto(CFG.url, { waitUntil: "domcontentloaded", timeout: 45000 });
  await page.waitForTimeout(2200);
}

// 重新载入：实时游戏在探测期间可能已经撞死，缓存 spec 也可能来自上一次会话
await page.goto(CFG.url, { waitUntil: "domcontentloaded", timeout: 45000 });
await page.waitForTimeout(1400);

const genreDoc = (() => {
  try { return fs.readFileSync(path.join(ROOT, "strategy", "generic", spec.genre + ".md"), "utf8").slice(0, 1800); } catch { return ""; }
})();

// ── 2. 侦察员（模型）：只在"通道是猜的/页面停在菜单"时才用一次 ──────────────
async function scout(img, mime, scanData) {
  const sys = [
    "你看一个网页游戏的画面，判断两件事。",
    "输出 JSON：{\"channel\":\"keys|pointer|typing|unknown\",\"startClick\":{\"x\":0-1000,\"y\":0-1000}|null,\"why\":\"不超过20字\"}",
    "channel：靠方向键或键盘选 keys；靠鼠标点画面选 pointer；要打字选 typing；判断不了选 unknown。",
    "startClick：若画面停在开始/难度/选人/教程入口，给出应点位置的归一化坐标（0-1000）；已能直接玩就填 null。",
  ].join("\n");
  const list = (scanData?.clickables || []).slice(0, 8)
    .map((c) => `[${c.i}] "${c.label}" 中心(${Math.round(c.x / scanData.viewport.w * 1000)},${Math.round(c.y / scanData.viewport.h * 1000)}) ${c.w}x${c.h}`).join("\n");
  const user = [
    GW.textPart(`页面文字：${(scanData?.text || "").slice(0, 500)}\n\n可见可点击元素（坐标为 0-1000）：\n${list || "（无）"}`),
    img ? GW.imgPart(img, mime) : null,
  ].filter(Boolean);
  const r = await GW.chat({ messages: [{ role: "system", content: sys }, { role: "user", content: user }], max_tokens: 120 });
  return { obj: GW.parseJSON(r.text), raw: r.text.trim().slice(0, 160), ms: r.ms };
}

let scoutInfo = null;
if (MODE !== "random" && !spec.idleChange && (spec.channelSource !== "effect" || spec.channel === "unknown" || probedNow && CFG.scout !== false)) {
  const s = await P.scan(page);
  const img = await VIEW.grabScreen(page, 720);
  const sc = await scout(img, "jpeg", s).catch(() => null);
  if (sc && sc.obj) {
    scoutInfo = { channel: sc.obj.channel, start: sc.obj.startClick, why: sc.obj.why, ms: sc.ms };
    if (["keys", "pointer", "typing"].includes(sc.obj.channel) && sc.obj.channel !== spec.channel) {
      spec.channel = sc.obj.channel;
      spec.channelSource = "scout";
    }
    if (sc.obj.startClick) {
      const x = Math.round(Number(sc.obj.startClick.x) / 1000 * spec.viewport.w);
      const y = Math.round(Number(sc.obj.startClick.y) / 1000 * spec.viewport.h);
      if (Number.isFinite(x) && Number.isFinite(y)) {
        await page.mouse.click(x, y, { label: "scout-start" }).catch(() => {});
        await page.waitForTimeout(1400);
      }
    }
    // 开局后重测时间压力（限时游戏往往在开始后才出现计时）
    const a = await P.scan(page);
    await page.waitForTimeout(1200);
    const b = await P.scan(page);
    if (a && b) {
      for (const x of a.labeled) {
        const y = b.labeled.find((k) => k.label === x.label);
        if (y && x.val - y.val >= 0.5 && x.val - y.val <= 90 && /time|timer|秒|时间|remain|left|countdown/i.test(x.label)) {
          spec.timePressure = true; spec.timePressureEvidence = `${x.label} ${x.val}→${y.val}`; break;
        }
      }
    }
    spec.genre = P.genreOf(spec);
    spec.genreDoc = P.GENRE_CN[spec.genre];
    P.saveSpec(ROOT, spec);
  }
}

const genreMd = (() => {
  try { return fs.readFileSync(path.join(ROOT, "strategy", "generic", spec.genre + ".md"), "utf8").slice(0, 1600); } catch { return genreDoc; }
})();

// ── 3. 角色 prompt：全部从 spec 生成 ────────────────────────────────────────
const KEYS_EXTRA = (spec.keyActions || []);
// 坐标契约按观测面决定：画布游戏用画布像素（页面文字里出现的坐标就是画布像素，
// 用 0-1000 归一化会和它冲突——实测模型照抄 HUD 里的 160,90 导致 6 次点击只中 1 次）。
let CANVAS = null;
// 观测面优先级：画布像素 > 棋面归一化 > 整页归一化。
// 真站点把游戏夹在广告中间，整页归一化等于把坐标偏出一整个棋盘。
const BOARD = spec.board && spec.board.n ? spec.board : null;

// 页面上的 canvas 不止一个：广告位也常常是 canvas（300×150 贴在左上角）。
// 取"最大且够大"的那个当游戏画布；全都太小就当作没有画布——否则坐标会被
// 广告画布的局部坐标系接走，实测 FPS 的 6 次点击全落在左上角广告上。
function pickCanvas(s) {
  const vp = spec.viewport;
  return (s?.canvases || [])
    // 300×150 / 300×250 一类是 IAB 广告位，webgame 的画布不会这么小；
    // 面积还必须占视口两成以上，否则动画横幅会被当成游戏画布
    .filter((c) => c.cw > 340 && c.cw * c.ch >= 0.2 * vp.w * vp.h)
    .sort((a, b) => b.cw * b.ch - a.cw * a.ch)[0] || null;
}
function spaceText() {
  const ptr = CANVAS
    ? `点击：{"x":0-${CANVAS.w},"y":0-${CANVAS.h}}（单位=画布像素，画布宽 ${CANVAS.w} 高 ${CANVAS.h}，左上为 0,0）`
    : BOARD
      ? `点击：{"x":0-1000,"y":0-1000}（归一化到**棋面**，不是整页：这是一块 ${BOARD.rows} 行 × ${BOARD.cols} 列的格子盘。` +
        `第 r 行第 c 列的中心 ≈ {"x":${Math.round((0.5 * 1000) / BOARD.cols)} 起、每列 +${Math.round(1000 / BOARD.cols)}}，` +
        `{"y":${Math.round((0.5 * 1000) / BOARD.rows)} 起、每行 +${Math.round(1000 / BOARD.rows)}}，行列从 0 数；` +
        `有些格子是空的/不可下的，点了没反应很正常）`
      : `点击：{"x":0-1000,"y":0-1000}（0,0=画面左上，1000,1000=右下）`;
  if (spec.channel === "keys") {
    return `方向：{"move":"up|down|left|right"}` + (KEYS_EXTRA.length ? `；另外实测这些键也会改变局面，可直接用：${KEYS_EXTRA.map((k) => `{"key":"${k.key}"}（${k.label}）`).join(" / ")}` : "");
  }
  if (spec.channel === "typing") {
    return `主输入：{"type":"要打的文字或数字"}（直接打进页面输入框，答对自动判定）；开始/重开等按钮用点击：${ptr}`;
  }
  if (spec.channel === "pointer") return ptr + `；如果目标需要拖动（发牌/移牌/把物件挪到另一处），拖拽：{"drag":{"from":{"x":起点x,"y":起点y},"to":{"x":终点x,"y":终点y}}}；按住某处不放：{"hold":{"x":..,"y":..},"ms":300}`;
  return `方向 {"move":"up|down|left|right"} 或 ${ptr}`;
}

// 页面上真实存在的可点控件（菜单、按钮）。DOM 类游戏的入口和菜单项都在这，
// 而它们在"整页归一化坐标"里没有任何参照——模型只能瞎猜。
// 只在没有画布、没有棋面时给：这两种观测面已经自带坐标参照。
// 惰性求值：CANVAS 每步都会被 pickCanvas 重算。
function clickText(s) {
  // 控件坐标必须换算到"当前点击参照系"里：画布页用画布像素，棋面页用棋面归一化，
  // 否则两套坐标并存，模型必错。全屏背景 canvas 的页面（io 类菜单）照样能用。
  const cv = CANVAS;
  const toXY = (c) => {
    if (cv) return [Math.round((c.x + c.w / 2 - cv.x) * (cv.cw / cv.w)), Math.round((c.y + c.h / 2 - cv.y) * (cv.ch / cv.h))];
    return [Math.round(((c.x + c.w / 2) / spec.viewport.w) * 1000), Math.round(((c.y + c.h / 2) / spec.viewport.h) * 1000)];
  };
  const rows = (s?.clickables || spec.clickables || [])
    .filter((c) => c.label && c.label.length <= 24 && c.w >= 40 && c.h >= 20 && c.y >= 0 && c.y < spec.viewport.h)
    .slice(0, 8)
    .map((c) => {
      const [x, y] = toXY(c);
      return `- "${String(c.label).slice(0, 20)}" @ {"x":${x},"y":${y}}`;
    });
  return rows.length ? `\n【页面上实测可点的控件】（标签 @ 坐标，坐标与上面"点击"用的是同一参照系；入口通常就在这几项里）\n${rows.join("\n")}` : "";
}

function deciderSys(s) {
  return [
    `你是「决策员」。游戏标题：${spec.title || name}。`,
    `机制：${spec.genreDoc}`,
    `可用动作：${spaceText()}`,
    clickText(s),
    (spec.channel === "keys" ? "\n需要连续动作时，可以给一小段序列：{\"moves\":[\"down\",\"down\",\"left\"],\"why\":\"...\"}（最多 3 个，按顺序执行）。实时游戏请优先用序列，减少来回次数。" : ""),
    genreMd ? `\n【本类型通用原则】\n${genreMd}` : "",
    "\n输出必须带 why：一句话说明这一步要达到什么（不超过 16 字），下一步会看到它，用来保持目标一致。",
    "\n只输出一个 JSON 对象，不要解释、不要 markdown 代码块。",
  ].join("\n");
}

const HIST = [];
const histText = (n = 4) => HIST.slice(-n).map((h) => `第${h.i}步 ${h.action}${h.why ? `（意图：${h.why}）` : ""}${h.bad ? "（无效）" : ""}`).join("；") || "（还没有动作）";

/** 把 DOM 网格压成等宽字符图：底色与"占多数的底色"不同记 *，有文字记该文字，其余 . */
function gridText(g) {
  if (!g || g.n > 64) return "";
  const tally = new Map();
  for (const c of g.cells) tally.set(c.bg, (tally.get(c.bg) || 0) + 1);
  const base = [...tally.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const htally = new Map();
  for (const c of g.cells) htally.set(c.hi, (htally.get(c.hi) || 0) + 1);
  const hbase = [...htally.entries()].sort((a, b) => b[1] - a[1])[0][0];
  const mark = (c) => (c.t ? c.t[0] : c.hi !== hbase ? "@" : c.bg !== base ? "*" : ".");
  const lines = [];
  for (let r = 0; r < g.rows; r++) {
    const line = [];
    for (let cc = 0; cc < g.cols; cc++) {
      const y = g.rowAt[r], x = g.colAt[cc];
      const cell = g.cells.find((k) => Math.abs(k.r - y) < 6 && Math.abs(k.c - x) < 6);
      line.push(cell ? mark(cell) : "?");
    }
    lines.push(line.join(" "));
  }
  return `棋盘 ${g.rows}行x${g.cols}列（* = 底色与其他格不同/已激活，@ = 描边不同（通常是光标或选中），数字或字母 = 格内文字，. = 普通格）：\n${lines.join("\n")}`;
}

function obsText(s) {
  const sc = (s?.labeled || []).slice(0, 8).map((x) => `${x.label}=${x.val}`).join(" ");
  const lines = [
    `画面文字：${(s?.text || "").slice(0, 420)}`,
    gridText(s?.grid),
    sc ? `可读数值：${sc}` : "",
    `最近动作：${histText()}`,
  ];
  // 停滞检测：指标连续 4 步没变，说明当前策略不奏效，必须显式告诉决策员
  const pick = pickScore();
  if (pick.label) {
    const vals = (series.get(pick.label) || []).slice(-5);
    if (vals.length >= 4 && new Set(vals.slice(-4)).size === 1) {
      lines.push(`⚠️ 指标 ${pick.label} 已经连续 4 步停在 ${vals[vals.length - 1]}，你现在的做法没有产生效果。必须换一类动作（例如改用切换/确认键，或换一个区域）。如果目标看着需要拖动（点了没反应、牌/物件在两处之间），试一次 drag 拖拽，不要继续点击同一处。`);
    }
  }
  return lines.filter(Boolean).join("\n");
}

async function call(sys, user, maxTokens) {
  const r = await GW.chat({ messages: [{ role: "system", content: sys }, { role: "user", content: user }], max_tokens: maxTokens });
  return { obj: GW.parseJSON(r.text), raw: r.text.trim().slice(0, 160), ms: r.ms };
}

const OPER_SYS = [
  "你是「操控员」。把决策员的意图落成一次具体输入。",
  `本游戏可用：${spaceText()}`,
  "坐标就按上面给的约定输出，不要做 dpr 换算。",
  "只输出一个 JSON 对象，不要解释。",
].join("\n");

// ── 4. 动作映射（唯一与 spec 相关的地方，且不区分游戏） ─────────────────────
const KEYMAP = { up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight" };
const KEYCODE = { Space: " ", Enter: "Enter", KeyA: "a", KeyZ: "z" };
const DIRS = ["up", "down", "left", "right"];

function toPlan(obj) {
  if (spec.channel !== "keys" || !Array.isArray(obj?.moves)) return null;
  const out = obj.moves.map((m) => ({ move: String(m).toLowerCase() })).filter((m) => KEYMAP[m.move]).slice(0, 3);
  if (!out.length) return null;
  return out.map((m) => ({ move: m.move, key: KEYMAP[m.move] }));
}

function toAction(obj) {
  if (!obj) return null;
  // 设备级原语（Cradle io_env 分类学）：拖拽/长按。确定性执行、不额外调用模型。
  // 只在 pointer 通道开放——keys/typing 游戏沿用原解析，零回归面。
  if (spec.channel === "pointer") {
    const d = obj.drag;
    if (d && d.from && d.to) {
      const [ax, ay, bx, by] = [Number(d.from.x), Number(d.from.y), Number(d.to.x), Number(d.to.y)];
      if ([ax, ay, bx, by].every(Number.isFinite)) return { drag: [{ x: ax, y: ay }, { x: bx, y: by }] };
    }
    const h = obj.hold;
    if (h && Number.isFinite(Number(h.x)) && Number.isFinite(Number(h.y))) {
      return { hold: { x: Number(h.x), y: Number(h.y) }, ms: Math.min(2000, Math.max(50, Number(h.ms) || 300)) };
    }
  }
  if (spec.channel === "typing") {
    const t = String(obj.type ?? "").trim();
    if (t) return { text: t };
    const x = Number(obj.x), y = Number(obj.y);
    if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
    return null;
  }
  if (spec.channel === "keys") {
    const m = String(obj.move || "").toLowerCase();
    if (KEYMAP[m]) return { move: m, key: KEYMAP[m] };
    const k = String(obj.key ?? "");
    const allowed = (spec.keyActions || []).map((x) => x.key);
    if (allowed.includes(k)) return { key: KEYCODE[k] || k, move: null, label: k };
    return null;
  }
  if (spec.channel === "pointer") {
    const x = Number(obj.x), y = Number(obj.y);
    const MX = CANVAS ? CANVAS.w : 1000, MY = CANVAS ? CANVAS.h : 1000;
    return Number.isFinite(x) && Number.isFinite(y) ? { x: Math.max(0, Math.min(MX, x)), y: Math.max(0, Math.min(MY, y)) } : null;
  }
  if (KEYMAP[String(obj.move || "").toLowerCase()]) { const m = obj.move.toLowerCase(); return { move: m, key: KEYMAP[m] }; }
  if (Number.isFinite(Number(obj.x)) && Number.isFinite(Number(obj.y))) return { x: Number(obj.x), y: Number(obj.y) };
  return null;
}

/** 动作坐标 → 视口像素。三套参照系（画布像素 / 棋面归一化 / 整页归一化）统一在这里换算。 */
function toViewport(p) {
  if (CANVAS) {
    const k = CANVAS.cw / CANVAS.w;                 // CSS 尺寸 / 画布像素
    return [CANVAS.x + p.x * k, CANVAS.y + p.y * k];
  }
  if (BOARD) return [BOARD.x + (p.x / 1000) * BOARD.w, BOARD.y + (p.y / 1000) * BOARD.h];
  return [p.x / 1000 * spec.viewport.w, p.y / 1000 * spec.viewport.h];
}

async function act(a) {
  if (!a) return;
  if (a.text) { await page.keyboard.type(String(a.text).slice(0, 24)); return; }
  if (a.key) { await page.keyboard.press(a.key); return; }
  // 长按（Cradle key_hold / mouse_hold）：真的 down → 等 → up，不能拿 click 糊弄
  if (a.hold) {
    const [x, y] = toViewport(a.hold).map(Math.round);
    await page.mouse.move(x, y, { label: "hold:at" });
    await page.mouse.down();
    await page.waitForTimeout(a.ms || 300);
    await page.mouse.up();
    return;
  }
  // 拖拽（ego-browser-core dragAt 的分步序列，真机试出来的）：一步到位会让画布游戏收不到 pointermove
  if (a.drag) {
    const [x0, y0] = toViewport(a.drag[0]).map(Math.round);
    const [x1, y1] = toViewport(a.drag[1]).map(Math.round);
    const steps = 12;
    await page.mouse.move(x0, y0, { label: "drag:from" });
    await page.mouse.down();
    await page.waitForTimeout(120);                  // 按下后先停，让页面进入"拿起"态
    for (let i = 1; i <= steps; i++) {
      await page.mouse.move(Math.round(x0 + ((x1 - x0) * i) / steps), Math.round(y0 + ((y1 - y0) * i) / steps));
      await page.waitForTimeout(16);
    }
    await page.waitForTimeout(260);                  // 松手前 settle，等落位动画
    await page.mouse.up();
    return;
  }
  const [vx, vy] = toViewport(a);
  await page.mouse.click(Math.round(vx), Math.round(vy), { label: "act" });
}

// ── 5. 分数追踪：标签→序列，运行中挑"在涨的那个" ───────────────────────────
const SCORE_RE = /score|point|分|level|combo|streak|hits|correct|match|moves|steps|win|lose|dist|time|lit|safe/i;
const series = new Map();
function trackScore(s) {
  for (const x of (s?.labeled || []).slice(0, 12)) {
    if (!series.has(x.label)) series.set(x.label, []);
    series.get(x.label).push(x.val);
  }
}
function pickScore() {
  let best = null;
  for (const [label, vals] of series) {
    if (vals.length < 2) continue;
    const first = vals[0], last = vals[vals.length - 1];
    const gain = last - first;
    const strong = SCORE_RE.test(label) ? 1 : 0;
    const score = gain * (strong ? 3 : 1);
    if (gain > 0 && (!best || score > best.score)) best = { label, last, gain, score };
  }
  if (best) return { primary: best.last, label: best.label };
  // 没有增长：退化为强关键词的最后一个值
  for (const [label, vals] of series) if (SCORE_RE.test(label) && vals.length) return { primary: vals[vals.length - 1], label };
  return { primary: null, label: null };
}

// 别用裸的"胜/负"：页面上的"反馈"就含"负"，实测把 FPS 在第 2 拍判成已结束。
const OVER_RE = /game over|you win|you lose|you won|you lost|try again|play again|final score|time.?s up|游戏结束|再来一局|胜利|失败|你赢了|你输了/i;

// ── 6. 主循环 ───────────────────────────────────────────────────────────────
let stopped = "steps";
let lastWarn = "";
let lastHash = null;
const seenHash = new Set();

let consecutiveInvalid = 0, revived = false, reviveCount = 0;
for (let i = 0; i < STEPS; i++) {
  if (Date.now() - t0 > MAX_MS) { stopped = "maxMs"; break; }

  const o0 = Date.now();
  const s = await P.scan(page);
  const img = spec.hasCanvas ? await VIEW.grabCanvas(page, 512) : await VIEW.grabScreen(page, 720);
  const mime = spec.hasCanvas ? "png" : "jpeg";
  const obsMs = Date.now() - o0;
  trackScore(s);
  CANVAS = pickCanvas(s);
  if (CFG.debug) console.log("OBS>>>\n" + obsText(s) + "\n<<<OBS");

  // 页面停在入口却没反应：probe 只能判"按一下变不变"，判不出"得先点一下才能开始"。
  // 真站点的入口千奇百怪（Click to Play / 难度 / 选人），这一步就是通用的复苏。
  // 两个触发条件：连续两步没让画面变化，或者走到了第 3 步分数还一直是 0。
  // 后者是真实站点的常态——开场动画让截图一直在变（changed=true），
  // 但游戏根本没开始（pacman 停在 "Click to Play"，5 拍都在"尝试不同方向以启动游戏"）。
  // 分数一直是 0 也可能只是"还没得分"，不能拿来当"停在菜单"的证据
  // （本地 lights 页就被误判过一次：复苏点了画布中心，分数从 7 掉到 2）。
  // 页面文字里有入口文案才动手——这是文本判据，不认识任何具体游戏。
  const entranceText = /click to (play|start)|press (space|start)|start game|play now|new game|开始游戏|新游戏|点击开始|点击屏幕|按空格|开玩|进入游戏|快速开始|点击进入/i.test(s?.text || "");
  const neverScored = i >= 2 && !recs.some((r) => r.score) && entranceText;
  if (reviveCount < 2 && (consecutiveInvalid >= 2 || neverScored) && img) {
    reviveCount++;
    revived = true;
    // random 对照没有模型可用，只做"点画布中心"这一件事——这是环境准备，不是智能，
    // 不给它做就等于让对照队站在菜单页上挨打，比出来的差值全是假的。
    // 入口的三个来源，按可靠性排：画布中心（canvas 游戏入口画在画布里）
    // → 结构主按钮（io 类游戏一定有 Play/开玩）→ 侦察员的目测坐标。
    const sc = MODE === "random" ? null : await scout(img, mime, s).catch(() => null);
    const cv = pickCanvas(s);
    const cta = cv ? null : await P.primaryCTA(page).catch(() => null);
    let at = null, why = "";
    if (cv) {
      at = { x: Math.round(cv.x + cv.cw / 2), y: Math.round(cv.y + cv.ch / 2) };
      why = "canvas-center";
    } else if (cta) {
      at = { x: cta.x, y: cta.y }; why = "cta:" + cta.label;
    } else if (sc?.obj?.startClick) {
      at = { x: Math.round(Number(sc.obj.startClick.x) / 1000 * spec.viewport.w),
             y: Math.round(Number(sc.obj.startClick.y) / 1000 * spec.viewport.h) };
      why = String(sc.obj.why || "scout");
    }
    if (at && Number.isFinite(at.x) && Number.isFinite(at.y)) {
      await page.mouse.click(at.x, at.y, { label: "revive-start" }).catch(() => {});
      await page.waitForTimeout(1500);
      fs.appendFileSync(logPath, JSON.stringify({ revived: { at: [at.x, at.y], why } }) + "\n");
      consecutiveInvalid = 0;
    }
  }

  let intent = null, action = null, dMs = 0, oMs = 0, note = "", err = null;
  let changed = null, retries = 0, actMs = 0, actedOnce = false, burst = 1, soloPlan = null;

  try {
    if (MODE === "random") {
      action = spec.channel === "pointer"
        ? { x: Math.round(Math.random() * 1000), y: Math.round(Math.random() * 1000) }
        : { move: DIRS[Math.floor(Math.random() * 4)] };
      if (action.move) action.key = KEYMAP[action.move];
    } else if (MODE === "solo") {
      const r = await call(deciderSys(s), [GW.textPart(obsText(s)), img ? GW.imgPart(img, mime) : null].filter(Boolean), 140);
      dMs = r.ms;
      const pl = toPlan(r.obj);
      action = toAction(r.obj) || (pl ? pl[0] : null);
      if (pl) { soloPlan = pl; burst = pl.length; }
      if (!action) note = "solo 解析失败:" + r.raw.slice(0, 70);
    } else {
      // 闭环：失败要回到「决策员」并带着画面重想，而不是让看不到画面的操控员重译
      let warn = lastWarn;
      lastWarn = "";
      // 重试配额按反馈质量定：指针类一次无效只说明"这里不行"，重问同一张图拿不到新信息；
      // 按键类无效通常是方向被堵，换一个方向有确定收益，值得多试。
      const MAX_ATT = VERIFY ? (spec.channel === "pointer" ? 2 : 3) : 1;
      for (let attempt = 0; attempt < MAX_ATT; attempt++) {
        const d = await call(deciderSys(s) + (warn ? `\n⚠️ ${warn}` : ""), [GW.textPart(obsText(s)), img ? GW.imgPart(img, mime) : null].filter(Boolean), 260);
        dMs += d.ms;
        intent = d.obj;
        if (!intent) { note = "决策解析失败:" + d.raw.slice(0, 70); break; }
        // 惰性操控员：意图本身能映射成输入时就不调模型（v1 实测操控员从未改变意图，纯延迟）
        const plan0 = toPlan(intent);
        let a = toAction(intent);
        let operRaw = "";                            // 操控员的原始回复留在作用域内（原代码在这里引用了块内的 o → ReferenceError）
        if (!a && !plan0) {
          const o = await call(OPER_SYS, [GW.textPart("意图：" + JSON.stringify(intent))], 80);
          oMs += o.ms;
          operRaw = o.raw;
          a = toAction(o.obj);
        }
        const plan = plan0;
        if (!a && !plan) { note = "操控解析失败:" + operRaw.slice(0, 60); break; }
        action = a || plan[0];
        retries = attempt;
        if (!VERIFY) break;
        const h0 = (await P.settle(page, 900, 120)).hash;
        const a0 = Date.now();
        if (plan) { for (const step of plan) { await act(step); await page.waitForTimeout(150); } }
        else { await act(a); }
        actMs += Date.now() - a0;
        actedOnce = true;
        burst = plan ? plan.length : 1;
        const h1 = (await P.settle(page, 1200, 130)).hash;
        changed = h1 !== h0;
        if (changed) break;
        const what = a.key ? a.move : `(${a.x},${a.y})`;
        warn = `你上一次落成「${what}」后画面完全没有变化，说明那个动作无效（位置被占用/不可点/方向被堵）。必须换一个不同的动作，不要重复同一处。`;
        lastWarn = `上一步「${what}」无效，这次必须换一处。`;
        if (attempt === MAX_ATT - 1) note = "重试配额用尽仍无效";
      }
    }
  } catch (e) {
    err = String(e && e.stack ? e.stack.split("\n").slice(0,3).join(" | ") : e).slice(0, 260);
  }

  let fallback = false;
  if (!action) {
    fallback = true;
    action = spec.channel === "pointer" ? { x: 500, y: 500 } : { move: DIRS[Math.floor(Math.random() * 4)] };
    if (action.move) action.key = KEYMAP[action.move];
  }

  if (!actedOnce) {
    const a0 = Date.now();
    if (soloPlan) { for (const step of soloPlan) { await act(step); await page.waitForTimeout(150); } }
    else { await act(action); }
    actMs += Date.now() - a0;
    if (VERIFY && !fallback) {
      await page.waitForTimeout(120);
      changed = null; // 未做前置稳定采样时不给结论，避免动画假阳性
    }
  }

  const s2 = await P.scan(page);
  trackScore(s2);
  try { lastHash = (await P.hash(page)); } catch {}
  const over = OVER_RE.test(s2?.text || "");
  say({
    i, t: new Date().toISOString(), mode: MODE,
    obsMs, dMs, oMs, actMs, totalMs: obsMs + dMs + oMs + actMs,
    intent: intent ? JSON.parse(JSON.stringify(intent)) : null,
    action, plan: burst, note, fallback, err, changed, retries, over,
    score: pickScore().primary, stateHash: lastHash,
  });
  if (lastHash) seenHash.add(lastHash);
  HIST.push({ i, action: action.move ? action.move : action.key ? `按${action.key === " " ? "Space" : action.key}` : `点(${action.x},${action.y})`, why: intent?.why ? String(intent.why).slice(0, 24) : "", bad: changed === false });

  consecutiveInvalid = changed === false ? consecutiveInvalid + 1 : 0;
  if (over) { stopped = "over"; break; }
}

// 终局证据
const finalShot = path.join(ROOT, "runs", runId + ".final.png");
try { await page.screenshot({ path: finalShot }); } catch {}
const finalText = ((await P.scan(page))?.text || "").slice(0, 300);

const final = pickScore();
const avg = (a) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : 0);
const summary = {
  runId, game: name, host, mode: MODE, variant: CFG.variant ?? null,
  steps: recs.length, stopped, wallSec: Math.round((Date.now() - t0) / 1000),
  channel: spec.channel, channelSource: spec.channelSource, genre: spec.genre,
  idleChange: spec.idleChange, timePressure: spec.timePressure,
  score: final.primary, scoreLabel: final.label,
  validRate: (() => { const m = recs.filter((r) => r.changed !== null && r.changed !== undefined); return m.length ? +(m.filter((r) => r.changed === true).length / m.length).toFixed(3) : null; })(),
  invalidCount: recs.filter((r) => r.changed === false).length,
  retries: recs.reduce((x, r) => x + (r.retries || 0), 0),
  avgStepMs: avg(recs.map((r) => r.totalMs)),
  fallbackRate: recs.length ? +(recs.filter((r) => r.fallback).length / recs.length).toFixed(3) : 0,
  errCount: recs.filter((r) => r.err).length,
  distinctStates: seenHash.size,
  finalText,
  finalShot,
  scout: scoutInfo,
  revived,
};
fs.writeFileSync(path.join(ROOT, "runs", runId + ".summary.json"), JSON.stringify(summary, null, 1));
console.log(JSON.stringify(summary, null, 1));
