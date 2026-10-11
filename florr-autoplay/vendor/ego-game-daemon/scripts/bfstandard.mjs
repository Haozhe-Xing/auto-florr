// ego-game-daemon / bfstandard.mjs —— 「用 betterflorr 作为标准」的落地口径。
//
// 来源（真代码，不是推测）：Crystal-awa/old_betterflorr（florr.io 客户端插件，
// Tampermonkey 用户脚本，2025-08 停更，AGPL）。它干的事是 hook 两处：
//
//   ① window.WebSocket       → 读服务端推来的 JSON 协议消息
//   ② canvas fillText        → 从画布绘制的文字流里抠数字
//
// 本模块把「它凭什么敢信自己的读数」提炼成可离线单测的口径。⚠️ 它**不是**识别链路的
// 改写：识别怎么改归 RSI 决定（用户定调「识别的问题交给 rsi」）。这里只提供
// 「标准长什么样 + 协议到底有什么/没有什么」的可执行事实，供评测与校准用。
//
// 🔴 三条实测结论（本文件所有判断的根，改之前先重读）：
//
//  1. **服务端协议里没有等级、没有稀有度、没有背包**。它认过的消息类型只有 8 种，
//     没有一个是 level/rarity/inventory 字段。所以「协议真值」这条路在 florr 上
//     只能补三样：在线人数、聊天、服务器时间、super ping 广播、服号、被顶号状态。
//
//  2. **等级只能从画布文字取，且 betterflorr 自己也是这么干的** —— 它 hook
//     `fillText`，认锚点 "Lvl"，`/\d{1,3}/` 抽数字。它证明的是「锚点 + 抽数」这条路
//     是可行的；它没修的两个坑（我们都记在下面）正是 #55 等级读数垃圾值的来源。
//
//  3. `preventMultiLoginStatus` 是唯一能**自动发现自己被顶号**的协议消息 ——
//     恰好就是「不要开两个 florr，会冲突」那条硬约束的自检口。

// 🔴 2026-10-01 实测（真机活页面采样，不是推测）：**当前 florr.io 画布上已经没有 "Lvl" 了**。
//    抓 2.5 秒的 fillText 序列，画面上是「名字 | 标签 | N级」—— 别人头顶写的是
//    `Distorted [p3as] 155级` / `florrybot 29级`，等级是**中文「级」后缀**，数字在**前面**。
//    所以 betterflorr（2025-08 停更）的 `text.includes("Lvl")` 在今天一帧都命中不了 ——
//    「照它插件的读数面板」如果连锚点一起照抄，等级读数会永远是空。
//
//    下面两个锚点都留着：Lvl 是历史口径（也留着给真机老数据对账），级 是当下降准。

/** betterflorr 用的等级锚点（它是 text.includes("Lvl")，逐字抄下来） */
export const LEVEL_ANCHOR = "Lvl";

/** 当前 florr.io 实际在用的等级锚点（2026-10-01 活页面采样得出） */
export const LEVEL_ANCHOR_ZH = "级";

/** betterflorr 用的抽数正则（原样保留，见下面的 parseLevel 说明为什么收紧） */
export const LEVEL_NUM_RE = /\d{1,3}/;

/**
 * 两种锚点的抽数口径。
 *   after  = 锚点**在前**、数字在后（"Lvl 12" / "Lvl12"）
 *   before = 数字在前、锚点在后（"29级"）—— 注意方向相反，用同一个正则会全抽空
 */
export const LEVEL_SPECS = [
  { id: "lvl", anchor: "Lvl", side: "after", re: /^\s*(\d{1,3})(?!\d)/ },
  { id: "zh", anchor: "级", side: "before", re: /(\d{1,3})(?!\d)\s*级/g },
];

