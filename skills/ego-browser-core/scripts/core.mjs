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

// ---------------------------------------------------------------- 步骤执行

/**
 * entry / routine 步骤执行器。支持：
 *   { type:"wait", ms }
 *   { type:"click", at:[fx,fy], label }
 *   { type:"key", key:"t", label }
 *   { type:"waitCanvas", timeout }
 */
export async function runSteps(page, steps) {
  const log = [];
  for (const s of steps || []) {
    if (s.type === "wait") {
      await page.waitForTimeout(s.ms ?? 1000);
      log.push(`wait ${s.ms ?? 1000}ms`);
    } else if (s.type === "click") {
      const [x, y] = await at(page, s.at[0], s.at[1]);
      await page.mouse.click(x, y, { label: s.label || "click" });
      log.push(`click (${x},${y}) ${s.label || ""}`.trim());
    } else if (s.type === "key") {
      await page.keyboard.press(s.key);
      log.push(`key ${s.key} ${s.label || ""}`.trim());
    } else if (s.type === "waitCanvas") {
      await page.waitForFunction(
        () => {
          const c = document.querySelector("canvas");
          return !!c && c.width > 0 && c.height > 0;
        },
        undefined,
        { timeout: s.timeout ?? 30000 },
      );
      log.push("canvas ready");
    } else {
      log.push(`skip unknown step: ${s.type}`);
    }
  }
  return log;
}
