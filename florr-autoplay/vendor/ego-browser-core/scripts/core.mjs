// ego-browser-core —— 浏览器与任务空间的底座。与"游戏"无关，任何浏览器任务都能复用。
//
// 只负责四件事：
//   1) 任务空间的生命周期（续用 / 健康校验 / 丢弃重建）
//   2) 截图（带时间戳 + latest 副本）
//   3) 视口相对坐标 → 绝对像素
//   4) 通用 JSON / 文件小工具
//
// 依赖：运行在 `ego-browser nodejs` 内部（有 taskSpace 全局）。

import os from "node:os";

const SELF = decodeURIComponent(import.meta.url.replace(/^file:\/\//, ""));
const SCRIPTS_DIR = SELF.slice(0, SELF.lastIndexOf("/"));
export const SKILL_DIR = SCRIPTS_DIR.slice(0, SCRIPTS_DIR.lastIndexOf("/"));
export const SKILLS_ROOT = SKILL_DIR.slice(0, SKILL_DIR.lastIndexOf("/"));

// 🔴 不要在这里写死某个用户名：仓库是公开的，换一台机器就全错。
const HOME = process.env.HOME || os.homedir();
// 🔴 RUNS_DIR 可被 EGO_RUNS_DIR 覆盖（2026-10-01 加）—— 这是「四路隔离」的第一路，
//    也是**最要紧的一路**：earlier 只 petalstats.mjs / knowledge.mjs 认这个变量，
//    daemon.mjs 全靠这里的 core.RUNS_DIR 拼 rl.json / stats.json / ui-cache.json /
//    learned.json / hud-color-anchors.json / petal-names.json 以及截图与事件目录。
//    两边都认的话，两套打法（基线 vs RSI）才能各占一份"家"，不然 Q 表会互相污染
//    （#28 那类事故：两套 daemon 抢同一份 rl.json，学习信号打架）。
//    不设时落到 dsh 自留地，而不是 WorkBuddy 的目录（2026-10-02：把最后那处回退从
//    ~/.workbuddy/ego-game-runs 挪到 ~/.dsh/florr-runs —— 挂机链路不能赖在别的宿主上，
//    而且那个默认值让"面板看着有数、Q 表其实写在另一处"的拆分一直没人发现）。
export const RUNS_DIR = process.env.EGO_RUNS_DIR || `${HOME}/.dsh/florr-runs`;
export const STATE_PATH = process.env.EGO_STATE_PATH || `${HOME}/.dsh/florr-state.json`;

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

// ---------------------------------------------------------------- 视口钉死
//
// ⚠️ 2026-09-19 实测（ego lite 0.5.0.28）：视口会**随时间塌缩**，而且每一步正好减半：
//     1910x842 → 955x421 → 478x211 → 239x106 → 4x2 …
//   看着像渲染压力下的"动态降分辨率"。塌缩是**静默**的：页面照常跑、截图照常拍，
//   只是 page.info() 与 page.screenshot() 一起变小 —— 于是 at() 算出的绝对坐标
//   跟游戏实际接受的热区对不上。表现：
//     · 起名页点「确定」点空 → 一直停在起名页（login_fill 反复失败）
//     · 换装拖拽"没落地"（日志 issued=3 / applied=0，目标格底色纹丝不动）
//   而在**同一时刻**另开一个 nodejs 客户端去读，info() 又是好的 —— 说明它还会来回抖，
//   所以"截图时多大"和"拖拽时多大"可能不是同一个值，换算必然错位。
//
//   唯一的解法是 CDP 的 Emulation.setDeviceMetricsOverride：把 CSS 视口**锁死**，
//   info() 与截图都稳定回到 1910x842，落点也就跟着对上。
//   ⚠️ task.cdp 只接受 `Target.` / `Browser.` 前缀的命令（会报 "only supports Target. and Browser."），
//      这条必须走 **page.cdp**。
export const PIN_W = 1910;
export const PIN_H = 842;

/**
 * 把视口钉死到固定尺寸（默认 1910x842 —— 注册表里那套相对坐标就是按这一档标定的）。
 * 幂等、便宜（一次 CDP 往返），随时可以重复调。**绝不抛错**：钉不住也要让调用方继续走。
 */
export async function pinViewport(page, w = PIN_W, h = PIN_H) {
  try {
    if (typeof page.cdp !== "function") return { ok: false, why: "page.cdp 不可用" };
    await page.cdp("Emulation.setDeviceMetricsOverride", {
      width: w, height: h, deviceScaleFactor: 1, mobile: false,
    });
    return { ok: true, w, h };
  } catch (err) {
    return { ok: false, why: String((err && err.message) || err).slice(0, 120) };
  }
}

/**
 * 视口现在"正不正"？返回 null = 正常；否则返回一个原因串（"size" / "dpr" / "error"）。
 *
 * 为什么要**同时**看尺寸与 DPR：
 *   · 尺寸不对 → 塌缩（info() 直接变小）；
 *   · 尺寸对但 DPR≠1 → Emulation 覆写掉回了原生 2 倍。实测修好塌缩之后仍偶尔拍到
 *     3820x1684（正好 1910x842 的 2 倍）—— 因为截图是按 deviceScaleFactor 成像的，
 *     而 info().w/h 在原生窗口下**也**是 1910x842，光看尺寸发现不了。
 * 这一档一错，loadout 里那套"按 1910x842 标定"的绝对像素阈值（花瓣块尺寸/面积/排除半径）
 * 就整体失效 —— 正是"背包明明开了却一格都认不出"的成因。
 */
async function dprNow(page, ms = 400) {
  try {
    // evaluate 在页面被占满时可能不返回 —— 用超时兜住，绝不让它拖住主循环。
    const r = await Promise.race([
      page.evaluate(() => window.devicePixelRatio),
      new Promise((res) => setTimeout(() => res(null), ms)),
    ]);
    return r == null ? null : Number(r);
  } catch {
    return null;
  }
}

export async function viewportOff(page, w = PIN_W, h = PIN_H) {
  try {
    const i = await page.info();
    const W = i.w || i.pw || 0;
    const H = i.h || i.ph || 0;
    if (Math.abs(W - w) > 4 || Math.abs(H - h) > 4) return "size";
    const dpr = await dprNow(page);
    if (dpr && Math.abs(dpr - 1) > 0.01) return "dpr";
    return null;   // dpr 取不到（超时）时按"正常"处理，避免慢页面把主循环拖成每步重钉
  } catch {
    return "error"; // 读不到尺寸就当不正，触发一次重钉
  }
}

/**
 * 「按需重钉」：正常就什么都不做，不正才补一发 setDeviceMetricsOverride。
 * 主循环每步开头调它 —— 多出来的只是一次 info()（本来 also 躲不掉）+ 落 DPR 时的一次 evaluate。
 */
export async function ensureViewport(page, w = PIN_W, h = PIN_H) {
  const why = await viewportOff(page, w, h);
  if (!why) return { repinned: false, ok: true, w, h };
  const r = await pinViewport(page, w, h);
  return { repinned: r.ok, why, ...r };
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
/**
 * 推进一帧（给拖拽当 pump 用）。
 *
 * 为什么要有它：拖拽的 pump 原来直接调 `shot()`（整页截图 + 落盘 + copyFile latest.png）。
 * 那玩意**成本是无界的** —— 空闲时中位 84ms，但 daemon 满载（VLM 在跑、磁盘在写）时
 * 可能几百毫秒一次，两次 pump 就把「按下→松开」从 ~960ms 顶过 florr 拿起超时的 ~1500ms，
 * 表现成**间歇性**的"拖了但没落地"（09-18 实测 23 次拖拽只落地 11 次，且成败交替）。
 * 而"推一帧"本质上只需要等一次 rAF，成本 ~16ms 且**不受磁盘/负载影响**。
 *
 * 风险与兜底：页面被后台节流时 rAF **不会**回调，那就退化成"根本没推帧" ——
 * 所以必须有超时，并在超时后调用 `onStalled`（默认行为交给调用方，通常是退回截图强制合成）。
 *
 * @returns 是否真的等到 rAF（false = 被节流/超时，已走 onStalled）
 */
export async function pumpFrame(page, opts = {}) {
  const { timeoutMs = 120, onStalled = null } = opts;
  let fired = false;
  try {
    await Promise.race([
      page.evaluate(() => new Promise((r) => {
        // 等两帧：拿起后的重绘通常落在下一帧，第二帧才是"稳定态"
        requestAnimationFrame(() => requestAnimationFrame(() => r(1)));
      })).then(() => { fired = true; }).catch(() => {}),
      new Promise((r) => setTimeout(r, timeoutMs)),
    ]);
  } catch { /* evaluate 失败就当没推成 */ }
  if (!fired && onStalled) await onStalled().catch(() => {});
  return fired;
}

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

// ---------------------------------------------------------------- 「起名页」

/**
 * 找「起名页」上的输入框与「确定」按钮（**纯几何、无副作用**，可以直接喂合成图测）。
 *
 * 背景（2026-09-18 实测）：florr.io 点完「以游客身份游玩」，如果本地没有可用的游客账号，
 * 到的**不是**带「开始」的标题页，而是"这朵美丽的小花叫做……"这一页 —— 一个输入框 + 一个
 * 「确定」。daemon 的 menu 分支只认「开始」按钮，于是把 ui-cache 里那套旧坐标套上去，
 * 点在**空白草地**上，整轮 0% 在局内（日志里 menu_click 一直 source=cache，坐标永远不变）。
 *
 * 判据为什么这么写（两条都是踩出来的）：
 *  · **不能对所有近白像素取 bbox**：白色的东西不止输入框 —— 白标题 "florr.io"、提示文字、
 *    右上角的白色小圆点都会被算进去，实测 bbox 被撑成 245px 高（真输入框只有 ~43px）。
 *    输入框的特征是**一整行连续的白**，所以按行找最长连续白段。
 *  · **「确定」不能靠颜色找**：它没输入时是灰的、输入有效后变蓝（两种都截图见过）。
 *    改成"白框右缘往右第一块**既不是白也不是草地绿**的连续块" —— 草地绿实测 #459a5c，
 *    这个判据对灰/蓝/任何高亮色都成立。
 *
 * @returns {{ok:false, why:string} | {ok:true, field:number[], fieldAt:number[], submit:number[]|null, submitAt:number[]|null, ...}}
 */
export function findNameField(img, opts = {}) {
  if (!img || !img.width) return { ok: false, why: "没有可用帧" };
  const W = img.width, H = img.height;
  // 白条长度阈值按宽度取比例，别写死像素（换分辨率就废）
  const minRun = opts.minRun ?? Math.round(W * 0.13);
  // 上界同样重要：**一大片白面板**（比如死亡结算面板）也会给出很长的白条，
  // 而输入框从来不会占掉半个屏幕。没有这条上界，别的界面会被误判成起名页。
  const maxRun = opts.maxRun ?? Math.round(W * 0.45);
  const yFrom = Math.round(H * (opts.yFrom ?? 0.15));
  const yTo = Math.round(H * (opts.yTo ?? 0.75));
  const xFrom = Math.round(W * (opts.xFrom ?? 0.10));
  const xTo = Math.round(W * (opts.xTo ?? 0.90));
  const isWhite = (c) => !!c && c[0] > 232 && c[1] > 232 && c[2] > 232;
  const isGrass = (c) => !!c && c[1] > c[0] + 25 && c[1] > c[2] + 25;
  const cx = (x, y) => {
    const o = (y * W + x) * img.bpp;
    return img.colorType === 3
      ? [img.palette[img.data[o] * 3], img.palette[img.data[o] * 3 + 1], img.palette[img.data[o] * 3 + 2]]
      : [img.data[o], img.data[o + 1], img.data[o + 2]];
  };
  /** 某一行的最长连续白段长度 */
  const rowRun = (y) => {
    let run = 0, start = -1, best = 0, bestX = -1;
    for (let x = xFrom; x < xTo; x++) {
      if (isWhite(cx(x, y))) { if (!run) start = x; run++; if (run > best) { best = run; bestX = start; } }
      else run = 0;
    }
    return { len: best >= minRun && best <= maxRun ? best : 0, x0: bestX, x1: bestX + best - 1 };
  };

  // ① 最长的那条白带
  let best = null;
  for (let y = yFrom; y < yTo; y++) {
    const r = rowRun(y);
    if (r.len && (!best || r.len > best.len)) best = { y, ...r };
  }
  if (!best) {
    return { ok: false, why: `画面中段没有长度落在 ${minRun}~${maxRun}px 的连续白条 —— 不是起名页` };
  }

  // ② 上下扩到白条不够长，得到输入框的完整高度
  let yTop = best.y, yBot = best.y;
  while (yTop > 0 && rowRun(yTop - 1).len) yTop--;
  while (yBot < H - 1 && rowRun(yBot + 1).len) yBot++;
  const field = [best.x0, yTop, best.x1, yBot];
  const fieldAt = [(field[0] + field[2]) / 2 / W, (field[1] + field[3]) / 2 / H];

  // ③ 白框右缘往右：第一块**非草地**的连续块 = 「确定」
  //    ⚠️ 终止符只能是**草地绿**，不能是"白"：按钮里的文字本身是白的，
  //       真机实测用"非白即断"会把按钮截掉一半（中心从 0.602 偏到 0.578）。
  //    ⚠️ 起步也不能是"第一个非白非草像素"：白框自己带一圈**深色描边**（实测 1074~1078），
  //       那 5px 会被当成按钮起点，紧接着的 6px 草缝就把它"结束"掉，于是整块按钮认不出来。
  //       正确做法：**先确认走过了那条缝（连续 ≥3px 草）**，之后的第一个非草像素才算按钮起点。
  const cyRow = Math.round((yTop + yBot) / 2);
  const xEnd = Math.min(W, field[2] + 400);
  let bx0 = -1, bx1 = -1, gapRun = 0, gapSeen = false;
  for (let x = field[2] + 1; x < xEnd; x++) {
    const g = isGrass(cx(x, cyRow));
    if (!gapSeen) {
      if (g) { gapRun++; if (gapRun >= 3) gapSeen = true; } else gapRun = 0;
      continue;
    }
    if (g) {
      if (bx0 < 0) continue;   // 缝还没走完（按钮尚未开始）
      break;                   // 草又出现 = 按钮到此结束
    }
    if (bx0 < 0) bx0 = x;
    bx1 = x;
  }
  let submit = null, submitAt = null;
  if (bx1 > bx0 + 20) {
    // 竖向：挑一列靠左的"留白"（按钮内没有文字），沿它上下扩。
    // 判据同样只用草地绿 —— 按钮里面的白字是按钮的一部分，不是边界。
    let col = bx0 + 4;
    const colOk = (y) => !isGrass(cx(col, y));
    let bTop = cyRow, bBot = cyRow;
    while (bTop > 0 && colOk(bTop - 1)) bTop--;
    while (bBot < H - 1 && colOk(bBot + 1)) bBot++;
    // 扩不出高度就退回输入框的竖直范围 —— 两者本来就是同一条带
    if (bBot - bTop < 10 || bBot - bTop > (yBot - yTop) * 2.5) { bTop = yTop; bBot = yBot; }
    submit = [bx0, bTop, bx1, bBot];
    submitAt = [(bx0 + bx1) / 2 / W, (bTop + bBot) / 2 / H];
  }
  return { ok: true, field, fieldAt, submit, submitAt, why: submit ? null : "找到输入框但没认出「确定」，调用方需用注册表兜底坐标" };
}

/**
 * 「起名页」出现就填昵称并提交；**没出现就什么都不做**。
 *
 * 为什么设计成"自检 + 幂等"而不是让调用方先判断页面：
 * florr.io 这一页是 canvas 画的，DOM 里查不到（`document.querySelector("input")` 是 0 个，
 * `body.innerText` 只有 "Loading..."），所以"是不是这一页"只能看图。而"先问再答"会把
 * 判断逻辑散到每个调用点 —— 不如让这一个函数自己看图、自己决定要不要动手。
 *
 * 昵称是**永久唯一、确认后不可更改**的，所以这里必须能识别"提交了但没生效"，
 * 并改用带随机后缀的名字重试（`attempts`）。名字本身由注册表给（`game.login.name`）。
 *
 * @param cfg  { name, minLen, maxLen, attempts, fieldAt, submitAt } —— 一般直接传 game.login
 * @param opts { key, grab } —— grab 是取帧钩子（默认截图），测试可注入合成图
 */
export async function loginIfAsked(page, cfg = {}, opts = {}) {
  const {
    name = "petal", minLen = 3, maxLen = 12, attempts = 2,
    fieldAt: fbField = null, submitAt: fbSubmit = null,
    typeDelay = 55, afterSubmitMs = 9000, settleMs = 400,
  } = cfg;
  const key = opts.key || "game";

  const grab = opts.grab || (async () => {
    if (typeof page.screenshot !== "function") throw new Error("页面不支持截图");
    const s = await shot(page, key, "login-check");
    const P = await import("./pixels.mjs");
    return P.decodePng(await (await fs()).readFile(s.screenshot));
  });

  const probe = async () => {
    const img = await grab();
    return { img, found: findNameField(img, cfg.detect || {}) };
  };

  // ⚠️ 探测失败**绝不能**把调用方带走：入口步骤链是"点了游客 → 等 → 探活 → 认出起名页就填"，
  //    这里只是其中一环。取不到帧（假 page / 截图接口缺失 / 解码失败）就如实说"看不到"，
  //    让调用方按"不是起名页"继续走 —— 与 probeAlive 的立场一致。
  let f0;
  try {
    f0 = await probe();
  } catch (err) {
    return { asked: false, why: `取不到帧，无法判断是不是起名页：${String(err && err.message || err).slice(0, 80)}` };
  }
  if (!f0.found.ok) return { asked: false, why: f0.found.why };

  const rnd = () => Math.random().toString(36).replace(/[^a-z0-9]/g, "").slice(0, 3);
  const base = String(name).replace(/[^A-Za-z0-9]/g, "").slice(0, maxLen);

  const tried = [];
  for (let a = 0; a < attempts; a++) {
    const nm = (a === 0 ? base : `${base.slice(0, Math.max(minLen, maxLen - 3))}${rnd()}`).slice(0, maxLen);
    let cur;
    try {
      cur = a === 0 ? f0.found : (await probe()).found;
    } catch (err) {
      return { asked: true, ok: false, why: `第 ${a + 1} 次复检取不到帧：${String(err && err.message || err).slice(0, 60)}`, tried };
    }
    const f = cur;
    if (!f.ok) break;                                  // 已经不在起名页了 = 上一次生效了
    const fa = f.fieldAt || fbField;
    const sa = f.submitAt || fbSubmit;
    if (!fa) return { asked: true, ok: false, why: "识别到起名页但定位不到输入框坐标", tried };
    // 点一下输入框让它获得焦点（canvas 版输入框不会靠 DOM focus，只能靠点击）
    await clickAt(page, fa[0], fa[1], `起名页输入框`);
    await page.waitForTimeout(250);
    if (a > 0) for (let i = 0; i < maxLen + 4; i++) await page.keyboard.press("Backspace").catch(() => {});
    if (typeof page.keyboard.type === "function") await page.keyboard.type(nm, { delay: typeDelay });
    else for (const ch of nm) await page.keyboard.press(ch);
    await page.waitForTimeout(settleMs);
    if (!sa) return { asked: true, ok: false, why: `已填入「${nm}」但没有可点的「确定」`, tried };
    await clickAt(page, sa[0], sa[1], `起名页确定`);
    await page.waitForTimeout(afterSubmitMs);
    tried.push(nm);
    let after;
    try {
      after = await probe();
    } catch (err) {
      // 提交后取不到帧 —— 无法判定成败。宁可如实说"不知道"，也不要谎报成功。
      return { asked: true, ok: false, name: nm, tried, why: `提交后取不到帧，无法确认：${String(err && err.message || err).slice(0, 60)}` };
    }
    if (!after.found.ok) return { asked: true, ok: true, name: nm, attempts: a + 1, tried, why: null };
  }
  return { asked: true, ok: false, why: "提交后仍停在起名页（名字可能被占用，或服务端拒绝）", tried };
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
    // 🔴 suffix：同一台机器上跑**不止一条挂机路**（基线 / RSI 探索路）时必须各自一个空间。
    //    `taskSpace(name)` 是**按名字幂等**的，两条路都算出同一个 `task: florr.io` ⇒
    //    第二条会命中第一条的空间、拿到那张正在被对手路点击的页面 —— 两路互相干扰，
    //    而且不报错（看着两边都"在跑"，实际在一个页面上抢方向盘）。
    //    所以显式传 suffix 把名字分开（daemon.sh 的 cfg.spaceSuffix ← EGO_SPACE_SUFFIX）。
    const suffix = typeof opts.suffix === "string" ? opts.suffix.trim() : "";
    const baseName = def.space || `task: ${key}${suffix ? ` ${suffix}` : ""}`;
    // 幂等陷阱：同名会命中旧空间，所以 fresh 必须加时间戳后缀
    const name = opts.fresh ? `${baseName} #${Date.now()}` : baseName;
    task = await taskSpace(name);
    page = task.page("p1");
    reason = opts.fresh ? `created fresh space ${task.spaceId}` : reason;
  }

  // ---- URL 守卫：不管从哪条路拿到页面，都必须确认它**真的在目标站点上** ----
  //
  // 为什么这一步不能只是"记个理由"（2026-09-19 实测，代价是一整轮试跑）：
  //   上游 space 失效后，回退分支 `taskSpace(baseName)` 是**按名字**取空间的，
  //   取回来的还是同一个空间、同一个 `p1` 标签 —— 于是 `reason` 记着
  //   `url mismatch`，返回的却仍是那张跑偏的页面。而 florr.io 的入口步骤
  //   （games.json）里**没有 goto**，只有 waitCanvas/click/wait，
  //   所以任何一处都不会把页面导航回来：机器人对着一个停在
  //   `http://…:3000/`（本地另一个服务的后台页）的标签"玩"了 43 分钟，
  //   入口全过、每步出画面、HUD 还能读出 `0→8` 这种不可能跳级的垃圾数据，
  //   全程**零报错**。这种"静默跑偏"比崩溃难查得多，所以必须在源头堵死。
  //
  // 注意 `waitUntil` 用 "commit"：io 游戏的页面常常卡在资源加载上，
  // `load` 会一直不触发（见 monitor 模块的同类踩坑），"commit" 拿到导航即返回。
  let urlFix = null;
  if (origin) {
    const u = String((await page.url().catch(() => "")) || "");
    if (!u.startsWith(origin)) {
      try {
        await page.goto(def.url, { waitUntil: "commit", timeout: opts.gotoTimeoutMs ?? 45000 });
        urlFix = { from: u.slice(0, 160), to: def.url, ok: true };
      } catch (err) {
        urlFix = { from: u.slice(0, 160), to: def.url, ok: false, error: String(err?.message || err).slice(0, 160) };
      }
      reason = `${reason} | url_fixed(from=${u.slice(0, 80)})`;
    }
  }

  // 连上之前先做会话卫生：同站点留多个会话会让 io 游戏永远卡在「连接中」
  const hygiene = await dedupeOriginSessions(task, page, origin, opts);

  return { task, page, reused, reason, hygiene, urlFix };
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
 *   { type:"loginIfAsked",  name, ...login 配置 }                 **出现「起名页」才**填昵称并确定；
 *                                                                 不是那一页就整步跳过（自检幂等）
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
  "loginIfAsked",
];

export async function runSteps(page, steps, ctx = {}) {
  const log = [];
  // `loginIfAsked` 的配置默认从注册表取（`game.login`），步骤里可以逐项覆盖。
  // 步骤名和注册表名必须只有一个真值来源，否则改了一处另一处就漂了。
  const loginCfg = { ...(ctx.def?.login || {}), ...(ctx.login || {}) };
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

      case "loginIfAsked": {
        // 配置优先级：步骤里显式写的 > 注册表 game.login。所以先"步骤覆盖注册表"再合并步骤自身。
        const merged = { ...loginCfg, ...s };
        delete merged.type;
        const r = await loginIfAsked(page, merged, { key: ctx.key, grab: ctx.grab });
        log.push(r.asked
          ? `loginIfAsked 起名页：${r.ok ? `已用「${r.name}」提交成功` : `失败（${r.why}）`}`
          : `loginIfAsked 跳过（${r.why}）`);
        break;
      }

      case "retry": {
        const times = Math.max(1, s.times ?? 2);
        let lastErr = null;
        for (let attempt = 1; attempt <= times; attempt++) {
          try {
            const sub = await runSteps(page, s.steps || [], ctx);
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