/** florr 服务端推过的 JSON 消息类型（逐条抄自插件里的分支，不是猜的） */
export const SERVER_MESSAGE_TYPES = [
  "onlineppl",               // 各服在线人数 { us, eu, as, idk }
  "chatter",                 // 聊天 { name, chat }
  "settime",                 // 服务器时间 { time }
  "supersupersuper2",        // super ping 广播 { super, time }
  "backservercode",          // 服号 / 换服
  "preventMultiLoginStatus", // 顶号自检 { allowed, reason }
  "needupdate",              // 版本号 { goupdate }
  "online",                  // 客户端主动上报（插件每 5s 发一次）
];

/**
 * 协议里**给定不了**的东西。列出来是为了别再有人去协议里找它们、
 * 也别把「协议没这个字段」误当成 bug（那样排查方向整个跑偏）。
 */
export const PROTOCOL_FIELDS_UNAVAILABLE = {
  level: "等级只出现在画布绘制的文字里（现在是 '29级' 这种中文后缀，协议无此字段）",
  rarity: "稀有度不在协议里，只能靠像素/模型判颜色档位 —— 这正是 byRarity 会漂的原因",
  inventory: "背包（卡牌数量）不在协议里，只能整屏读画布，所以 swept=0 时读到的就是局部",
  xp: "经验进度不在协议里，只能从 HUD 经验条上读",
};

/**
 * 从一段画布文字里按锚点抽等级。
 *
 * 🔴 与 betterflorr 原实现的**唯一差别**：它用 `/\d{1,3}/` 从锚点后**任意位置**匹配，
 *    所以 "Lvlabc12" 也能抽到 12，而 "Lvl12 34" 会先抽到 12 —— 更糟的是 `Lvl1234`
 *    会被截断成 123。这里改成「锚点旁紧跟数字（允许空格）」并把位数卡死在 1~3，
 *    抽不到就老老实实返回 null，不猜。
 *
 * @param {string} text
 * @param {{anchor?:string, min?:number, max?:number}} opts
 *        anchor 可选 "Lvl"（旧/历史数据）或 "级"（2026-10 起的实际口径）。
 *        🔴 "级" 是**后缀锚点、数字在前**，跟 "Lvl" 的「前缀锚点、数字在后」方向相反，
 *          拿同一个正则去套 "29级" 会抽空 —— 所以按 anchor 分两条口径。
 *        「级」取**最后一个**匹配（画面上可能同时飘着好几个人的等级，取最近渲染的那个）。
 * @returns {number|null} 抽不到返回 null（**不猜**，与整个 daemon 的读数风格一致）
 */
export function parseLevelFromText(text, { anchor = LEVEL_ANCHOR, min = 1, max = 999 } = {}) {
  if (typeof text !== "string") return null;
  const spec = LEVEL_SPECS.find((s) => s.anchor === anchor);
  if (!spec) return null;
  // 🔴 锚点**必须先出现**再抽数。少了这一步，"29级" 拿 Lvl 那条会从字符串开头
  //    硬生生抽出一个 29 —— 看着"有读数"，其实是拿别人的等级冒充自己的。
  const at = text.indexOf(spec.anchor);
  if (at < 0) return null;
  // 前缀锚点（"Lvl 12"）要切掉锚点之后的尾巴再去 /^…/ 匹配；后缀锚点（"29级"）
  // 直接在整串上找。两种方向不一样，混用会一边永远抽空、一边抽错。
  const body = spec.side === "after" ? text.slice(at + spec.anchor.length) : text;
  // 🔴 必须**补上 g 再循环**：非全局正则的 exec 每次都从头返回同一个匹配，
  //    `while (m = re.exec(text))` 会**死循环**（实测整个测试进程挂死到被 SIGTERM）。
  //    统一用 g 版遍历，取**最后一个**匹配 —— 画布上可能同时飘着几个人的等级，
  //    最后一个才是最近渲染的那条。
  const re = new RegExp(spec.re.source, spec.re.flags.includes("g") ? spec.re.flags : spec.re.flags + "g");
  let found = null;
  let m;
  while ((m = re.exec(body)) !== null) found = m[1];
  if (found == null) return null;
  const n = Number(found);
  if (!(n >= min && n <= max)) return null;
  return n;
}

