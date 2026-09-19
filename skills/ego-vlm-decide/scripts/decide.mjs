// ego-vlm-decide —— 视觉决策层：把截图 + 游戏控制模型 → 一个结构化动作。
//
// 只负责"看懂画面并给建议"，不碰浏览器、不认识具体游戏。
// 任何"看图决策"的循环都能复用它，不限于游戏。
//
// 它是一个 OpenAI 兼容接口的薄封装：换模型/换网关只改 providers.json 或传参，
// 不用改代码。

const SELF = decodeURIComponent(import.meta.url.replace(/^file:\/\//, ""));
const SCRIPTS_DIR = SELF.slice(0, SELF.lastIndexOf("/"));
export const SKILL_DIR = SCRIPTS_DIR.slice(0, SCRIPTS_DIR.lastIndexOf("/"));
export const PROVIDERS_PATH = `${SKILL_DIR}/providers.json`;

async function readJson(path, fallback) {
  try {
    const fs = await import("node:fs/promises");
    return JSON.parse(await fs.readFile(path, "utf8"));
  } catch {
    return fallback;
  }
}

export async function providers() {
  return readJson(PROVIDERS_PATH, { default: null, providers: {} });
}

/** 解析 provider：可传名字，也可直接传 { api, key, model }。 */
export async function resolveProvider(input) {
  if (input && typeof input === "object" && input.api) return input;
  const cfg = await providers();
  const name = input || cfg.default;
  const p = cfg.providers?.[name];
  if (!p) throw new Error(`未知 provider "${name}"。可用：${Object.keys(cfg.providers || {}).join(", ")}`);
  return { ...p, name };
}

// ---------------------------------------------------------------- 提示词

const isCentered = (def) =>
  (def?.controls?.move || "cursor") === "cursor" && def?.controls?.characterCentered !== false;

/**
 * 由游戏定义生成提示词 —— 提示词不为任何单个游戏硬编码。
 * 新增游戏只要填好 registry 里的 controls 字段。
 *
 * @param opts.knowledge 由 knowledge.mjs 生成的"知识块"（自己的实测经验 + 外部攻略）。
 *   放在 policy **后面**是有意的：先说通用规则，再补"针对你当前情况"的具体结论，
 *   模型的注意力更靠后，具体结论更容易盖过泛泛的规则。
 * @param opts.strategy  当前该用的打法指令（由 strategy.mjs 生成）。放在**最末尾**，
 *   因为它是"此时此刻就该怎么动"的即时指令，比长期经验更该被优先执行。
 */
export function buildPrompt(def, opts = {}) {
  const c = def?.controls || {};
  const move = c.move || "cursor";
  const attack = c.attack || "hold-lmb";
  const statFields = def?.stats?.fields || {};
  const statKeys = Object.keys(statFields);
  const L = [];

  const tpl = ['"screen":"ingame|menu|loading|dead"', '"aim":[0.5,0.5]', '"hold":1500', '"startAt":null', '"clickAt":null'];
  if (statKeys.length) tpl.push(`"stats":{${statKeys.map((k) => `"${k}":null`).join(",")}}`);
  tpl.push('"danger":0', '"threat":""');
  tpl.push('"note":"简短中文说明"');

  L.push("这是浏览器游戏的实时画面。只输出一个 JSON 对象，不要任何其它文字、不要代码块：");
  L.push(`{${tpl.join(",")}}`);
  L.push("");
  L.push("screen 判断（务必区分 menu 和 loading）：");
  L.push("- ingame=能看到自己的角色和地图、正在游戏中；");
  L.push("- menu=登录页/开始页/死亡重来页，且**已加载完成、按钮已经画出来了**；");
  L.push("- loading=还在连接或加载（出现『连接中』『加载中』『Connecting』『Loading』、进度条，或者被提到的按钮**还没出现**）。");
  L.push("  此时对着游戏画面点击是无效的 —— 请如实报告 loading，不要谎报成 menu；");
  L.push("  **但 loading 不等于「什么都不做」**：如果画面上叠着一个可以关掉的浮层（教程/新手引导的『继续』『下一步』『知道了』、cookie 或公告弹窗的『关闭』『×』、版本更新框），");
  L.push("  **掉线重连也归这一类**：本游戏会频繁掉线，弹出『重新连接』『重新连接中』『Reconnect』『重试』『Retry』之类的按钮 —— ");
  L.push("  看到就照报 screen=loading 并给出 clickAt=那个按钮的坐标，把它点掉；**不要干等，更不要整页刷新**");
  L.push("  （本作加载很慢，整页刷新一次要好几分钟，代价远高于点一下重连）。");
  L.push("  请照样报 screen=loading，并给出 clickAt=那个按钮的坐标，把它点掉；只有画面上确实没有任何可点的浮层时，clickAt 才填 null。");
  L.push("- dead=明确死亡或断开连接。");
  L.push("  死亡结算页通常有两个按钮：**绿色的『继续』= 复活**，灰色的『关闭』只是关掉弹窗。");
  L.push("  此时报 screen=dead，并给出 clickAt=绿色『继续』的坐标；**绝对不要点『关闭』**，点了会卡在死亡页。");
  L.push("");
  L.push("危险预判（**避免突发死亡的关键，务必如实评估**）：");
  L.push("- danger = 你估计**接下来约 3 秒内**自己死掉的概率：0=绝对安全，1=必死。");
  L.push("- threat = 最可能杀死你的东西（如「蜈蚣」「三只瓢虫包夹」「残血贴脸」）；当前没威胁就填空字符串。");
  L.push("- 判断依据：血量是否见底、是否被多只敌人包夹、身边是否有明显强于自己的敌人、是否已被逼到角落。");
  L.push("- **danger>=0.7 视为紧急：此时 aim 必须是撤离方向，hold 必须填 0（停手跑路）**；");
  L.push("  不要贪刀、不要想着「再打一下」—— 活着才有输出。");
  L.push("操作原理（必须理解后再回答）：");

  if (move === "cursor" && isCentered(def)) {
    L.push("- 你的角色始终在屏幕中心附近，会自动跟随鼠标移动。");
    L.push("- aim 表示把鼠标放到哪里，角色会朝那个方向走；离中心越远，走得越快。");
    L.push("- 例如：往右上 [0.8,0.25]，往左下 [0.2,0.8]，往上 [0.5,0.15]。");
    L.push("- aim=[0.5,0.5] 等于原地不动，除非确实要原地等待，否则不要这样填。");
  } else if (move === "cursor") {
    L.push("- 角色跟随鼠标移动；aim 填你想让角色走到的位置（0..1 相对坐标）。");
  } else if (move === "click") {
    L.push("- 移动方式是点击目标位置；aim 填要点击的坐标（0..1 相对坐标）。");
  } else if (move === "keys") {
    L.push("- 这个游戏用键盘移动，而当前只能控制鼠标；请只给出用鼠标能完成的操作（瞄准、点击、按住）。");
  }

  if (attack === "hold-lmb") {
    L.push("- hold=按住鼠标左键的毫秒数，用于攻击。**只要画面里能看到敌人就填 1000~2500**；");
    L.push("  不要因为敌人不在正中心、或者只有一只、或者很小就填 0 —— 武器会在你周围自动打。");
  } else if (attack === "click") {
    L.push("- 攻击靠点击；hold 填 0，用 aim 指向要点击的目标。");
  } else if (attack === "none") {
    L.push("- 本游戏没有攻击动作，hold 恒填 0。");
  }

  L.push("- 若需要点击某个界面元素（教程的『继续』按钮、确认框、拾取按钮等），给出 clickAt=它的 0..1 坐标；不需要点击就填 null。");
  L.push("  **教程弹窗会挡住画面、让角色无法行动，看到就优先点掉它。**");
  L.push("- 判断方向和敌我态势时要**扫视整张画面，包括四角与边缘** —— 目标经常不在正中心，");
  L.push("  只看中心会得出『什么都没有』的错误结论，进而原地站着不动。");
  L.push("- 若画面是 menu 且能看到「开始/Play」按钮，额外给出 startAt=该按钮的 0..1 坐标。");
  // 鼠标当前位置：给模型一个"已知参照点"，它才能发现自己坐标的系统性偏移。
  // 实测踩过：缓存的开始按钮 [0.4613,0.3646] 与模型自述的 [0.53,0.51] 差了约 15%，
  // 而截图**拍不到系统光标**，模型无从察觉 —— 所以要同时给数值 + 在画面上画青色十字。
  if (opts.cursorAt && Array.isArray(opts.cursorAt)) {
    const [cu, cv] = opts.cursorAt;
    L.push(`- 当前鼠标（准星）位于 [${Number(cu).toFixed(3)}, ${Number(cv).toFixed(3)}]，画面上已用**青色十字**标出。`);
    L.push("  请拿它当参照来校准坐标：若你这次给的位置和这个十字几乎重合、而上一步并**没生效**，");
    L.push("  说明存在系统性偏移 —— 按偏移量修正，不要反复提交同一个坐标。");
  }
  if (c.notes) L.push(`- 补充：${c.notes}`);
  if (def?.policy) L.push("", `策略：${def.policy}`);
  if (opts.knowledge) L.push("", opts.knowledge);

  if (statKeys.length) {
    L.push("", "另外在 stats 里如实填写这些**成果指标**（用来统计战绩）：");
    for (const k of statKeys) {
      const f = statFields[k] || {};
      L.push(`- stats.${k}（${f.type || "text"}）：${f.desc || ""}`);
    }
    L.push("  **看不清或本来就看不到就填 null，绝对不要猜** —— 编出来的数字会污染统计。");
  }

  // 策略指令放**最末尾**：它是"此时此刻该怎么动"的即时命令，
  // 而前面那些是长期规则。实测把即时指令放在最后，模型执行得更坚决。
  if (opts.strategy) L.push("", opts.strategy);

  return L.join("\n");
}

// ---------------------------------------------------------------- 解析

export const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
const pair = (v) => (Array.isArray(v) && v.length >= 2 ? [clamp01(v[0]), clamp01(v[1])] : null);

/** 从一段文本里抠出**第一个完整且括号配对**的 JSON 对象。
 *
 * 不能用 /\{[\s\S]*?\}/ —— 那是非贪婪的，遇到嵌套对象（比如 {"stats":{"level":2}}）
 * 会在内层第一个 } 就截断，直接产生非法 JSON。实测加了 stats 字段后整个循环全挂在这里。
 */
export function extractJson(text) {
  const s = String(text || "");
  const start = s.indexOf("{");
  if (start < 0) throw new Error(`回复里没有 JSON: ${s.slice(0, 120)}`);
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  throw new Error(`JSON 括号没闭合: ${s.slice(0, 120)}`);
}

/** 从 VLM 回复里抠出 JSON。模型常会包 ```json 代码块，还会带尾逗号，都要容忍。 */
export function parseAction(text) {
  let s = String(text || "").trim();
  s = s.replace(/^```(?:json)?/i, "").replace(/```$/i, "").trim();
  let raw = extractJson(s);
  try {
    return normalize(JSON.parse(raw));
  } catch {
    // 常见病：} 或 ] 前多了个逗号
    raw = raw.replace(/,(\s*[}\]])/g, "$1");
    return normalize(JSON.parse(raw));
  }
}

