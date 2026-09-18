// ego-game-daemon / test-talents.mjs —— 像素分析链路的回归测试。
//
// 为什么要有：这套东西全靠"从截图里算坐标"，一旦 PNG 解码或连通块出错，
// 表现是"天赋点莫名被点空"这种很难复现的现象。所以用一张**自己造的、答案已知**的
// PNG 把它钉住：画一块红面板 + 两个绿圆，解码后必须不多不少找到两个圆、圆心必须对得上。
//
// 跑法：node test-talents.mjs     （纯 Node，不需要浏览器）
// 注：ego-browser 的 nodejs 沙箱里也能跑，方便现场排障。

import zlib from "node:zlib";
import { decodePng, findBlobs, pickTiles, countColor } from "../../ego-browser-core/scripts/pixels.mjs";
import { judgeTalentPress, bagOpenCoord, noClickZones, installUiClickGuard, planTalentRetry, talentFailBackoffMs } from "./talents.mjs";
import * as core from "../../ego-browser-core/scripts/core.mjs";

// ---------------------------------------------------------------- 迷你 PNG 编码器
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** 用 rgbAt(x,y) 回调生成一张 8bit RGB PNG。 */
function encodePng(width, height, rgbAt) {
  const raw = Buffer.alloc(height * (1 + width * 3));
  let p = 0;
  for (let y = 0; y < height; y++) {
    raw[p++] = 0; // filter: none
    for (let x = 0; x < width; x++) {
      const [r, g, b] = rgbAt(x, y);
      raw[p++] = r; raw[p++] = g; raw[p++] = b;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;   // bit depth
  ihdr[9] = 2;   // colorType: truecolor RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---------------------------------------------------------------- 造一张已知答案的图
const RED = [216, 72, 72];
const GREEN = [125, 170, 120];
const W = 260, H = 160;
const CIRCLES = [{ cx: 60, cy: 50, r: 16 }, { cx: 190, cy: 110, r: 16 }];

const png = encodePng(W, H, (x, y) => {
  for (const c of CIRCLES) {
    if ((x - c.cx) ** 2 + (y - c.cy) ** 2 <= c.r ** 2) return GREEN;
  }
  return RED;
});

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}

console.log("[1] PNG 解码");
const img = decodePng(png);
check("尺寸正确", img.width === W && img.height === H, `got ${img.width}x${img.height}`);
check("色深/类型正确", img.bpp === 3 && img.colorType === 2);
check("背景像素 = 红", JSON.stringify(decodePng(png) && [img.data[0], img.data[1], img.data[2]]) === JSON.stringify(RED));

console.log("[2] 颜色计数");
check("红色占绝大多数", countColor(img, RED, 5) > 0.9 * W * H / 1);
check("绿色像素 ≈ 两个圆面积", Math.abs(countColor(img, GREEN, 5) - 2 * Math.PI * 16 * 16) < 220,
  `got ${countColor(img, GREEN, 5)}`);

console.log("[3] 连通块定位");
const blobs = findBlobs(img, GREEN, 30, [0, 0, W, H], 200).sort((a, b) => a.cx - b.cx);
check("正好找到 2 个绿块", blobs.length === 2, `got ${blobs.length}`);
if (blobs.length === 2) {
  check("圆心1 对得上", Math.abs(blobs[0].cx - CIRCLES[0].cx) <= 1.5 && Math.abs(blobs[0].cy - CIRCLES[0].cy) <= 1.5,
    `got (${blobs[0].cx},${blobs[0].cy})`);
  check("圆心2 对得上", Math.abs(blobs[1].cx - CIRCLES[1].cx) <= 1.5 && Math.abs(blobs[1].cy - CIRCLES[1].cy) <= 1.5,
    `got (${blobs[1].cx},${blobs[1].cy})`);
  check("直径 ≈ 32", Math.abs(blobs[0].w - 32) <= 2, `got ${blobs[0].w}`);
}

console.log("[4] 尺寸过滤（排除面板色带那种大色块）");
const band = [{ cx: 10, cy: 10, w: 720, h: 62, n: 9999 }, { cx: 10, cy: 10, w: 65, h: 64, n: 2000 }];
check("pickTiles 只留正方形小块", pickTiles(band, { minW: 40, maxW: 130 }).length === 1);
// 真图里绿节点是 65x65，红色面板是 640x640 —— 过滤器必须把两者分开
check("大色块被排除", pickTiles([{ cx: 1, cy: 1, w: 640, h: 640, n: 9e5 }], { minW: 40, maxW: 130 }).length === 0);

console.log("[5] 噪声尺寸");
const big = findBlobs(img, GREEN, 30, [0, 0, W, H], 100000);
check("minSize 卡住小目标", big.length === 0, `got ${big.length}`);

// 这是整个天赋逻辑里唯一"会对外界造成破坏"的判断：把点数变化翻译成"刚才那一下干了什么"。
// 判错的后果是把玩家已经加好的天赋取消掉，所以必须钉死。
console.log("[6] 点数变化 -> 动作判定");
check("点数 1->0 = 分配成功", judgeTalentPress(1, 0) === "allocated");
check("点数 0->1 = 按到了已分配节点（撤销）", judgeTalentPress(0, 1) === "revoked");
check("点数 2->1 = 分配成功", judgeTalentPress(2, 1) === "allocated");
check("点数 1->2 = 撤销", judgeTalentPress(1, 2) === "revoked");
check("点数不变 = 没生效", judgeTalentPress(3, 3) === "noop");
check("读不到点数(prev) = unknown, 不能当 0", judgeTalentPress(null, 0) === "unknown");
check("读不到点数(next) = unknown, 不能当 0", judgeTalentPress(2, null) === "unknown");
check("读不到点数(undefined) = unknown", judgeTalentPress(2, undefined) === "unknown");

// ---- 可复用性：找"打开背包"按钮的坐标，**不能依赖中文键名** ----
// 早先写死 `def.ui.actionBar.背包`，换个游戏/换个叫法就悄悄失效（表现为"背包永远打不开"）。
console.log("[7] bagOpenCoord：换游戏/换语言也要能找到开背包的点");
{
  const A = [0.021, 0.777];
  check("① def.backpack.openAt 优先（新游戏只要量这一个点）",
    JSON.stringify(bagOpenCoord({ backpack: { openAt: A } })) === JSON.stringify(A));
  check("② 英文键 bag 认得出来",
    JSON.stringify(bagOpenCoord({ ui: { actionBar: { bag: A } } })) === JSON.stringify(A));
  check("③ 英文键 BackPack 大小写不敏感",
    JSON.stringify(bagOpenCoord({ ui: { actionBar: { BackPack: A } } })) === JSON.stringify(A));
  check("④ 中文键「背包」也还认（兼容老注册表）",
    JSON.stringify(bagOpenCoord({ ui: { actionBar: { 背包: A } } })) === JSON.stringify(A));
  check("⑤ 别的语言/叫法：inventory、物品栏",
    JSON.stringify(bagOpenCoord({ ui: { actionBar: { inventory: A } } })) === JSON.stringify(A)
    && JSON.stringify(bagOpenCoord({ ui: { actionBar: { 物品栏: A } } })) === JSON.stringify(A));
  check("⑥ 键名陌生（如「天赋」）→ 不认，返回 null 交给模型兜底",
    bagOpenCoord({ ui: { actionBar: { 天赋: [0.1, 0.1] } } }) === null);
  check("⑦ 什么都没配 → null（不该硬编一个坐标出来）", bagOpenCoord({}) === null);
  check("⑧ 值不是数字数组 → 忽略", bagOpenCoord({ backpack: { openAt: ["a", "b"] } }) === null);
  // florr 真实 def 两条路都有，且是同一个点 —— 保证重构后行为不变
  check("⑨ openAt 与 actionBar 同时存在时以 openAt 为准",
    JSON.stringify(bagOpenCoord({
      backpack: { openAt: [0.02, 0.78] },
      ui: { actionBar: { 背包: [0.99, 0.99] } },
    })) === JSON.stringify([0.02, 0.78]));
}

// ---- 点击禁区：玩家明令禁止点进商店 / 退出 ----
// 模型是会指错的，所以防护做成坐标级禁区，而不是"相信模型不会指到那儿"。
console.log("[8] 点击禁区：商店/退出不许点，其余一切照常");
{
  const def = { ui: { topRow: {
    "$comment": "对局中左上角一排",
    "设置": [0.017, 0.038], "成就": [0.0458, 0.038], "公会": [0.0738, 0.038],
    "生物图鉴": [0.1026, 0.038], "商店": [0.1314, 0.038], "退出": [0.1602, 0.038],
  } } };
  const zones = noClickZones(def);
  check("① 识别出 2 个禁区（商店 + 退出）", zones.length === 2, `got ${zones.length}`);
  check("② 名字命得对", zones.map((z) => z.name).sort().join(",") === "商店,退出", JSON.stringify(zones.map((z) => z.name)));

  // 装上后，core.clickAt 命中禁区要抛错（失败优于静默）
  const n = installUiClickGuard(core, def);
  check("③ 装上了 2 处禁区", n === 2);

  // 直接问守卫：用相对坐标判断
  const g = core.getClickGuard();
  check("④ 商店坐标被挡", g(0.1314, 0.038) != null);
  check("⑤ 退出坐标被挡", g(0.1602, 0.038) != null);
  check("⑥ 商店附近偏一点（仍在容差内）也被挡", g(0.14, 0.05) != null);
  check("⑦ 背包坐标（左下角）放行", g(0.02, 0.78) === null);
  check("⑧ 正中央（开始按钮位置）放行", g(0.5, 0.5) === null);
  check("⑨ 设置/成就不在禁区名单里（不误伤）", g(0.017, 0.038) === null && g(0.0458, 0.038) === null);

  // clickAt 真命中要抛错且带 blocked 标记
  let blocked = false;
  try { await core.clickAt({ mouse: { click() {} }, info() {} }, 0.1314, 0.038, "test"); }
  catch (e) { blocked = !!e.blocked; }
  check("⑩ clickAt 命中商店会抛 blocked 错误", blocked);

  core.setClickGuard(null);   // 别污染其它用例
}

// ---- 天赋刷新的三档排期（planTalentRetry，纯函数）----
// 核心诉求：提高刷新频率不是"无脑更勤"，而是"有存货没花完时立刻补，没货时别白开面板"。
const CFG = { everyMs: 60000, idleMs: 180000, busyMs: 30000, busyCap: 3 };
console.log("[9] 天赋排期：有货快补、无货躺平、连击熔断");
{
  // ① 还剩点数没花完（按到已分配节点→停手）→ 30 秒后就补
  const a = planTalentRetry({ opened: true, points: 3 }, { ...CFG, busyStreak: 0 });
  check("① 剩 3 点 → busy 30s，且 streak 自增", a.waitMs === 30000 && a.busyStreak === 1, JSON.stringify(a));

  // ② 确认 0 点、且之后没升级 → 拉长到 idle 180s
  const b = planTalentRetry({ opened: true, points: 0 }, { ...CFG, lastLevelUpAt: 100, lastTalentZeroAt: 200 });
  check("② 0 点且未升级 → idle 180s", b.waitMs === 180000, JSON.stringify(b));

  // ③ 确认 0 点、但中间升过级 → 不拉长，按常规 60s
  const c = planTalentRetry({ opened: true, points: 0 }, { ...CFG, lastLevelUpAt: 500, lastTalentZeroAt: 200 });
  check("③ 0 点但升过级 → 常规 60s", c.waitMs === 60000, JSON.stringify(c));

  // ④ busy 连击到上限 → 熔断，退回常规 60s，不无限加速
  const d = planTalentRetry({ opened: true, points: 1 }, { ...CFG, busyStreak: 3 });
  check("④ busy 熔断 → 常规 60s", d.waitMs === 60000 && d.busyStreak === 3, JSON.stringify(d));

  // ⑤ 面板没打开 → 常规（交给调用方短重试）
  const e = planTalentRetry({ opened: false }, CFG);
  check("⑤ 面板没打开 → 常规间隔", e.waitMs === 60000, JSON.stringify(e));

  // ⑥ 读不到点数（null）→ 常规，不误伤
  const f = planTalentRetry({ opened: true, points: null }, CFG);
  check("⑥ 读不到点数 → 常规", f.waitMs === 60000, JSON.stringify(f));
}

// ---------------------------------------------------------------- 流程挂了要退避
// 与 planTalentRetry 是两件事：那个管"面板开对了但没花完"（该更快再试），
// 这个管"流程本身挂了"（再试没用，必须退避）。
// 真机事故（2026-09-18）：缓存把「天赋按钮」学成「成就」奖杯，于是每 30 秒撞一次、
// 一轮 56 次 `talents_fail`，吃掉整轮 42% 的步数而毫无产出。
console.log("\n== 天赋流程抛异常时的退避 ==");
{
  const CFG2 = { busyMs: 30000, idleMs: 180000 };
  const seq = [1, 2, 3, 4, 5, 6, 7].map((n) => talentFailBackoffMs(n, CFG2));
  check("指数退避 30s → 60s → 120s → 180s 封顶", JSON.stringify(seq) === JSON.stringify([30000, 60000, 120000, 180000, 180000, 180000, 180000]), JSON.stringify(seq));
  check("第一次失败不再留在 30 秒快档（这是 42% 浪费的直接来源）", talentFailBackoffMs(1, CFG2) >= 30000);
  check("封顶不会超过 idleMs", seq.every((v) => v <= CFG2.idleMs));
  check("脏入参（0/负数/NaN）按第 1 次算，不会返回 0", talentFailBackoffMs(0, CFG2) === 30000 && talentFailBackoffMs(NaN, CFG2) === 30000);
  check("idleMs 比 busyMs 小也不会倒挂", talentFailBackoffMs(9, { busyMs: 30000, idleMs: 1000 }) === 30000);
  // 退避一轮 20 分钟能撞几次 vs 老逻辑：直接算出"浪费量级"
  const oldCount = Math.floor(20 * 60 / 30);          // 老逻辑：20 分钟内每 30 秒一次
  let t = 0, n = 0;
  while (t < 20 * 60) { t += talentFailBackoffMs(++n, CFG2) / 1000; }
  check("20 分钟内的失败次数从 40 次降到个位数", oldCount === 40 && n <= 10, `老 ${oldCount} → 新 ${n}`);
}

// ---------------------------------------------------------------- 面板判据的"翻面"事故
// 这条是源码级断言（那段代码要真页面才跑得起来，离线测不了行为）。
// 事故：`def.talents.panel` 的绝对像素判据在两种分辨率下会**翻面** ——
//   真天赋面板 955×421  → 红像素 37674 < 50000 → 判"没开"（假阴性）
//   成就面板   1910×842 → 红像素 65338 ≥ 50000 → 判"已开"（假阳性）
// 于是"长按节点之后"的那次像素复检必然说"面板意外关闭"→ break → 天赋点一个都花不出去。
console.log("\n== 面板判据不可靠时不许当判据 ==");
{
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("./talents.mjs", import.meta.url), "utf8");
  check("像素判据说「没开」时**不再 break**（改由点数读取裁决）",
    !/if\s*\(\s*!openNow\.open\s*\)\s*\{\s*out\.reason\s*=\s*"面板意外关闭，收手";\s*break;/.test(src));
  check("保留了 openNow 的提示（排障时能看到判据说了什么）", /像素判据说面板已关闭/.test(src));
  check("紧接着仍有点数读取（那才是真判据）", /if\s*\(next == null\)\s*\{\s*out\.reason\s*=\s*"读不到天赋点，收手";\s*break;/.test(src));
  check("注释里记着翻面的实测数字（37674 / 65338），别被后人删掉", /37674/.test(src) && /65338/.test(src));
}

// ---------------------------------------------------------------- 背包面板判据
// 这条的由来（2026-09-18）：角色走到海边时，海水实测 (78,131,193) 与面板蓝 (96,144,208)
// **逐通道**差 (18,13,15) 全部 ≤ 当时配的 tol=32 → countColor 在"没开背包"的画面上数出
// 36,559 ≥ 阈值 30,000 → 判成"已打开" → readBackpack 跳过点击 → 在一张普通对局画面上
// 找到 1 个假花瓣格 → 配装得出"无需改动"。**全程不报错**，表现为"装备不是最优解"。
// 所以这里把"海水不能骗过面板判据"钉死。
console.log("\n== 背包面板判据：海水不能骗过它 ==");
{
  const { readFileSync, existsSync } = await import("node:fs");
  // ⚠️ 路径必须从 import.meta.url 解，不能用相对 cwd 的 "../../..." ——
  // 那样只有在"cd 到本脚本目录"时才跑得通，从 skills 根目录跑就会 ENOENT。
  const REG = JSON.parse(readFileSync(new URL("../../ego-game-registry/games.json", import.meta.url), "utf8"));
  const PB = REG.games["florr.io"].backpack.panel;
  const RR = `${process.env.HOME}/.workbuddy/ego-game-runs/florr.io/`;
  const px = await import("../../ego-browser-core/scripts/pixels.mjs");

  check(`面板判据带 tol 且已收紧（当前 tol=${PB.tol}，必须 ≤16）`, PB.tol <= 16,
    `tol=${PB.tol} —— 32 会把海水算进来`);
  check("注释里记着海水那个数（78,131,193）与本次教训", /78,131,193/.test(JSON.stringify(PB)));

  const OCEAN = [78, 131, 193];   // 海水实测色
  const PANEL = [98, 146, 209];   // 真面板实测色
  // 逐通道距离（countColor 的判据）—— 海水必须被判掉
  const per = (c, target) => Math.max(Math.abs(c[0] - target[0]), Math.abs(c[1] - target[1]), Math.abs(c[2] - target[2]));
  check(`海水到面板色的逐通道距离(${per(OCEAN, PB.color)}) > tol(${PB.tol}) → 不会被算进来`,
    per(OCEAN, PB.color) > PB.tol);
  check(`真面板色到目标色的逐通道距离(${per(PANEL, PB.color)}) ≤ tol(${PB.tol}) → 仍然算得进来`,
    per(PANEL, PB.color) <= PB.tol);

  // 真帧验收：有就跑，没有就跳过
  const closed = ["1789736006941-backpack.png", "1789736031940-d11.png"].map((f) => RR + f).filter(existsSync);
  const opened = ["1789730984642-backpack.png", "panel-top.png"].map((f) => RR + f).filter(existsSync);
  let closedMax = 0, openedMin = Infinity;
  for (const f of closed) {
    const n = px.countColor(decodePng(readFileSync(f)), PB.color, PB.tol, PB.box);
    closedMax = Math.max(closedMax, n);
    check(`真帧「没开」${f.split("/").pop()} → n=${n} < ${PB.minPx}`, n < PB.minPx);
  }
  for (const f of opened) {
    const n = px.countColor(decodePng(readFileSync(f)), PB.color, PB.tol, PB.box);
    openedMin = Math.min(openedMin, n);
    check(`真帧「开着」${f.split("/").pop()} → n=${n} ≥ ${PB.minPx}`, n >= PB.minPx);
  }
  if (closed.length && opened.length) {
    check(`两条线之间有 ≥10 倍间隔（没开 ${closedMax} ↔ 开着 ${openedMin}，${(openedMin / Math.max(closedMax, 1)).toFixed(0)} 倍）`,
      openedMin >= closedMax * 10);
  } else console.log("  - 跳过部分真帧断言：截图不全");

  // readBackpack 必须拒绝"有格子但面板判据说没开"这种自相矛盾的组合
  const tsrc = readFileSync(new URL("./talents.mjs", import.meta.url), "utf8");
  check("readBackpack 会因「面板判据说没开」而丢弃误检到的格子",
    /hasPred && r\.ok && !panelSeen/.test(tsrc) && /误检到/.test(tsrc));
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