/**
 * 从一整段画布文字流里取当前等级。
 *
 * 🔴 与 betterflorr 的另一个差别：它是 `if(text.includes("Lvl") && !playerLevel)` ——
 *    **取到一次就锁死**，之后升级它永远不更新。这一段级内升级几十分钟都读不出新值。
 *    这里按「最近一次有效值 + 单调不降」取 —— 等级只会涨不会跌，用单调性挡掉
 *    画布重绘/错位带来的假值（跌回去的值一律丢弃）。
 *
 * ⚠️ 只认**文字内容**不认坐标：大厅里同时飘着别人的等级（"155级" 是路过玩家的），
 *    这里没法区分「哪个是自己的」。所以调用方要先把**疑似 HUD 区**的那几段喂进来
 *    （见 bfread 的 drainBfReadings），而不是把整串画布文字倒进来。
 *
 * @param {Iterable<string>} pieces 逐段传进来的 fillText 文本（就是 hook 到的那一串）
 * @param {{prev?:number|null, min?:number, max?:number, anchors?:string[]}} opts
 *        anchors 默认两种锚点都试（"Lvl" 兼容老数据 + "级" 当下降准）。
 */
export function parseLevelFromPieces(pieces, { prev = null, min = 1, max = 999, anchors } = {}) {
  const list = anchors || [LEVEL_ANCHOR, LEVEL_ANCHOR_ZH];
  let out = null;
  for (const p of pieces) {
    let n = null;
    for (const a of list) {
      const v = parseLevelFromText(p, { anchor: a, min, max });
      if (v != null) { n = v; break; }
    }
    if (n == null) continue;
    if (prev != null && n < prev) continue;   // 跌了 → 假值，丢
    out = n;
  }
  return out;
}

/**
 * 分类一条服务端消息。
 * @returns {{ok:boolean, type:string|null, content:object|null, why:string}}
 */
export function classifyServerMessage(raw, { nowMs = Date.now() } = {}) {
  if (typeof raw !== "string" || raw.trim() === "") {
    return { ok: false, type: null, content: null, why: "empty" };
  }
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return { ok: false, type: null, content: null, why: "not-json" };
  }
  if (!msg || typeof msg !== "object") {
    return { ok: false, type: null, content: null, why: "not-object" };
  }
  const type = typeof msg.type === "string" ? msg.type : null;
  if (!type || !SERVER_MESSAGE_TYPES.includes(type)) {
    return { ok: false, type, content: msg.content ?? null, why: "unknown-type" };
  }
  return { ok: true, type, content: msg.content ?? {}, why: "ok", nowMs };
}

/**
 * 在线人数（协议里唯一一份「屏幕识别根本拿不到」的真值）。
 * @returns {{us:number|null, eu:number|null, as:number|null, idk:number|null}|null}
 */
export function onlinePeople(msg) {
  if (!msg || msg.type !== "onlineppl") return null;
  const c = msg.content || {};
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return { us: num(c.us), eu: num(c.eu), as: num(c.as), idk: num(c.idk) };
}

/**
 * 「不要开两个 florr，会冲突」的协议自检口。
 *
 * 收到 `preventMultiLoginStatus.allowed === false` = 同一个账号在别处登录着 ——
 * 也就是**这一路正被另一路顶掉**。看门狗只能靠日志 mtime 猜「是不是僵了」，
 * 这条消息是服务端亲口说的，比猜准得多。
 *
 * @returns {{rejected:boolean, reason:string}}
 */
export function multiLoginCheck(msg) {
  if (!msg || msg.type !== "preventMultiLoginStatus") {
    return { rejected: false, reason: "not-preventMultiLoginStatus" };
  }
  const c = msg.content || {};
  return { rejected: c.allowed === false, reason: String(c.reason || "") };
}
