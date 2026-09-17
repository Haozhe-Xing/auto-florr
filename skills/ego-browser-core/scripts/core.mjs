// ego-browser-core —— 浏览器与任务空间的底座。与"游戏"无关，任何浏览器任务都能复用。
//
// 只负责四件事：
//   1) 任务空间的生命周期（续用 / 健康校验 / 丢弃重建）
//   2) 截图（带时间戳 + latest 副本）
//   3) 视口相对坐标 → 绝对像素
//   4) 通用 JSON / 文件小工具
//
// 依赖：运行在 `ego-browser nodejs` 内部（有 taskSpace 全局）。

const SELF = decodeURIComponent(import.meta.url.replace(/^file:\/\//, ""));
const SCRIPTS_DIR = SELF.slice(0, SELF.lastIndexOf("/"));
export const SKILL_DIR = SCRIPTS_DIR.slice(0, SCRIPTS_DIR.lastIndexOf("/"));
export const SKILLS_ROOT = SKILL_DIR.slice(0, SKILL_DIR.lastIndexOf("/"));

const HOME = process.env.HOME || "/Users/claw";
export const RUNS_DIR = `${HOME}/.workbuddy/ego-game-runs`;
export const STATE_PATH = `${HOME}/.workbuddy/ego-game-state.json`;

/** 取兄弟技能的绝对路径 —— 插件之间靠这个互相引用，不写死路径。 */
export function sibling(...parts) {
  return [SKILLS_ROOT, ...parts].join("/");
}

// ---------------------------------------------------------------- 通用 IO

export async function fs() {
  return import("node:fs/promises");
}

export async function readJson(path, fallback) {
  try {
    return JSON.parse(await (await fs()).readFile(path, "utf8"));
  } catch {
    return fallback;
  }
}

export async function writeJson(path, value) {
  const f = await fs();
  const { dirname } = await import("node:path");
  await f.mkdir(dirname(path), { recursive: true });
  await f.writeFile(path, JSON.stringify(value, null, 2));
}

export async function exists(p) {
  try {
    await (await fs()).access(p);
    return true;
  } catch {
    return false;
  }
}

export const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
export const pair = (v) => (Array.isArray(v) && v.length >= 2 ? [clamp01(v[0]), clamp01(v[1])] : null);
export const safeName = (s) => String(s).replace(/[^a-z0-9._-]/gi, "_").slice(0, 60);

// ---------------------------------------------------------------- 视口与坐标

/** 坐标一律用 0..1 相对值存。写死像素换个分辨率就失效。 */
export async function viewport(page) {
  const i = await page.info();
  return { w: i.w || i.pw || 1920, h: i.h || i.ph || 1080 };
}

export async function at(page, fx, fy) {
  const { w, h } = await viewport(page);
  return [Math.round(w * fx), Math.round(h * fy)];
}

// ---------------------------------------------------------------- 鼠标动作
//
// 相对坐标进、相对坐标出。屏幕上的 UI 一律按 0..1 记，换分辨率不用改配置。

// ---------------------------------------------------------------- 点击禁区
//
// 有些地方**点错一次的代价极大**，而且错得很隐蔽：
//   florr.io 左上角那排是 设置/成就/公会/生物图鉴/**商店**/退出 ——
//     · 「退出」会直接回主菜单，整轮挂机报废；
//     · 「商店」会弹出购买面板，把人机流程卡在读不懂的弹窗上。
//   这两处**玩家（用户）明确要求不许点**。
// 以前完全指望"模型应该不会指到那儿"，但模型是会指错的 —— 指错就是一次事故。
//
// 所以做成**模块级守卫**：上层按 def.ui 装上禁区后，所有 clickAt 都会先过这一关。
// 命中禁区时**抛错**而不是返回 null：静默返回会让调用方以为点成功了，比报错危险得多。
let CLICK_GUARD = null;

/** 装禁区。` check(fx, fy)` 返回 null/undefined = 放行，返回字符串 = 禁止，字符串就是原因。 */
export function setClickGuard(check) {
  CLICK_GUARD = typeof check === "function" ? check : null;
}

export function getClickGuard() {
  return CLICK_GUARD;
}

/** 问一句"这个点能不能点"。返回 null = 能点，返回字符串 = 不能点的原因。 */
export function guardCheck(fx, fy) {
  if (!CLICK_GUARD) return null;
  try {
    return CLICK_GUARD(fx, fy) || null;
  } catch {
    return null;   // 守卫自己出错时放行：宁可点错，也不要整个流程卡死
  }
}

/** 点一下（相对坐标）。命中点击禁区会抛 `blocked` 错误。 */
export async function clickAt(page, fx, fy, label = "click") {
  const why = guardCheck(fx, fy);
  if (why) {
    const err = new Error(`禁止点击（${why}）：${fx},${fy} —— ${label}`);
    err.blocked = true;
    err.reason = why;
    throw err;
  }
  const [x, y] = await at(page, fx, fy);
  await page.mouse.click(x, y, { label });
  return [x, y];
}

/**
 * 按住不放 —— 长按。
 *
 * 画布游戏里"长按"和"点一下"经常绑不同逻辑（florr.io 的天赋就是长按升级），
 * 所以这里必须真的 move -> down -> 等 -> up，不能拿 click 糊弄。
 */
export async function holdAt(page, fx, fy, ms, label = "hold") {
  const [x, y] = await at(page, fx, fy);
  await page.mouse.move(x, y, { label });
  await page.mouse.down();          // down/up 不接受 label
  await page.waitForTimeout(ms);
  await page.mouse.up();
  return [x, y];
}

/**
 * 拖拽（相对坐标）—— 背包里"拖动花瓣以装备"这类操作用它。
 *
 * 分步移动而不是一步跳过去：画布游戏的拖拽通常自己算增量，
 * 一步到位会让它收不到中间的 pointermove，看上去"没拖动"。
 */
export async function dragAt(page, from, to, opts = {}) {
  const { steps = 12, holdMs = 120, settleMs = 260 } = opts;
  const [x0, y0] = await at(page, from[0], from[1]);
  const [x1, y1] = await at(page, to[0], to[1]);
  await page.mouse.move(x0, y0, { label: "drag:from" });
  await page.mouse.down();
  await page.waitForTimeout(holdMs);
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(
      Math.round(x0 + ((x1 - x0) * i) / steps),
      Math.round(y0 + ((y1 - y0) * i) / steps),
    );
    await page.waitForTimeout(16);
  }
  await page.waitForTimeout(settleMs);
  await page.mouse.up();
  return [[x0, y0], [x1, y1]];
}

/**
 * 快拖换装（florr.io 专用）—— 解决"装备没换上最高等级"的最深一层（Layer 3）。
 *
 * 序列（别随手改，每一段都是真机试出来的）：
 *   按下 → 停 holdMs(420) → 推两帧(pump) → **一步**移到目标 → 停 postMs(220) → 松开
 *
 * ① 必须**单步**移动：旧 dragAt 分步走，在 ego-browser 沙箱里每步 mouse.move 延迟
 *    14ms~810ms，整段常 >10s；而 florr 拿起后有 ~1.5s 超时，超时即**静默取消**，
 *    表现为"拖动发过了、卡组一个像素没变"。真机探针(probe-l3b/l3d/l3e)已确认这一点。
 * ② 必须 pump：画布游戏的输入在 requestAnimationFrame 里处理，单纯 await 定时器
 *    并不保证这一帧被推进过；少了它会变成"鼠标事件全发了、游戏毫无反应"。
 *    实测：有 pump 且总保持 ~1.2s → 8/8 落地；没 pump / 总保持 ~0.6s → 0/6、0/9 落地。
 * ③ **不要加 offset 试探 / 拿起验证**：源坐标现在来自像素质心(detectPetalSlots)，本身很准；
 *    试探会产生"按下→松开→再按下"的多余回合并把节奏拖慢，实测反而从 8/8 掉到 0/9。
 * ④ opts.pump 由调用方给（一次截图即可，顺带产出排查用的证据帧）；pumps 默认 2。
 */
export async function dragEquipFast(page, from, to, opts = {}) {
  const { holdMs = 420, postMs = 220, pump = null, pumps = 2 } = opts;
  const [bx, by] = await at(page, from[0], from[1]);
  const [x1, y1] = await at(page, to[0], to[1]);
  await page.mouse.move(bx, by);
  await page.waitForTimeout(150);          // 先让光标落定，避免按在上一帧的位置上
  await page.mouse.down();
  await page.waitForTimeout(holdMs);       // 等游戏确认"拿起"
  for (let i = 0; i < pumps; i++) if (pump) await pump();
  await page.mouse.move(x1, y1);
  await page.waitForTimeout(postMs);       // 到了目标上再停一下，让这次落点被接受
  await page.mouse.up();
  return [bx, by];
}

// ---------------------------------------------------------------- 截图

export async function shot(page, key, tag = "shot") {
  const f = await fs();
  const dir = `${RUNS_DIR}/${safeName(key)}`;
  await f.mkdir(dir, { recursive: true });
  const p = `${dir}/${Date.now()}-${tag}.png`;
  await page.screenshot({ path: p });
  const latest = `${dir}/latest.png`;
  try {
    await f.copyFile(p, latest);
  } catch {
    /* latest 只是便利副本 */
  }
  return { screenshot: p, latest, viewport: await viewport(page) };
}

// ---------------------------------------------------------------- 任务空间

/**
 * 续用或新建任务空间，并做健康检查。
 * @param key  游戏/任务标识（写进 state 文件的键）
 * @param def  至少含 url，可选 space（空间名）
 * @param opts.fresh  强制开新空间。**注意 taskSpace(name) 按名字幂等**，
 *                    所以 fresh 时必须换唯一名字，否则看着像重开、实则还是旧的。
 */
export async function ensureSpace(key, def, opts = {}) {
  const state = await readJson(STATE_PATH, {});
  const prev = state[key];

  let origin = "";
  try {
    origin = new URL(def.url).origin;
  } catch {
    /* url 非法时跳过同源检查 */
  }

  let task = null;
  let page = null;
  let reused = false;
  let reason = "created";

  if (!opts.fresh && prev && prev.spaceId != null) {
    try {
      const candidate = await taskSpace(prev.spaceId);
      const candidatePage = candidate.page(prev.label || "p1");
      const u = await candidatePage.url();
      if (!origin || String(u || "").startsWith(origin)) {
        task = candidate;
        page = candidatePage;
        reused = true;
        reason = "resumed";
      } else {
        reason = `url mismatch (${u})`;
      }
    } catch (err) {
      reason = `resume failed: ${String(err && err.message ? err.message : err)}`;
    }
  }

  if (!task) {
    const baseName = def.space || `task: ${key}`;
    // 幂等陷阱：同名会命中旧空间，所以 fresh 必须加时间戳后缀
    const name = opts.fresh ? `${baseName} #${Date.now()}` : baseName;
    task = await taskSpace(name);
    page = task.page("p1");
    reason = opts.fresh ? `created fresh space ${task.spaceId}` : reason;
  }

  // 连上之前先做会话卫生：同站点留多个会话会让 io 游戏永远卡在「连接中」
  const hygiene = await dedupeOriginSessions(task, page, origin, opts);

  return { task, page, reused, reason, hygiene };
}

export async function saveSpace(key, task, page) {
  const state = await readJson(STATE_PATH, {});
  state[key] = {
    spaceId: task.spaceId,
    label: page.label,
    url: await page.url().catch(() => null),
    updatedAt: new Date().toISOString(),
  };
  await writeJson(STATE_PATH, state);
}

// ---------------------------------------------------------------- 会话卫生

/**
 * 关掉同一个站点上多出来的会话，只留当前这一个。
 *
 * 为什么必须有：像 florr.io 这类 io 游戏，服务端**每个客户端只允许一条活跃会话**。
 * 之前每次 `--fresh` 都会留下一个还开着标签页的旧空间，攒到 4~5 个之后，
 * 新连接就永远卡在「连接中……」——实测清掉多余标签后立刻秒连。
 * 所以「只保留一个会话」不是优化，是能不能连上的前提。
 *
 * 安全边界：只动 agent 自己名下的空间；用户手开的标签页一律不动，只上报。
 */
export async function dedupeOriginSessions(task, page, origin, opts = {}) {
  const out = { closedSpaces: [], kept: [] };
  if (!origin || opts.dedupe === false) return out;

  let infos = [];
  try {
    const r = await task.cdp("Target.getTargets");
    infos = (r && r.targetInfos) || [];
  } catch {
    return out;
  }

  const sameOrigin = new Set(
    infos
      .filter((t) => t.type === "page" && String(t.url || "").startsWith(origin))
      .map((t) => t.targetId),
  );
  sameOrigin.delete(page.targetId); // 自己这个不关

  let spaces = [];
  try {
    spaces = await listTaskSpaces();
  } catch {
    return out;
  }

  for (const s of spaces) {
    if (s.ownership !== "agent") continue;
    if (String(s.name) === String(task.name)) continue;
    let tabs = [];
    try {
      tabs = await (await taskSpace(s.name)).tabs();
    } catch {
      continue;
    }
    const hit = tabs.filter((tb) => tb.targetId && sameOrigin.has(tb.targetId));
    if (!hit.length) continue;
    try {
      await (await taskSpace(s.name)).finish({ keep: [] });
      out.closedSpaces.push(s.name);
      for (const h of hit) sameOrigin.delete(h.targetId);
    } catch {
      out.kept.push(s.name);
    }
  }

  // 剩下的同源标签不属于任何 agent 空间 → 大概率是用户自己开的，不擅自动
  for (const id of sameOrigin) out.kept.push(`unmanaged:${id}`);
  return out;
}

// ---------------------------------------------------------------- 挂死探测

/** 页面主线程被卡住（`evaluate` 不返回）。见 probeAlive。 */
export class PageHungError extends Error {
  constructor(ms, label = "") {
    super(`页面主线程无响应（>${ms}ms）${label ? "：" + label : ""}`);
    this.name = "PageHungError";
    this.hung = true;
    this.timeoutMs = ms;
  }
}

/**
 * 主线程健康探测 —— 画布游戏里**最阴的一类故障**就是"页面卡死"：
 *   截图照常能拍（截图不走页面 JS），画面看着也像个正常界面，
 *   但一切点击、以及点击后的判定**全部无效**。
 * 实测 florr.io 卡在「连接中……」时正是如此：`page.evaluate` 一直不返回，
 * 而只靠截图永远看不出"卡了"，于是要等上层判 loading 判够次数才发现（几分钟 + 十几次模型调用）。
 *
 * 这里的信号便宜且明确：让 `evaluate` 和一个短超时赛跑。
 * 返回 `true` = 活着 / `false` = 挂死；**不抛错**（调用方按布尔用）。
 * 拿不到 `evaluate` 的页面（老接口 / 被 mock）一律当活着 —— 探测本身绝不该成为新的故障点。
 */
export async function probeAlive(page, timeoutMs = 3000) {
  if (!page || typeof page.evaluate !== "function") return true;
  let timer = null;
  try {
    await Promise.race([
      page.evaluate(() => 1),
      new Promise((_res, rej) => {
        timer = setTimeout(() => rej(new PageHungError(timeoutMs)), timeoutMs);
      }),
    ]);
    return true;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------- 步骤执行

/** 写/删 localStorage。返回实际写了什么、删了什么，以及 `k=v` 明细（排障时要能看见值）。 */
async function writeStorage(page, s) {
  const items = s.items || {};
  const remove = s.remove || [];
  return page.evaluate(
    ({ items, remove }) => {
      const written = [];
      const detail = [];
      const removed = [];
      for (const [k, v] of Object.entries(items)) {
        const sv = String(v);
        localStorage.setItem(k, sv);
        written.push(k);
        detail.push(`${k}=${sv.length > 40 ? `${sv.slice(0, 40)}…` : sv}`);
      }
      for (const k of remove) {
        if (localStorage.getItem(k) !== null) {
          localStorage.removeItem(k);
          removed.push(k);
        }
      }
      return { written, removed, detail };
    },
    { items, remove },
  );
}

/** 读一组 localStorage 键的当前值（不存在为 null）。 */
async function readStorage(page, keys) {
  return page.evaluate(
    (keys) => Object.fromEntries(keys.map((k) => [k, localStorage.getItem(k)])),
    keys,
  );
}

/**
 * entry / routine 步骤执行器。不认识 `type` 的步骤**记一条 skip 继续跑**（向前兼容，
 * 所以往注册表里加新类型不会打挂老版本）。
 *
 *   { type:"wait",          ms }                                  死等
 *   { type:"click",         at:[fx,fy], label }                   点一下（**过点击禁区**，命中即抛 blocked）
 *   { type:"key",           key, label }                          按键
 *   { type:"waitCanvas",    timeout }                             等 canvas 就绪
 *   { type:"waitFor",       js, timeout }                         等页面里某个表达式为真
 *   { type:"probe",         timeout, label }                      主线程健康探测；挂了**抛 PageHungError**
 *   { type:"setStorage",    items:{k:v}, remove:[k] }             写/删 localStorage（无条件）
 *   { type:"ensureStorage", items, remove, settleMs, waitUntil }  同上，但**已是目标值就整步跳过**；
 *                                                                 真改了才 reload 让设置生效
 *   { type:"reload",        waitUntil, timeout, settleMs }        显式整页重载
 *   { type:"retry",         times, steps:[...], settleMs, ... }   跑子步骤；失败/挂死 → **重载后重试**
 *
 * `retry` 是给"入口一次点不进去"用的：florr.io 点完『以游客身份游玩』可能永久卡在
 * 「连接中……」（主线程挂死），配 `probe` 就能立刻判出来并重载重来，而不是干等到天亮。
 * 点击禁区被挡（`err.blocked`）**不重试** —— 那是配置错了，重载一百次也一样。
 */
/**
 * `runSteps` 认识的步骤类型 —— **单一真值**。
 * 注册表测试拿它去校验 games.json（写错一个 type 名会被立刻抓住，而不是运行时静默 skip），
 * 文档也照它写。加新步骤类型就改这一行。
 */
export const STEP_TYPES = [
  "wait",
  "click",
  "key",
  "waitCanvas",
  "waitFor",
  "probe",
  "setStorage",
  "ensureStorage",
  "reload",
  "retry",
];

export async function runSteps(page, steps) {
  const log = [];
  for (const s of steps || []) {
    switch (s.type) {
      case "wait": {
        const ms = s.ms ?? 1000;
        await page.waitForTimeout(ms);
        log.push(`wait ${ms}ms`);
        break;
      }

      case "click": {
        // 走 clickAt：入口点击同样要过点击禁区（用户明确要求"商店/退出绝不许点"）
        const [x, y] = await clickAt(page, s.at[0], s.at[1], s.label || "click");
        log.push(`click (${x},${y}) ${s.label || ""}`.trim());
        break;
      }

      case "key": {
        await page.keyboard.press(s.key);
        log.push(`key ${s.key} ${s.label || ""}`.trim());
        break;
      }

      case "waitCanvas": {
        await page.waitForFunction(
          () => {
            const c = document.querySelector("canvas");
            return !!c && c.width > 0 && c.height > 0;
          },
          undefined,
          { timeout: s.timeout ?? 30000 },
        );
        log.push("canvas ready");
        break;
      }

      case "waitFor": {
        await page.waitForFunction(s.js, undefined, { timeout: s.timeout ?? 15000 });
        log.push(`waitFor ${String(s.js).slice(0, 48)}`);
        break;
      }

      case "probe": {
        const ms = s.timeout ?? 3000;
        if (!(await probeAlive(page, ms))) {
          log.push(`probe HUNG>${ms}ms ${s.label || ""}`.trim());
          throw new PageHungError(ms, s.label || "");
        }
        log.push(`probe ok ${s.label || ""}`.trim());
        break;
      }

      case "setStorage": {
        const r = await writeStorage(page, s);
        log.push(`setStorage +[${r.detail.join(",")}]${r.removed.length ? ` -[${r.removed.join(",")}]` : ""}`);
        break;
      }

      case "ensureStorage": {
        const keys = [...Object.keys(s.items || {}), ...(s.remove || [])];
        if (!keys.length) {
          log.push("ensureStorage 没给 items/remove，跳过");
          break;
        }
        // 读当前值要跑页面 JS —— 页面挂着就会卡住，所以先探活，挂了就抛给 retry 处理
        if (!(await probeAlive(page, s.timeout ?? 3000))) throw new PageHungError(s.timeout ?? 3000, "ensureStorage 读当前值");
        const cur = await readStorage(page, keys);
        let need = false;
        for (const [k, v] of Object.entries(s.items || {})) if (cur[k] !== String(v)) need = true;
        for (const k of s.remove || []) if (cur[k] !== null) need = true;
        if (!need) {
          log.push(`ensureStorage 已是目标值，跳过（不刷新）`);
          break;
        }
        const r = await writeStorage(page, s);
        // 设置类改动（florr 的服务器/语言）**只在游戏重启后生效** → 必须自己重载一次
        await page.reload({ waitUntil: s.waitUntil || "commit", timeout: s.timeout ?? 30000 });
        await page.waitForTimeout(s.settleMs ?? 8000);
        log.push(`ensureStorage +[${r.detail.join(",")}]${r.removed.length ? ` -[${r.removed.join(",")}]` : ""} → 已重载生效`);
        break;
      }

      case "reload": {
        await page.reload({ waitUntil: s.waitUntil || "commit", timeout: s.timeout ?? 30000 });
        const settle = s.settleMs ?? 0;
        if (settle) await page.waitForTimeout(settle);
        log.push(`reload${settle ? ` + ${settle}ms` : ""}`);
        break;
      }

      case "retry": {
        const times = Math.max(1, s.times ?? 2);
        let lastErr = null;
        for (let attempt = 1; attempt <= times; attempt++) {
          try {
            const sub = await runSteps(page, s.steps || []);
            log.push(`retry#${attempt} ok（${sub.length} 步）`);
            lastErr = null;
            break;
          } catch (err) {
            if (err && err.blocked) throw err;   // 点了禁区 = 配置错，重试无意义
            lastErr = err;
            log.push(`retry#${attempt} 失败：${String((err && err.message) || err).slice(0, 90)}`);
            if (attempt >= times) break;
            if (s.reloadOnRetry !== false) {
              try {
                await page.reload({ waitUntil: s.waitUntil || "commit", timeout: s.timeout ?? 30000 });
              } catch (e2) {
                log.push(`retry 重载失败：${String((e2 && e2.message) || e2).slice(0, 60)}`);
              }
            }
            await page.waitForTimeout(s.settleMs ?? 10000);
          }
        }
        if (lastErr) throw lastErr;
        break;
      }

      default:
        log.push(`skip unknown step: ${s.type}（已知：${STEP_TYPES.join("/")}）`);
    }
  }
  return log;
}