function normalize(o) {
  const screen = String(o.screen || "ingame").toLowerCase();

  // 成果指标：只收干净的标量，脏数据一律丢掉（宁可缺，不可错）
  const stats = {};
  if (o.stats && typeof o.stats === "object" && !Array.isArray(o.stats)) {
    for (const [k, v] of Object.entries(o.stats)) {
      if (v === null || v === undefined) continue;
      if (typeof v === "number" && Number.isFinite(v)) stats[k] = v;
      else if (typeof v === "string" && v.trim() && v.trim().toLowerCase() !== "null") stats[k] = v.trim().slice(0, 40);
    }
  }

  // danger：模型估计的"接下来几秒的死亡概率"，0..1。
  // 老模型/老回复不带这个字段 —— 缺就当 0（安全），让避险逻辑安静地不生效。
  // 绝不能因为缺字段就反过来把整步误判成危险（那会让它一直站着手不打）。
  const dRaw = Number(o.danger);
  const danger = Number.isFinite(dRaw) ? Math.max(0, Math.min(1, dRaw)) : 0;

  return {
    screen: ["ingame", "menu", "loading", "dead", "panel"].includes(screen) ? screen : "ingame",
    aim: pair(o.aim),
    startAt: pair(o.startAt),
    clickAt: pair(o.clickAt),
    hold: Math.max(0, Math.min(3000, Number(o.hold) || 0)),
    stats,
    danger,
    // 只接受字符串：模型偶尔会把 threat 填成对象/数组，String() 会变成 "[object Object]"，
    // 那种垃圾宁可丢掉（同 stats 的"宁缺勿错"原则）。
    threat: typeof o.threat === "string" ? o.threat.trim().slice(0, 60) : "",
    note: String(o.note || "").slice(0, 200),
  };
}

