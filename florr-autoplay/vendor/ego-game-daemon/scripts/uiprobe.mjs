// uiprobe.mjs —— UI 随机探索探针（用户授权：随机按键 / 点图标，看有没有反馈）。
//
// 为什么单独一个模块：
//   🔴 **探针不能另开一个浏览器会话去探**（用户拍板：不要同时开两个 florr，两路会互相掐）。
//     所以探针必须挂在**当前这一路 daemon 手里那个 page** 上 —— 也就是只能由 daemon 主循环
//     调进来，不能做成独立小脚本自己 ensureSpace。这条约束决定了它的调用形状：
//     daemon 在旁路队列里 schedule("uiprobe", ...) → 复用同一个 page。
//
// 干什么：
//   ① 找这套输入面里**按下去真的有反应**的部分（键盘 + 可点图标），给 RL 探索用；
//   ② 每一条探针都产出**配对样本**（动作前 / 动作后两张截图 + 反馈标签 + 变化包围盒），
//      这些直接就是识别模型的训练素材 —— "这个位置 / 这个键到底有没有可交互元素"。
//
// 反馈判据（刻意保守，别骗自己）：
//   整体像素差在**游戏里几乎永远不为零**（角色走动、花瓣特效、HUD 呼吸），
//   所以整体 diff 只当旁证；真正判定"这个输入有反应"的是**目标邻域内的变化占比**
//   —— 以点击点 / 屏幕中心（按键）为圆心裁一块，看这块变了多少。
//   两边都记，最后用 `hot` 字段给结论。

