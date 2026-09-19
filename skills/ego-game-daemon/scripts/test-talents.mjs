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
import { judgeTalentPress, nodeFill, pressOutcome, bagOpenCoord, noClickZones, installUiClickGuard, planTalentRetry, talentFailBackoffMs } from "./talents.mjs";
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

// ---------------------------------------------------------------- 未投资 vs 已投资
// 由来（2026-09-19，玩家原话：「点天赋的逻辑不对，总是在反复升级取消」）。
//
// 病根是**节点判据分不清两类节点**。注册表里 `talents.node.color=[125,170,120] tol=45`
// 的接受域是个 90³ 的立方体，实测：
//   · 容不下**未投资**的鲜绿填充 [148,234,120]（G 差 64 > 45）→ 它认不出"还能升级"那一类；
//   · 反而容得下**已投资**的橄榄色 [150,145,108]（差 25 ≤ 45）→ 两类在它眼里混在一起。
// 于是长按老是落在已分配过的节点上 → judgeTalentPress 判 revoked → 再花最多 3 次长按"装回"。
// 四轮统计 revoked/allocated ≈ 26%，runs 目录里堆了 1714 张 `talent-revoke` 截图。
//
// 修法（nodeFill）：取节点中心外侧一圈（半径 0.30×尺寸，**避开中间那个白色图标**）的
// **逐通道中位数**，算 chroma = max−min。实测 16 个真节点：未投资的鲜绿 114／明黄 147，
// 已投资的橄榄 42／蓝 40／灰 0 —— **中间是空谷**，阈值取 80。
console.log("\n== 天赋节点：未投资(鲜绿，可升级) vs 已投资(灰，按了会撤销) ==");
{
  const { readFileSync, existsSync } = await import("node:fs");
  const REG = JSON.parse(readFileSync(new URL("../../ego-game-registry/games.json", import.meta.url), "utf8"));
  const T = REG.games["florr.io"].talents, N = T.node;
  const VMIN = T.nodeVividMin ?? 80;
  const perMax = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

  // 实测的四种填充色（前两类是"未投资"，后两类是"已投资"）
  const VGREEN = [148, 234, 120], YELLOW = [248, 228, 101];
  const OLIVE = [150, 145, 108], GREY = [108, 108, 108];

  // ① 自己造一张已知答案的图：四块圆饼 = 四种填充（中心再挖一块白方块，模拟节点图标）
  const disks = [
    { cx: 70, cy: 70, r: 32, fill: VGREEN },
    { cx: 180, cy: 70, r: 32, fill: GREY },
    { cx: 290, cy: 70, r: 32, fill: OLIVE },
    { cx: 180, cy: 175, r: 32, fill: YELLOW },
  ];
  const W2 = 360, H2 = 250, ICON = 10;   // ICON = 中心白色图标的半边长
  const png2 = encodePng(W2, H2, (x, y) => {
    for (const d of disks) {
      if ((x - d.cx) ** 2 + (y - d.cy) ** 2 <= d.r ** 2) {
        // 正中那小块画成白（节点图标）—— 采样圈在 0.3r 处，必须躲开它
        if (Math.abs(x - d.cx) <= ICON && Math.abs(y - d.cy) <= ICON) return [255, 255, 255];
        return d.fill;
      }
    }
    return RED;
  });
  const img2 = decodePng(png2);
  const measure = (d) => nodeFill(img2, { cx: d.cx, cy: d.cy, w: d.r * 2, h: d.r * 2 }, { vividMin: VMIN });

  const g = measure(disks[0]), gr = measure(disks[1]), ol = measure(disks[2]), ye = measure(disks[3]);

  check("鲜绿(未投资) → vivid=true", g.vivid === true, JSON.stringify(g));
  check("灰(已投资) → vivid=false", gr.vivid === false, JSON.stringify(gr));
  check("橄榄+等级徽章(已投资) → vivid=false（这是最容易被误判成可点的一类）", ol.vivid === false, JSON.stringify(ol));
  check("明黄(未投资，另一个真实色) → vivid=true", ye.vivid === true, JSON.stringify(ye));

  check(`chroma 算得对：鲜绿 ${g.chroma} = 234−120`, g.chroma === VGREEN[1] - VGREEN[2], `got ${g.chroma}`);
  check(`chroma 算得对：灰 ${gr.chroma} = 0`, gr.chroma === 0, `got ${gr.chroma}`);
  check(`chroma 算得对：橄榄 ${ol.chroma} = 150−108`, ol.chroma === OLIVE[0] - OLIVE[2], `got ${ol.chroma}`);

  // ② 采样圈真的躲开了中心白色图标（否则 chroma 会被白色高光拉平）
  check("采样圈躲开了中心白色图标（fill 仍是填充色，没被白色污染）",
    JSON.stringify(g.fill) === JSON.stringify(VGREEN), JSON.stringify(g.fill));

  // ③ 空谷：两类之间必须有干净间隔，阈值落在里面 —— 这条断言的是**注册表配置**本身
  const vivMin = Math.min(g.chroma, ye.chroma), invMax = Math.max(gr.chroma, ol.chroma);
  check(`两类之间是空谷（已投资最高 ${invMax} < 未投资最低 ${vivMin}，间隔 ${vivMin - invMax}）`, invMax < vivMin);
  check(`注册表阈值 vividMin=${VMIN} 落在空谷内（${invMax} < ${VMIN} ≤ ${vivMin}）`, invMax < VMIN && VMIN <= vivMin);

  // ④ 阈值语义：≥ 才算 vivid（边界必须含等号，否则橄榄 42 在某些调参下会翻面）
  check("阈值含等号：chroma == vividMin → vivid", nodeFill(img2, { cx: 290, cy: 70, w: 64, h: 64 }, { vividMin: ol.chroma }).vivid === true);
  check("阈值含等号：chroma == vividMin−1 → 不 vivid", nodeFill(img2, { cx: 290, cy: 70, w: 64, h: 64 }, { vividMin: ol.chroma + 1 }).vivid === false);

  // ⑤ 脏入参一律返回 null（= "不作判断"），绝不能默认成"可点"
  check("img=null → vivid=null", nodeFill(null, { cx: 0, cy: 0, w: 10, h: 10 }).vivid === null);
  check("node=null → vivid=null", nodeFill(img2, null).vivid === null);
  const tiny = decodePng(encodePng(1, 1, () => RED));
  check("采样点全在图外 → vivid=null（样本不足 8 个就不猜）",
    nodeFill(tiny, { cx: 0, cy: 0, w: 10, h: 10 }).vivid === null);
  check("nodeFill 不改入参（不给调用方埋雷）",
    (() => { const t = { cx: 70, cy: 70, w: 64, h: 64 }; nodeFill(img2, t); return !("vivid" in t) && !("chroma" in t); })());

  // ⑥ 老判据为什么不行 —— 把"病因"本身钉成断言，后人调参时能立刻看出踩了什么
  check(`老判据认不出未投资那一类：鲜绿到 node.color 的距差 ${perMax(VGREEN, N.color)} > tol ${N.tol}`,
    perMax(VGREEN, N.color) > N.tol);
  check(`老判据却容得下已投资那一类：橄榄距差 ${perMax(OLIVE, N.color)} ≤ tol ${N.tol}（两类混在一起）`,
    perMax(OLIVE, N.color) <= N.tol);
  check("nodeFill 与老判据无关：就算把 node.color 改成任意值，chroma 结论不变",
    nodeFill(img2, { cx: 70, cy: 70, w: 64, h: 64 }).chroma === g.chroma);

  // ⑦ 真帧验收：2026-09-19 的真天赋面板（1910×842，10 天赋点，16 个节点里 3 个未投资）
  const real = new URL("../fixtures/talents/panel-florr-2026-09-19.png", import.meta.url);
  if (existsSync(real)) {
    const { findBlobs, pickTiles: pick } = await import("../../ego-browser-core/scripts/pixels.mjs");
    const rimg = decodePng(readFileSync(real));
    const items = pick(findBlobs(rimg, N.color, N.tol, N.box, N.minSize), { minW: N.minW, maxW: N.maxW, squareTol: 0.5 })
      .map((t) => ({ ...t, ...nodeFill(rimg, t, { vividMin: VMIN }) }));

    const rv = items.filter((x) => x.vivid), rn = items.filter((x) => !x.vivid);
    check(`真帧：颜色判据抓到 ${items.length} 个候选（>0）`, items.length > 0, `got ${items.length}`);
    check(`真帧：其中**两类都有**（未投资 ${rv.length} 个、已投资 ${rn.length} 个）—— 只抓到一类就说明判据退化`,
      rv.length > 0 && rn.length > 0, `未投资 ${rv.length} / 已投资 ${rn.length}`);
    if (rv.length && rn.length) {
      const hi = Math.max(...rn.map((x) => x.chroma)), lo = Math.min(...rv.map((x) => x.chroma));
      check(`真帧：空谷仍然存在（已投资最高 ${hi} < 未投资最低 ${lo}）`, hi < lo, `hi=${hi} lo=${lo}`);
      check(`真帧：注册表阈值 ${VMIN} 在这张真图上也分得开`, hi < VMIN && VMIN <= lo);
      check("真帧：未投资的三个都是绿色系（G 是最大通道）",
        rv.every((x) => x.fill[1] === Math.max(...x.fill)), JSON.stringify(rv.map((x) => x.fill)));
      check("真帧：已投资的带徽章节点 (416,438) 被判为**不可点**（它就是老逻辑反复按的那类）",
        items.some((x) => x.cx === 416 && x.cy === 438 && x.vivid === false),
        JSON.stringify(items.filter((x) => x.cx === 416).map((x) => x.vivid)));
    }
    // 真帧上，chroma 判据与"画面里那块颜色"无关：把它当纯像素函数验一遍可复现性
    const again = items.map((t) => nodeFill(rimg, t, { vividMin: VMIN }).chroma);
    check("真帧：同一张图重复测量结果一致（可复现，不抖）",
      JSON.stringify(again) === JSON.stringify(items.map((t) => t.chroma)));
  } else console.log("  - 跳过真帧断言：fixtures/talents/panel-florr-2026-09-19.png 不在");

  // ⑧ 源码级断言：这些代码要真页面才跑得起来，离线只能钉结构
  const tsrc2 = readFileSync(new URL("./talents.mjs", import.meta.url), "utf8");
  check("节点候选按「未投资优先」排序（vivid 排前面）", /a\.vivid === b\.vivid \? 0 : a\.vivid \? -1 : 1/.test(tsrc2));
  check("日志里能看到「其中未投资 N 个」（否则分不清「树上没有」和「判据没抓到」）", /其中未投资 \$\{vividN\} 个/.test(tsrc2));
  check("模板里记着实测的 114 / 147 / 42 与阈值 80（教训别被删）",
    /114/.test(tsrc2) && /147/.test(tsrc2) && /42/.test(tsrc2) && /80/.test(tsrc2));

  // ---------------------------------------------------------------- 复读确认（防"反复升级取消"的放大器）
  // 为什么必须复读：点数读数会抖。同一轮实测 13 → 10 → 12 → **17**（比开局还高，物理上不可能），
  // 还有一次单按 0 → 15。一次误读被判成 revoked 后，旧代码会花最多 3 次长按去"装回"，
  // 日志里连着四条 `已撤回并装回（剩余 10 点）`—— 读数一模一样，说明**什么都没发生过**。
  // 新逻辑：判 revoked 之后**先复读确认**，复读 ≤ baseline 就当误读，不按键、不计数、跳过。
  const iMisread = tsrc2.indexOf("判为误读，不按键");
  const iRestore = tsrc2.indexOf('"长按撤销"');
  check("revoked 分支里先复读再动手", /if \(confirm == null \|\| confirm <= baseline\)/.test(tsrc2));
  check("复读判据是「≤ baseline 就当误读」（真撤销会稳定停在高位，误读会弹回原值）",
    /confirm == null \|\| confirm <= baseline/.test(tsrc2));
  check("误读要计数（out.misreads）而不是静默跳过", /out\.misreads \+= 1/.test(tsrc2));
  check("复读用的截图标记是 talent-verify（排障时能在 runs 里对上）", /"talent-verify"/.test(tsrc2));
  check("「判为误读 → continue」出现在「长按撤销」之前（顺序反了就等于照旧反复装回）",
    iMisread > 0 && iRestore > 0 && iMisread < iRestore, `误读@${iMisread} 装回@${iRestore}`);
  check("out 里初始化了 misreads / nodesVivid 两个字段", /misreads: 0/.test(tsrc2) && /nodesVivid: null/.test(tsrc2));
  check("误读次数会进 reason（一眼看出这轮拦了几次）", /拦下 \$\{out\.misreads\} 次点数误读/.test(tsrc2));
  // 那行"分配 +1"的假日志：它把"一按掉 3 点"掩盖成"掉 1 点"，是血压最高的一个误导。
  // ⚠️ 断言前必须先剔掉注释行 —— talents.mjs 的注释里**故意留了** `分配 +${1}` 这个反例
  // 来说明它错在哪，直接对整个文件做否定断言会被自己的注释绊倒（这里踩过一次）。
  const code = tsrc2.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
  check("分配日志打的是**真实差值**，不再是写死的 +1",
    /out\.log\.push\(`分配 \+\$\{pointsBefore - next\}/.test(code) && !/分配 \+\$\{1\}/.test(code));
}

// ---------------------------------------------------------------- 按压的"像素见证"
// 为什么光有「点数怎么变」不够（2026-09-19 实测，把这条钉死）：
// 把本轮 6 张真截图的「N 天赋点」框逐张裁出来核对 —— `10 / 11 / 17 / 13 / 15 / 15`。
// **数字清晰可读、模型也读对了**，是点数**真的在涨**：升级会发天赋点。所以
// 「点数变多 ⇒ 我刚撤销了天赋」这个推理从根上不成立，而旧逻辑全靠它。后果：
// 一轮 1000 秒里 7 次天赋事件，allocated 报 `20 / 15 / 17 / 18 / 2 / 20 / 20`，
// 可每一轮手里最多只有 13 个点 —— 物理上不可能；`revoked` 5~8 次，每次都去"装回"。
// 这就是玩家说的「总是在反复升级取消」。
//
// 新增的见证是**节点自己的填充色**（nodeFill）：未投资=鲜绿(chroma 高)，投资后=灰橄榄(chroma 低)，
// 按压会翻转它。这个信号不花 VLM 调用、与分辨率无关、也不会因为画面里的数字在跳而说谎。
console.log("\n== 按压的像素见证：节点自己变没变 ==");
{
  check("未投资 → 已投资 = 投进去了（invested）",
    pressOutcome({ vivid: true }, { vivid: false }) === "invested");
  check("已投资 → 未投资 = 撤销了（reverted，必须装回）",
    pressOutcome({ vivid: false }, { vivid: true }) === "reverted");
  check("仍是未投资 = 没生效（still-fresh）",
    pressOutcome({ vivid: true }, { vivid: true }) === "still-fresh");
  check("仍是已投资 = 没生效（still-invested）",
    pressOutcome({ vivid: false }, { vivid: false }) === "still-invested");
  check("说不准一律 null（缺 before / 缺 after / chroma 读不出来）",
    pressOutcome(null, { vivid: false }) === null
    && pressOutcome({ vivid: true }, null) === null
    && pressOutcome({ vivid: null }, { vivid: false }) === null
    && pressOutcome({ vivid: true }, { vivid: null }) === null);
  check("null 必须让调用方退回别的判据，而不是当成任何一种确定结论", pressOutcome(null, null) === null);

  // 真像素：造两张图 —— 同一格"按压前=鲜绿、按压后=灰橄榄"，走完整的 nodeFill → pressOutcome 链路
  const CELL = { cx: 100, cy: 100, r: 34 };
  const mk = (fill) => encodePng(200, 200, (x, y) =>
    ((x - CELL.cx) ** 2 + (y - CELL.cy) ** 2 <= CELL.r ** 2 ? fill : [216, 72, 72]));
  const node = { cx: CELL.cx, cy: CELL.cy, w: CELL.r * 2, h: CELL.r * 2 };
  const beforeImg = decodePng(mk([148, 234, 120]));   // 未投资：鲜绿
  const afterImg = decodePng(mk([150, 145, 108]));    // 按压后：已投资的橄榄色
  const b = nodeFill(beforeImg, node), a = nodeFill(afterImg, node);
  check("真像素链路：鲜绿 → 橄榄 判成 invested（即「这一下投进去了」）",
    pressOutcome(b, a) === "invested", `before=${JSON.stringify(b)} after=${JSON.stringify(a)}`);
  check("真像素链路：反过来判成 reverted（这一格被撤销了，要装回）",
    pressOutcome(nodeFill(afterImg, node), nodeFill(beforeImg, node)) === "reverted");
  check("真像素链路：同一张图上连量两次判成 still-*（不会自己变）",
    pressOutcome(b, nodeFill(beforeImg, node)) === "still-fresh");

  // 真帧上验一遍语义：同一张面板图前后对比 = "什么都没发生"
  const { readFileSync: rf, existsSync: ex } = await import("node:fs");
  const real2 = new URL("../fixtures/talents/panel-florr-2026-09-19.png", import.meta.url);
  if (ex(real2)) {
    const { findBlobs: fb, pickTiles: pt } = await import("../../ego-browser-core/scripts/pixels.mjs");
    const REG2 = JSON.parse(rf(new URL("../../ego-game-registry/games.json", import.meta.url), "utf8"));
    const T2 = REG2.games["florr.io"].talents, N2 = T2.node;
    const rimg2 = decodePng(rf(real2));
    const cells = pt(fb(rimg2, N2.color, N2.tol, N2.box, N2.minSize), { minW: N2.minW, maxW: N2.maxW, squareTol: 0.5 })
      .map((x) => ({ ...x, ...nodeFill(rimg2, x, { vividMin: T2.nodeVividMin }) }));
    const fresh = cells.filter((c) => c.vivid), used = cells.filter((c) => !c.vivid);
    check("真帧：未投资的格子 前后对比 = still-fresh（没动过就不该冒出变化）",
      fresh.length > 0 && fresh.every((c) => pressOutcome(c, nodeFill(rimg2, c, { vividMin: T2.nodeVividMin })) === "still-fresh"));
    check("真帧：已投资的格子 前后对比 = still-invested",
      used.length > 0 && used.every((c) => pressOutcome(c, nodeFill(rimg2, c, { vividMin: T2.nodeVividMin })) === "still-invested"));
    check("真帧：把已投资格的量值当成「按压后」喂进去，就能识破「其实投进去了」",
      fresh.length > 0 && used.length > 0 && pressOutcome(fresh[0], used[0]) === "invested");
  } else console.log("  - 跳过真帧语义断言：fixture 不在");

  // 源码级：这条见证必须真的**参与决策**，而且必须在"装回"之前、以 continue 收尾
  const src3 = rf(new URL("./talents.mjs", import.meta.url), "utf8");
  const iVeto = src3.indexOf("判为成功投资");
  const iRestore3 = src3.indexOf('"长按撤销"');
  check("revoked 分支里先看像素见证", /if \(pix === "invested"\)/.test(src3));
  check("像素见证为 invested 时**直接判成功、不做装回**（这是最省事也最安全的一步）",
    iVeto > 0 && iRestore3 > 0 && iVeto < iRestore3, `veto@${iVeto} restore@${iRestore3}`);
  check("像素见证为 reverted 时跳过 VLM 复读（像素比点数更硬，省一次调用）",
    /if \(pix === "reverted"\)/.test(src3) && /像素见证：该格已由已投资变回未投资/.test(src3));
  check("两条都不是时才走点数复读（旧判据仍然兜底）", /点数跳升未被复读确认/.test(src3));
  check("像素见证的次数要计数（out.pixVeto）并进 reason", /out\.pixVeto \+= 1/.test(src3) && /像素见证拦下 \$\{out\.pixVeto\} 次假撤销/.test(src3));
  check("out 里初始化了 pixVeto: 0", /pixVeto: 0/.test(src3));
  check("分辨率变了就放弃像素见证（坐标对不上时不许瞎猜）", /preW === img\.width/.test(src3));
  check("硬过滤：颜色判据里「已投资」和「量不出来」的节点都进不了候选",
    /n\.vivid !== false && n\.vivid !== null/.test(src3));
  check("按压前的最后一道闸：量出「已投资」就直接跳过、不按（按了只会撤销）",
    /填充色显示它\*\*已经投资过\*\*/.test(src3) && /按下去只会撤销`\);\s*continue;/.test(src3));
  check("模型判据的节点也会被现量一次（beforeFill 由坐标现算，不依赖连通块判据先认出来）",
    /const beforeFill = t\.vivid == null/.test(src3));
  check("跳过节点用 continue 而不是 break（一格搞不定不能把整轮天赋作废）",
    /按下去只会撤销`\);\s*continue;/.test(src3) && !/按下去只会撤销`\);\s*break;/.test(src3));
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