// ---------------------------------------------------------------- 调用

/**
 * 真的发一次请求（**只管发，不管调度**）。
 * @param provider { api, key, model, maxTokens }
 * @param b64      PNG 的 base64
 * @param prompt   由 buildPrompt 生成
 */
export async function callOnce(provider, b64, prompt, opts = {}) {
  const body = {
    model: provider.model,
    messages: [
      {
        role: "user",
        content: [
          { type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } },
          { type: "text", text: prompt },
        ],
      },
    ],
    max_tokens: provider.maxTokens || 200,
  };
  // 硬超时：网关偶发连得上但一直不回。之前没超时，整步就那么挂着，
  // 外表看只是"这一步很久"，实际是模型已经失联了。
  const timeoutMs = opts.timeoutMs ?? provider.timeoutMs ?? 45000;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(`${provider.api}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${provider.key}` },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
  } catch (err) {
    if (ac.signal.aborted) throw new Error(`模型调用超时 ${timeoutMs}ms（${provider.model}）`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return data.choices?.[0]?.message?.content || "";
}

/**
 * 调一次模型。默认走 dsh auto-model 调度器（多模型 + 压力感知 + 失败自动切换），
 * 调度器不在就退回单点直连 —— 两种情况下返回值都是回复文本，调用方无感。
 *
 * @param opts.router    显式传 false 可强制走直连（排查问题时用）
 * @param opts.onMeta    (meta) => void，拿到 { model, key, attempts, via } 便于记日志
 */
export async function call(provider, b64, prompt, opts = {}) {
  const bridge = await import(`${SCRIPTS_DIR}/router-bridge.mjs`).catch(() => null);
  const router = opts.router === false ? null : await bridge?.getRouter?.();

  if (!router) {
    if (opts.onMeta) opts.onMeta({ model: provider?.model, attempts: 1, via: "direct" });
    return callOnce(provider, b64, prompt, opts);
  }

  const { result, entry, attempts } = await router.run(
    (e) => callOnce(bridge.providerFor(e, provider), b64, prompt, opts),
    opts.routerOpts
  );
  if (opts.onMeta) {
    opts.onMeta({ model: entry.model, key: entry.key, attempts, via: "router" });
  }
  return result;
}

/** 一步到位：拿到 base64 图 + 游戏定义，返回一个结构化动作。 */
export async function decide(provider, b64, def, opts = {}) {
  const text = await call(provider, b64, buildPrompt(def, opts), opts);
  return parseAction(text);
}

/**
 * 模型调度器的接线情况（供调用方打日志）。
 * 无人值守时最怕"以为在用多模型，其实一直在走老路" —— 所以让程序自己说出来。
 */
export async function routerInfo() {
  const bridge = await import(`${SCRIPTS_DIR}/router-bridge.mjs`).catch(() => null);
  return (await bridge?.info?.()) || { ok: false, reason: "router-bridge 不可用" };
}