const SELF = decodeURIComponent(import.meta.url.replace(/^file:\/\//, ""));
// 🔴 要跳**两**级：本文件在 vendor/ego-game-daemon/scripts/ 下，
//    scripts → ego-game-daemon → vendor 才是 SKILLS_ROOT。只跳一级会得到
//    ego-game-daemon 自己，import pixels 时直接 ERR_MODULE_NOT_FOUND。
const SCRIPTS_DIR = SELF.slice(0, SELF.lastIndexOf("/"));
const SKILL_DIR = SCRIPTS_DIR.slice(0, SCRIPTS_DIR.lastIndexOf("/"));
const SKILLS_ROOT = SKILL_DIR.slice(0, SKILL_DIR.lastIndexOf("/"));

const pixels = await import(`${SKILLS_ROOT}/ego-browser-core/scripts/pixels.mjs`);
const core = await import(`${SKILLS_ROOT}/ego-browser-core/scripts/core.mjs`);

// ── 候选输入面 ──────────────────────────────────────────────────────────────
// 🔴 键位不是猜的：对着官方 florr.io 键位表（Fandom Controls / Controls 中文维基）分档。
//    早期那份列表是"canvas 游戏大概吃数字键"的直觉产物，一对照就查出三个真会出事的点：
//      · w/a/s/d —— 官方是**键盘移动**（设置里默认关，开着就按 → 花跑离光标，白送一条命）
//      · Escape / Tab —— 官方是**设置 / 聊天类型**，按下去整块 UI 面板盖上来，
//        daemon 的 screen 判定会直接判成 menu，接着它可能对着面板乱点
//      · z/x/c/v/o/;/Enter —— 仓库 / 技能 / 转化 / 图鉴 / 存档 / 调试 / 聊天，全是开面板
//    所以键必须**带档位**才敢往随机探索的池子里放。
//
//    obs  = 纯观感，按下只改一个小状态或纯叠层，收得回来（默认开）
//    stance = 改战斗姿态（等价 bot 自己会做的事，但会短暂改变花瓣半径）
//    ui   = 开/关整块面板 —— 默认**不开**，要开显式传 --ui-probe-keys
//    move = 键盘移动 —— 默认**永远禁止**（会打乱 bot 的鼠标指向）
export const KEY_TABLE = {
  obs: ["q", "e", "r", "0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "Alt"],
  stance: [" ", "Shift"],
  ui: ["z", "x", "c", "v", "o", ";", "Enter", "Tab", "Escape", "M"],
  move: ["w", "a", "s", "d", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"],
};

/** 老调用方（测试）还在用单个数组，保留：默认档 = obs（最保守那档）。 */
export const KEYS = KEY_TABLE.obs;

/** 键位说明。emit 时带出去，看反馈的时候才知道这个键"本来应该"干什么。 */
export const KEY_DESC = {
  q: "花瓣转速 −", e: "花瓣转速 +",            // obs
  r: "主/副构筑切换",
  0: "切到 0 号花瓣槽", 1: "切到 1 号花瓣槽", 2: "切到 2 号花瓣槽",
  3: "切到 3 号花瓣槽", 4: "切到 4 号花瓣槽", 5: "切到 5 号花瓣槽",
  6: "切到 6 号花瓣槽", 7: "切到 7 号花瓣槽", 8: "切到 8 号花瓣槽",
  9: "切到 9 号花瓣槽", Alt: "标签/稀有度高亮",
  " ": "攻击位（花瓣张开）", Shift: "防御位（花瓣收拢）", // stance
  z: "仓库", x: "技能", c: "转化/合成", v: "图鉴", o: "存当前构筑", // ui
  ";": "调试信息", Enter: "进/退聊天", Tab: "聊天类型", Escape: "设置", M: "地图展开",
};

export function keysFor(allow) {
  const set = new Set(allow || ["obs"]);
  if (set.has("move")) set.add("obs");          // move 实际靠 obs 里的字母键表达
  const out = [];
  for (const tier of ["obs", "stance", "ui", "move"]) {
    if (!set.has(tier)) continue;
    for (const k of KEY_TABLE[tier]) out.push(k);
  }
  return out;
}

// 图标候选点分两档：
//   ring  = 贴边一圈（topRow 那几个按钮：商店 / 退出 / 公会 / 图鉴 / 成就 …）
//           🔴 这些是**导航按钮**，点了就是开面板 —— daemon 的 screen 判定会翻成 menu，
//           于是它下一步可能对着刚弹出来的面板乱点。所以归 "ui" 档，默认不探
//           （顶部那两颗 click_guard 已经命中的 商店/退出 更是明确禁区）。
//   field = 场内随机点。地图上除了中心（角色/刷怪区）和极少数固定按钮，
//           点下去的语义就是"攻击"，跟 bot 自己每步干的事一样，不会引入新失败面。
const ICON_RING = [
  [0.08, 0.12], [0.20, 0.12], [0.80, 0.12], [0.92, 0.12],
  [0.08, 0.86], [0.20, 0.86], [0.80, 0.86], [0.92, 0.86],
  [0.08, 0.55], [0.92, 0.55],
];

function pickIconPoint(allowRing) {
  if (allowRing && Math.random() < 0.55) {
    const p = ICON_RING[Math.floor(Math.random() * ICON_RING.length)];
    // 环形点附近抖 ±3%，免得每次都精确点在同一个像素上，测不出"这一带"的响应
    return [p[0] + (Math.random() - 0.5) * 0.06, p[1] + (Math.random() - 0.5) * 0.06];
  }
  // 场内：避开中心 ±12%，也避开最外 6% 的边（边上就是上面那圈导航按钮）
  return [0.18 + Math.random() * 0.64, 0.18 + Math.random() * 0.64];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 🔴 ego-browser 的 page.screenshot **不认 type 选项**（实测报
//   `received unknown option: type. Expected: { path?, fullPage?, clip?, scale?, raw? }`），
//   本仓库能跑的写法只有 core.mjs / daemon.mjs 那套：打到临时文件 → 读回 → decodePng。
//   顺手把临时文件删掉，别在 /tmp 里堆几千张废图（挂机一晚上就是几百次探针）。
let _fs = null;
let _os = null;
async function grab(page) {
  if (!_fs) { _fs = await import("node:fs/promises"); _os = await import("node:os"); }
  const p = `${_os.tmpdir()}/ego-uiprobe-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.png`;
  await page.screenshot({ path: p });
  let buf;
  try {
    buf = await _fs.readFile(p);
    return pixels.decodePng(buf);
  } finally {
    await _fs.unlink(p).catch(() => {});
  }
}

/** 两张同尺寸截图的整体差异比 + 变化包围盒。 */
export function diffReport(a, b) {
  const n = Math.min(a.data.length, b.data.length);
  let changed = 0, x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
  for (let i = 0; i < n; i += 4) {
    const d =
      Math.abs(a.data[i] - b.data[i]) +
      Math.abs(a.data[i + 1] - b.data[i + 1]) +
      Math.abs(a.data[i + 2] - b.data[i + 2]);
    if (d > 24) {
      changed += 1;
      const px = (i / 4) % a.w, py = Math.floor(i / 4 / a.w);
      if (px < x0) x0 = px;
      if (py < y0) y0 = py;
      if (px > x1) x1 = px;
      if (py > y1) y1 = py;
    }
  }
  const total = Math.max(1, n / 4);
  return {
    ratio: changed / total,
    box: x1 < 0 ? null : [x0, y0, x1, y1],
  };
}

/** 目标邻域（默认 22% 宽高的方框）内的变化占比 —— 判定"这个输入有没有反应"的真正依据。 */
function localDiff(a, b, cx, cy, half) {
  const x0 = Math.max(0, Math.round(cx - half)), x1 = Math.min(a.w - 1, Math.round(cx + half));
  const y0 = Math.max(0, Math.round(cy - half)), y1 = Math.min(a.h - 1, Math.round(cy + half));
  let changed = 0, total = 0;
  for (let y = y0; y <= y1; y += 2) {
    for (let x = x0; x <= x1; x += 2) {
      const i = (y * a.w + x) * 4;
      total += 1;
      const d =
        Math.abs(a.data[i] - b.data[i]) +
        Math.abs(a.data[i + 1] - b.data[i + 1]) +
        Math.abs(a.data[i + 2] - b.data[i + 2]);
      if (d > 24) changed += 1;
    }
  }
  return total ? changed / total : 0;
}

// ── 加载层识别 ──────────────────────────────────────────────────────────────
// 🔴 2026-10-03 实测（14 条探针逐张目视）：**13/14 落在 florr.io「连接中…… / 加载中……」画面**，
//    那块界面上按键与点击全无反应 —— localDiff 14/14 恒 0，样本全废，还白占一次探针配额。
//    两种画面区别很明显：加载层中央是**一整块白色描边大字**（florr.io / 连接中 / 加载中），
//    真局内中央是绿色游戏区，只有零星几个白色小花瓣。于是拿"中心区域接近白色的像素占比"
//    当判据，探针在动手之前先过这一道。
//    刻意**不**拿 daemon 的 screen 字段兜这件事：实测 i=91 那帧 decision 报 screen=ingame，
//    可同一轮的探针截图已经是「连接中」了 —— screen 那一层比画面慢一拍，靠它挡不住。
export const LOAD_LAYER_MAX = 0.06;

/** 中心区域（默认中央 30%）里"接近白色"的像素占比。纯函数，离线可测。 */
export function whiteRatio(img, cx = 0.5, cy = 0.5, half = 0.15) {
  if (!img || !img.data || !img.w || !img.h) return 0;
  const x0 = Math.max(0, Math.round((cx - half) * img.w));
  const x1 = Math.min(img.w - 1, Math.round((cx + half) * img.w));
  const y0 = Math.max(0, Math.round((cy - half) * img.h));
  const y1 = Math.min(img.h - 1, Math.round((cy + half) * img.h));
  let white = 0, total = 0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = (y * img.w + x) * 4;
      const r = img.data[i], g = img.data[i + 1], b = img.data[i + 2];
      total += 1;
      // 白字是"近白 + 低饱和"（字带黑描边，描边那圈不算白），别把浅绿/浅灰算进来
      if (r > 205 && g > 205 && b > 205 && Math.max(r, g, b) - Math.min(r, g, b) < 40) white += 1;
    }
  }
  return total ? white / total : 0;
}

/**
 * 跑一次随机探索。
 *
 * @returns {Promise<object>} 探针结果；`skipped` 为真表示本次什么都没做（禁区 / 页面不在局内）
 */
export async function probeUiOnce(page, { emit, dir, i = 0, stamp = Date.now(), allow } = {}) {
  const set = new Set(allow || ["obs", "stance", "field"]);
  const keys = keysFor(set);
  const before = await grab(page);
  // 🔴 加载层直接跳过（2026-10-03 修）：对着「连接中 / 加载中」按键、点击都不会有反应，
  //    与其产一条没有信息量的 cold 样本（还会把 hot 率稀释掉），不如老实记一条
  //    why=loadlayer 的跳过 —— 日志上一眼能看出"为什么这轮没样本"。
  const layerWhite = whiteRatio(before);
  if (layerWhite >= LOAD_LAYER_MAX) {
    const skip = {
      event: "ui_probe", i, kind: null, tier: null, target: null, stamp,
      skipped: true, why: "loadlayer", white: Number(layerWhite.toFixed(4)),
    };
    if (emit) emit(skip);
    return skip;
  }
  const wantKey = Math.random() < 0.5;

  let target, kind, tier, centerFx, centerFy, exec;
  if (wantKey && keys.length) {
    const k = keys[Math.floor(Math.random() * keys.length)];
    kind = "key";
    // 移动键只在显式放行时才进池；进了也照样按，但记进 tier 便于事后归因
    tier = Object.keys(KEY_TABLE).find((t) => KEY_TABLE[t].includes(k)) || "obs";
    target = k;
    centerFx = 0.5; centerFy = 0.5;
    exec = () => page.keyboard.press(k === " " ? "Space" : k);
  } else {
    const [fx, fy] = pickIconPoint(set.has("ui"));
    tier = set.has("ui") && (fx < 0.16 || fx > 0.84 || fy < 0.16 || fy > 0.84) ? "ui" : "field";
    // 坐标级禁区同样得过一遍：uiprobe 是**在寻路之外**乱点的，比模型指错更野，
    // 不挡的话可能把"不该点的地方"点掉，整个 bot 状态就歪了。
    //
    // 🔴 口径（2026-10-03 修）：`core.guardCheck` 是「返回字符串 = 禁止（字符串就是原因）、
    //    返回 null = 放行」，跟 clickAt 里那段完全一样。这里原来写成
    //    `!core.guardCheck(...)` —— **恰好反了**：守卫放行（返回 null）时反而跳过，
    //    于是随机点图标这条分支 100% 被吞，跑十几轮一条样本都出不来
    //    （日志里看着像"有探针事件"，其实全是 skipped，很容易误判成"页面没反应"）。
    const guardWhy = typeof core.guardCheck === "function" ? core.guardCheck(fx, fy) : null;
    if (guardWhy) {
      if (emit) emit({ event: "ui_probe", i, skipped: true, why: "guard", guard: String(guardWhy), kind: "click", tier, fx, fy });
      return { skipped: true, why: "guard", guard: String(guardWhy), kind: "click", tier, fx, fy };
    }
    kind = "click";
    target = [Number(fx.toFixed(3)), Number(fy.toFixed(3))];
    centerFx = fx; centerFy = fy;
    exec = () => core.clickAt(page, fx, fy, "uiprobe");
  }

  await exec();
  await sleep(280);
  const after = await grab(page);

  const all = diffReport(before, after);
  const local = localDiff(before, after, centerFx * before.w, centerFy * before.h, Math.round(before.w * 0.11));
  const hot = local >= 0.06 || all.ratio >= 0.05;

  let file = null;
  if (dir) {
    try {
      file = `${dir}/ui-probe/${stamp}-${kind}-${hot ? "hot" : "cold"}.png`;
      const fs = await import("node:fs/promises");
      await fs.mkdir(`${dir}/ui-probe`, { recursive: true });
      await fs.writeFile(file, pixels.encodePng(after));
    } catch {
      file = null;
    }
  }

  const rec = {
    event: "ui_probe", i, kind, tier, target, stamp,
    localDiff: Number(local.toFixed(4)),
    allDiff: Number(all.ratio.toFixed(4)),
    box: all.box,
    hot,
    white: Number(layerWhite.toFixed(4)),
    file,
  };
  if (emit) emit(rec);
  return rec;
}

/** 总开关：EGO_UI_PROBE 显式给数值才算开（"没给"= 关，与 rlKnobs 的口径不同，别照抄）。 */
export function uiProbeOn(v) {
  const s = String(v ?? "").trim().toLowerCase();
  return s === "1" || s === "true" || s === "on";
}
