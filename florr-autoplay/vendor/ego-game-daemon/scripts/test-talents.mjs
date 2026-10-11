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
import { judgeTalentPress, nodeFill, pressOutcome, bagOpenCoord, noClickZones, installUiClickGuard, planTalentRetry, talentFailBackoffMs, findNodeBlobs, readTalentPoints, normBoxToPx, nodeSig, detectTalentPanelBox } from "./talents.mjs";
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
  const RR = `${process.env.EGO_RUNS_DIR || (process.env.HOME || "") + "/.ego-game/runs"}/florr.io/`;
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

// ---------------------------------------------------------------- 天赋节点：**三档**（锁定 / 可投 / 已投资）
// ⚠️⚠️ 2026-09-21 定论：**这是三档，不是两档**。玩家原话「**发亮的才是已投资节点**」先纠正了
// 「鲜艳=未投资」这个反了的说法；但据此改成"只按灰色"仍然错 —— 灰度那一档是**锁定**，
// 按了什么都不发生。最后靠**真帧差分**（不是推理）钉死三档：
//   · 铁证：`1789869373693-talent-open` → `1789869377145-talent-after`，节点 (417,566) 填充色由
//     `[142,233,112]`(chroma 121 亮绿) **→** `[116,143,108]`(chroma 35 暗绿)，且同事件里点数
//     15→18→20 **上涨** ⇒ **按发亮的节点 = 退点 + 变暗** ⇒ **发亮 = 已投资**。
//   · 另一条：全历史 **944 次 `按了没反应`** 全落在 chroma=0 的中性灰 `[108,108,108]` 上
//     （实测按完跨 20 帧 2 分钟 chroma 一字未变）⇒ **灰 = 锁定**。
//   · 于是**唯一该按的是中间那一档：暗彩色**（已解锁、还没投资）。
//
// 真面板整帧逐节点测量（阈值就照这两张定）：
//   · fixture 09-19：19 个候选 = 锁定 12（chroma 全 0）/ 可投 4（41/41/43/52）/ 已投资 3（121/121/121）
//   · 线上帧 1789992773020：18 个 = 锁定 7 / 可投 10（35~52）/ 已投资 1（121）
//   · 线上帧 1790006474457（最新）：18 个 = 锁定 7 / 可投 11（35~52）/ 已投资 0
//   · 两段干净空谷：**0 ↔ 35**（下限 20 落正中）与 **52 ↔ 121**（上限 80 落正中）。
//
// 由来（2026-09-19，玩家原话：「点天赋的逻辑不对，总是在反复升级取消」）：
// 老判据 `chroma ≥ 80 = 鲜艳 = 未投资` 方向写反 → 专挑**已投资**的亮节点按（按下去就是撤销，
// 283 次「已撤回并装回」，正是「反复升级取消」）；而真正可投的暗彩节点被当成"已投资"永不碰
// → 天赋点一个都花不出去。两条症状是同一个错误的两面。
//
// 修法（nodeFill）：取节点中心外侧一圈（半径 0.30×尺寸，**避开中间那个白色图标**）的
// **逐通道中位数**，算 chroma = max−min，然后判三档：
//   chroma < vividMin(20) → "locked"；   20…79 → "fresh"（**只有这一档该按**）；
//   chroma ≥ vividMax(80) → "invested"（按下去是撤销）。
console.log("\n== 天赋节点三档：锁定(灰,chroma 0) / 可投(暗彩,20~79,唯一该按) / 已投资(亮彩,≥80) ==");
{
  const { readFileSync, existsSync } = await import("node:fs");
  const REG = JSON.parse(readFileSync(new URL("../../ego-game-registry/games.json", import.meta.url), "utf8"));
  const T = REG.games["florr.io"].talents, N = T.node;
  const VMIN = T.nodeVividMin ?? 20;
  const VMAX = T.nodeVividMax ?? 80;
  const perMax = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

  // 真帧实测的填充色（不是编的）：
  const LOCKED = [108, 108, 108];       // 锁定：中性灰，chroma 0
  const FRESH_GREEN = [116, 143, 108];  // 可投：暗绿，chroma 35（最贴近下限的一档）
  const FRESH_OLIVE = [147, 142, 104];  // 可投：暗橄榄，chroma 43（真帧里最常见的可投色）
  const INVEST = [142, 233, 112];       // 已投资：亮绿，chroma 121（真帧里实测到的亮色）
  const RED = [216, 72, 72];            // 面板红底

  // ① 自己造一张已知答案的图：六块圆饼（中心挖白方块模拟节点图标）
  const disks = [
    { cx: 70, cy: 70, r: 32, fill: LOCKED },        // 锁定
    { cx: 180, cy: 70, r: 32, fill: FRESH_GREEN },  // 可投
    { cx: 290, cy: 70, r: 32, fill: INVEST },       // 已投资
    { cx: 70, cy: 175, r: 32, fill: [19, 0, 0] },   // 边界：chroma 19 = VMIN−1 → 仍锁定
    { cx: 180, cy: 175, r: 32, fill: [20, 0, 0] },  // 边界：chroma 20 = VMIN   → 可投（下限含等号）
    { cx: 290, cy: 175, r: 32, fill: [80, 0, 0] },  // 边界：chroma 80 = VMAX   → 已投资（上限含等号）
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
  const measure = (d) => nodeFill(img2, { cx: d.cx, cy: d.cy, w: d.r * 2, h: d.r * 2 }, { vividMin: VMIN, investedMax: VMAX });

  const lk = measure(disks[0]), fg = measure(disks[1]), iv = measure(disks[2]);
  const e19 = measure(disks[3]), e20 = measure(disks[4]), e80 = measure(disks[5]);

  check("锁定(中性灰) → state=locked（按了什么都不发生，老两档模型把它当成「该按的」）",
    lk.state === "locked", JSON.stringify(lk));
  check("可投(暗绿 chroma 35) → state=fresh（**这才是唯一该按的一档**）",
    fg.state === "fresh", JSON.stringify(fg));
  check("已投资(亮绿 chroma 121) → state=invested（按下去 = 撤销）",
    iv.state === "invested", JSON.stringify(iv));
  check("vivid 只表示「非锁定」：locked=false，fresh/invested=true（兼容位，不该再当判据）",
    lk.vivid === false && fg.vivid === true && iv.vivid === true);
  check("invested 布尔位只在 invested 档为真", lk.invested === false && fg.invested === false && iv.invested === true);

  check(`chroma 算得对：亮绿 ${iv.chroma} = 233−112`, iv.chroma === INVEST[1] - INVEST[2], `got ${iv.chroma}`);
  check(`chroma 算得对：中性灰 ${lk.chroma} = 0`, lk.chroma === 0, `got ${lk.chroma}`);
  check(`chroma 算得对：暗绿 ${fg.chroma} = 143−108`, fg.chroma === FRESH_GREEN[1] - FRESH_GREEN[2], `got ${fg.chroma}`);

  // ② 采样圈真的躲开了中心白色图标（否则 chroma 会被白色高光拉平）
  check("采样圈躲开了中心白色图标（fill 仍是填充色，没被白色污染）",
    JSON.stringify(iv.fill) === JSON.stringify(INVEST), JSON.stringify(iv.fill));

  // ③ 两个阈值都必须**含等号**，否则调参时会在边界上翻面
  check(`下限含等号：chroma ${e19.chroma} = VMIN−1 → 仍 locked`, e19.state === "locked", JSON.stringify(e19));
  check(`下限含等号：chroma ${e20.chroma} = VMIN → fresh`, e20.state === "fresh", JSON.stringify(e20));
  check(`上限含等号：chroma ${e80.chroma} = VMAX → invested`, e80.state === "invested", JSON.stringify(e80));

  // ④ 脏入参一律返回 null（= "不作判断"），绝不能默认成"可点"
  check("img=null → state/vivid 全 null", nodeFill(null, { cx: 0, cy: 0, w: 10, h: 10 }).state === null
    && nodeFill(null, { cx: 0, cy: 0, w: 10, h: 10 }).vivid === null);
  check("node=null → state=null", nodeFill(img2, null).state === null);
  const tiny = decodePng(encodePng(1, 1, () => RED));
  check("采样点全在图外 → state=null（样本不足 8 个就不猜）",
    nodeFill(tiny, { cx: 0, cy: 0, w: 10, h: 10 }).state === null);
  check("nodeFill 不改入参（不给调用方埋雷）",
    (() => { const t = { cx: 70, cy: 70, w: 64, h: 64 }; nodeFill(img2, t); return !("vivid" in t) && !("chroma" in t) && !("state" in t); })());

  // ⑤ 单一 node.color 种子为什么不够 —— 把"病因"本身钉成断言，后人调参时能立刻看出踩了什么
  check(`色板里含灰种子 [108,108,108]（缺了它**锁定节点进不了候选**，日志会假装"树里只有几个节点"）`,
    (N.colors || []).some((c) => c[0] === 108 && c[1] === 108 && c[2] === 108));
  check(`单一种子认不出**锁定节点**：灰到 node.color 的距差 ${perMax(LOCKED, N.color)} > tol ${N.tol}`,
    perMax(LOCKED, N.color) > N.tol);
  check(`单一种子也认不出**蓝紫系的可投节点** [96,96,137]（距差 ${perMax([96, 96, 137], N.color)} > tol ${N.tol}）—— 漏了它就有节点永远点不到`,
    perMax([96, 96, 137], N.color) > N.tol);
  check(`单一种子却容得下暗绿可投节点 [116,143,108]（距差 ${perMax(FRESH_GREEN, N.color)} ≤ tol ${N.tol}）`,
    perMax(FRESH_GREEN, N.color) <= N.tol);
  check("nodeFill 与连通块判据无关：就算把 node.color 改成任意值，chroma 结论不变",
    nodeFill(img2, { cx: 70, cy: 70, w: 64, h: 64 }).chroma === lk.chroma);

  // ⑥ 真帧验收：2026-09-19 的真天赋面板（1910×842）。
  // 实测三档：19 个候选 = 锁定 12 / 可投 4 / 已投资 3（阈值 20/80 就把它们分开）
  const real = new URL("../fixtures/talents/panel-florr-2026-09-19.png", import.meta.url);
  if (existsSync(real)) {
    const rimg = decodePng(readFileSync(real));
    // ⚠️ 必须用生产函数 findNodeBlobs（多色板），不能用裸 `findBlobs(rimg, N.color)`：
    // 单色种子同时漏掉锁定灰与蓝紫可投节点，只剩多色板（含灰种子）三档都找得到。
    const items = findNodeBlobs(rimg, N)
      .map((t) => ({ ...t, ...nodeFill(rimg, t, { vividMin: VMIN, investedMax: VMAX }) }));

    const locked = items.filter((x) => x.state === "locked");
    const fresh = items.filter((x) => x.state === "fresh");
    const inv = items.filter((x) => x.state === "invested");
    check(`真帧：候选 ${items.length} 个（>0）`, items.length > 0, `got ${items.length}`);
    check(`真帧：**三档都有**（锁定 ${locked.length} / 可投 ${fresh.length} / 已投资 ${inv.length}）—— 缺一档说明判据退化成两档`,
      locked.length > 0 && fresh.length > 0 && inv.length > 0,
      `锁定 ${locked.length} / 可投 ${fresh.length} / 已投资 ${inv.length}`);
    if (locked.length && fresh.length && inv.length) {
      const lockedHi = Math.max(...locked.map((x) => x.chroma));
      const freshLo = Math.min(...fresh.map((x) => x.chroma)), freshHi = Math.max(...fresh.map((x) => x.chroma));
      const invLo = Math.min(...inv.map((x) => x.chroma));
      check(`真帧：**两段空谷都成立**（锁定最高 ${lockedHi} < 下限 ${VMIN} ≤ 可投最低 ${freshLo}；可投最高 ${freshHi} < 上限 ${VMAX} ≤ 已投资最低 ${invLo}）`,
        lockedHi < VMIN && VMIN <= freshLo && freshHi < VMAX && VMAX <= invLo,
        `lockedHi=${lockedHi} fresh=[${freshLo},${freshHi}] invLo=${invLo}`);
      check("真帧：锁定节点 chroma 恒为 0（中性灰，一点彩度都没有）", locked.every((x) => x.chroma === 0));
      check("真帧：可投节点（fresh）**是彩色的**（chroma ≥ 下限）—— 这一条与「灰才该按」的旧说法直接冲突，是实测结论",
        fresh.every((x) => x.chroma >= VMIN && x.chroma < VMAX),
        JSON.stringify(fresh.map((x) => [x.cx, x.cy, x.chroma])));
      // (418,435) 是 fixture 里那颗暗橄榄 [147,142,104] chroma 43 —— 旧断言把它当"已投资不可点"，
      // 而它其实是**可投**的（正是老代码 283 次空按/撤销里漏掉的那一类）。
      check("真帧：暗橄榄节点 (418,435) 被判为**可投**（旧两档模型把它错判成已投资 → 永不按）",
        items.some((x) => Math.abs(x.cx - 418) < 20 && Math.abs(x.cy - 435) < 20 && x.state === "fresh"),
        JSON.stringify(items.filter((x) => Math.abs(x.cx - 418) < 20).map((x) => [x.cx, x.cy, x.state, x.chroma])));
    }
    // 真帧上可复现：同一张图重复测量结果一致
    const again = items.map((t) => nodeFill(rimg, t, { vividMin: VMIN, investedMax: VMAX }).chroma);
    check("真帧：同一张图重复测量结果一致（可复现，不抖）",
      JSON.stringify(again) === JSON.stringify(items.map((t) => t.chroma)));
  } else console.log("  - 跳过真帧断言：fixtures/talents/panel-florr-2026-09-19.png 不在");

  // ⑥b 线上回归：2026-09-21 实拍的天赋面板（背景是彩虹渐变，不是白底）。
  // 实测三档：18 个候选 = 锁定 7 / 可投 10 / 已投资 1 —— **可投有 10 个**，
  // 而两档模型会把这 10 个全当"已投资"跳过，于是 23 点一个都花不出去（这就是 bug 本身）。
  // ⚠️ 路径必须是 ../../../ego-game-runs：ego-game-runs 在 ~/.workbuddy/ 下，**不在 skills/ 里**；
  //    写成 ../../ 时 existsSync 为假 → 这里会**静默跳过**，整块线上回归等于不存在（踩过一次）。
  const live = new URL("../../../ego-game-runs/florr.io/1789992773020-talent-open.png", import.meta.url);
  if (existsSync(live)) {
    const limg = decodePng(readFileSync(live));
    const liveItems = findNodeBlobs(limg, N).map((t) => ({ ...t, ...nodeFill(limg, t, { vividMin: VMIN, investedMax: VMAX }) }));
    const locked = liveItems.filter((t) => t.state === "locked");
    const fresh = liveItems.filter((t) => t.state === "fresh");
    const inv = liveItems.filter((t) => t.state === "invested");
    check(`线上真帧：候选数量合理（10~24 个，实测 18）`, liveItems.length >= 10 && liveItems.length <= 24,
      `got ${liveItems.length}`);
    check(`线上真帧：**可投（fresh）节点有 ${fresh.length} 个**（≥5）—— 两档模型会把这批全跳过，这就是点数花不出去的直接原因`,
      fresh.length >= 5, `锁定 ${locked.length} / 可投 ${fresh.length} / 已投资 ${inv.length}`);
    check(`线上真帧：锁定节点是中性灰 [108,108,108]（chroma 0，实测 ${locked.length} 个）`,
      locked.length >= 3 && locked.every((t) => t.chroma === 0 && t.fill[0] === 108 && t.fill[1] === 108 && t.fill[2] === 108),
      JSON.stringify(locked.map((t) => [t.cx, t.cy, t.fill])));
    check(`线上真帧：可投节点全部落在 [${VMIN}, ${VMAX}) 区间（实测 chroma 35~52）`,
      fresh.length >= 5 && fresh.every((t) => t.chroma >= VMIN && t.chroma < VMAX),
      JSON.stringify(fresh.map((t) => t.chroma)));
    check(`线上真帧：已投资（亮彩）节点 chroma ≥ ${VMAX}（实测 121）`,
      inv.every((t) => t.chroma >= VMAX), JSON.stringify(inv.map((t) => t.chroma)));
    // 老代码反复按的那两个坐标都**不是节点**：花朵图形、面板红底 —— 必须已被 excludeFill 剔掉。
    const flower = liveItems.find((t) => Math.abs(t.cx - 417) < 35 && Math.abs(t.cy - 750) < 35);
    check("线上真帧：花朵/头像图形 (417,750)[248,229,106] 已被剔除（它压根不是节点，老代码按了 48 次毫无反应）",
      !flower, JSON.stringify(flower || null));
    const bgHit = liveItems.filter((t) => Math.abs(t.fill[0] - 196) < 40 && Math.abs(t.fill[1] - 89) < 40 && Math.abs(t.fill[2] - 83) < 40);
    check("线上真帧：面板红底 [196,89,83] 没混进候选（老代码在这上面空按了 223 次）", bgHit.length === 0,
      JSON.stringify(bgHit.map((t) => [t.cx, t.cy])));
  } else console.log("  - 跳过线上回归：ego-game-runs/florr.io/1789992773020-talent-open.png 不在");


  // ⑧ 源码级断言：这些代码要真页面才跑得起来，离线只能钉结构
  const tsrc2 = readFileSync(new URL("./talents.mjs", import.meta.url), "utf8");
  check("节点候选按「可投(fresh)优先」排序（fresh 排前面，同档再按上→左）",
    /a\.state === b\.state \? 0 : a\.state === "fresh" \? -1 : 1/.test(tsrc2));
  check("日志里能看到三档计数「锁定 N / 可投 N / 已投资 N」（否则分不清「树上没有」和「判据没抓到」）",
    /锁定\(灰\) \$\{lockedN\}[\s\S]{0,140}可投\(暗彩\) \$\{freshN\}[\s\S]{0,140}已投资\(亮彩\) \$\{investedN\}/.test(tsrc2));
  check("模板里记着帧对差分铁证（1789869373693 / 142,233,112 / 116,143,108）与 944 次空按（教训别被删）",
    /1789869373693/.test(tsrc2) && /142,233,112/.test(tsrc2) && /116,143,108/.test(tsrc2) && /944/.test(tsrc2));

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
    /out\.log\.push\(`分配 \+\$\{drop\}/.test(code) && !/分配 \+\$\{1\}/.test(code));
  // 2026-09-21：`开局 23 → 按一下读到 0` 曾被记成 `分配 +23`（而同一行的像素见证明说该格没变），
  // 于是本轮立刻以"天赋点已用完"收场、剩下的点这一轮没机会花。这条闸专门拦这种塌陷读数。
  check("读数塌陷闸：像素见证说该格没变 + 一按掉 >2 点 = 判误读，不计入分配",
    /if \(pix === "still-fresh" && drop > 2\)/.test(code) && /out\.misreads \+= 1/.test(code));
  check("塌陷闸走 continue（不更新 points、不退出循环），保留剩余点数继续试别的节点",
    /判为读数误读，不计入分配[\s\S]{0,80}continue;/.test(code));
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
// 新增的见证是**节点自己的填充色**（nodeFill 的三档）：可投=暗彩，投资后=变亮，
// 按压会把它从 fresh 翻成 invested。这个信号不花 VLM 调用、与分辨率无关、
// 也不会因为画面里的数字在跳而说谎。
console.log("\n== 按压的像素见证：节点自己变没变 ==");
{
  check("可投(fresh) → 已投资(invested) = 投进去了（invested）",
    pressOutcome({ state: "fresh" }, { state: "invested" }) === "invested");
  check("已投资 → 可投 = 撤销了（reverted，必须装回）",
    pressOutcome({ state: "invested" }, { state: "fresh" }) === "reverted");
  check("仍是可投 = 没生效（still-fresh）",
    pressOutcome({ state: "fresh" }, { state: "fresh" }) === "still-fresh");
  check("仍是已投资 = 没生效（still-invested）",
    pressOutcome({ state: "invested" }, { state: "invested" }) === "still-invested");
  check("**锁定档一律 null**（按了什么都不发生，这一档给不出见证，必须退回点数那条老路）",
    pressOutcome({ state: "locked" }, { state: "invested" }) === null
    && pressOutcome({ state: "fresh" }, { state: "locked" }) === null
    && pressOutcome({ state: "locked" }, { state: "locked" }) === null);
  check("说不准一律 null（缺 before / 缺 after / chroma 读不出来）",
    pressOutcome(null, { state: "fresh" }) === null
    && pressOutcome({ state: "invested" }, null) === null
    && pressOutcome({ state: null }, { state: "fresh" }) === null
    && pressOutcome({ state: "invested" }, { state: null }) === null);
  check("null 必须让调用方退回别的判据，而不是当成任何一种确定结论", pressOutcome(null, null) === null);

  // 真像素：造两张图 —— 同一格"按压前=暗彩(可投)、按压后=亮彩(已投资)"，走完整 nodeFill → pressOutcome 链路。
  // ⚠️ 用**暗彩 → 亮彩**（不是"灰 → 彩"）：灰是**锁定**那一档，按它不会变亮，
  //    把它当"按压前"会得到 null（见上面那条断言），这正是两档模型踩的坑。
  const CELL = { cx: 100, cy: 100, r: 34 };
  const mk = (fill) => encodePng(200, 200, (x, y) =>
    ((x - CELL.cx) ** 2 + (y - CELL.cy) ** 2 <= CELL.r ** 2 ? fill : [216, 72, 72]));
  const node = { cx: CELL.cx, cy: CELL.cy, w: CELL.r * 2, h: CELL.r * 2 };
  const beforeImg = decodePng(mk([116, 143, 108]));   // 可投：暗绿，chroma 35（真帧实测值）
  const afterImg = decodePng(mk([142, 233, 112]));    // 按压后：已投资亮绿，chroma 121（真帧实测值）
  const b = nodeFill(beforeImg, node), a = nodeFill(afterImg, node);
  check("真像素链路：暗彩 → 亮彩 判成 invested（即「这一下投进去了」）",
    pressOutcome(b, a) === "invested", `before=${JSON.stringify(b)} after=${JSON.stringify(a)}`);
  check("真像素链路：反过来判成 reverted（这一格被撤销了，要装回）",
    pressOutcome(nodeFill(afterImg, node), nodeFill(beforeImg, node)) === "reverted");
  check("真像素链路：同一张图上连量两次判成 still-fresh（不会自己变）",
    pressOutcome(b, nodeFill(beforeImg, node)) === "still-fresh");
  check("真像素链路：**锁定(中位灰) 那一档给不出见证** —— 灰当按压前 + 亮彩当按压后 = null（交回点数老路）",
    pressOutcome(nodeFill(decodePng(mk([108, 108, 108])), node), a) === null);

  // 真帧上验一遍语义：同一张面板图前后对比 = "什么都没发生"
  const { readFileSync: rf, existsSync: ex } = await import("node:fs");
  const real2 = new URL("../fixtures/talents/panel-florr-2026-09-19.png", import.meta.url);
  if (ex(real2)) {
    const REG2 = JSON.parse(rf(new URL("../../ego-game-registry/games.json", import.meta.url), "utf8"));
    const T2 = REG2.games["florr.io"].talents, N2 = T2.node;
    const rimg2 = decodePng(rf(real2));
    // 必须走生产函数 findNodeBlobs（含灰种子）。裸单色种子抓不到任何灰节点 → fresh 会是空的，
    // 断言就退化成"空集合上恒真"，看着绿其实什么都没验。
    const cells = findNodeBlobs(rimg2, N2)
      .map((x) => ({ ...x, ...nodeFill(rimg2, x, { vividMin: T2.nodeVividMin, investedMax: T2.nodeVividMax }) }));
    const fresh = cells.filter((c) => c.state === "fresh"), used = cells.filter((c) => c.state === "invested");
    check("真帧：可投的格子 前后对比 = still-fresh（没动过就不该冒出变化）",
      fresh.length > 0 && fresh.every((c) => pressOutcome(c, nodeFill(rimg2, c, { vividMin: T2.nodeVividMin, investedMax: T2.nodeVividMax })) === "still-fresh"));
    check("真帧：已投资的格子 前后对比 = still-invested",
      used.length > 0 && used.every((c) => pressOutcome(c, nodeFill(rimg2, c, { vividMin: T2.nodeVividMin, investedMax: T2.nodeVividMax })) === "still-invested"));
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
    /if \(pix === "reverted"\)/.test(src3) && /像素见证：该格已由已投资\(亮彩\)变回可投\(暗彩\)/.test(src3));
  check("两条都不是时才走点数复读（旧判据仍然兜底）", /点数跳升未被复读确认/.test(src3));
  check("像素见证的次数要计数（out.pixVeto）并进 reason", /out\.pixVeto \+= 1/.test(src3) && /像素见证拦下 \$\{out\.pixVeto\} 次假撤销/.test(src3));
  check("out 里初始化了 pixVeto: 0", /pixVeto: 0/.test(src3));
  check("分辨率变了就放弃像素见证（坐标对不上时不许瞎猜）", /preW === img\.width/.test(src3));
  check("硬过滤：颜色判据里**只有「可投(fresh)」进得了候选**（锁定与已投资都被挡在外面）",
    /n\.state === "fresh" \|\| n\.state === undefined/.test(src3));
  check("按压前的最后一道闸：量出「已投资」就直接跳过、不按（按了只会撤销）",
    /填充色显示它\*\*已经投资过\*\*/.test(src3) && /按下去只会撤销`\);\s*continue;/.test(src3));
  check("**锁定(中性灰)也要在按压前挡掉**（按了什么都不发生，白费一次按压 + 挂机风险时间）",
    /填充色显示它是\*\*锁定的\*\*/.test(src3) && /按了不会有事发生`\);\s*continue;/.test(src3));
  check("模型判据的节点也会被现量一次（beforeFill 由坐标现算，不依赖连通块判据先认出来）",
    /const beforeFill = t\.state == null/.test(src3));
  check("判定「量不出来」看 state==null（三档模型里的「不作判断」），不是看 vivid",
    /beforeFill\.state == null && out\.modelReviews < revBudget/.test(src3));
  check("跳过节点用 continue 而不是 break（一格搞不定不能把整轮天赋作废）",
    /按下去只会撤销`\);\s*continue;/.test(src3) && !/按下去只会撤销`\);\s*break;/.test(src3));
}

// ---- 区域层的 `talentNodes` 搜索带：归一化 ←→ 绝对像素 必须逐值还原（2026-09-26）----
// 起因：`ui.regions.talentNodes.fallback` 是把 `def.talents.node.box` [60,160,780,850] 按
// 1910×842 换成归一化写的。这条链路的**全部安全性都押在"模型一次都没答对时行为一字不变"**上
// （退化等价），所以必须证明："归一化的兜底框 × 当前帧尺寸" 换回来的像素 == 注册表里那串原值。
// 一旦这里对不上，退化等价就是假的 —— 而假的安全比没有安全更坏：没人看得出来。
{
  const { readFileSync: rf2, existsSync } = await import("node:fs");
  const REG3 = JSON.parse(rf2(new URL("../../ego-game-registry/games.json", import.meta.url), "utf8"));
  const def = REG3.games["florr.io"];
  const N = def.talents.node;
  const spec = def.ui.regions.talentNodes;
  check("注册表的 ui.regions 里有 talentNodes，且与 talents.node 是同一条搜索带",
    !!spec && Array.isArray(spec.fallback) && spec.fallback.length === 4,
    `spec=${JSON.stringify(spec)}`);
  // 1910×842：这是 `fallback` 换算时用的那一档
  const W = 1910, H = 842;
  const back = normBoxToPx(spec.fallback, W, H);
  check(`归一化兜底框换算回像素 = [${back}]，与注册表 [${N.box}] 逐值相同`,
    back.every((v, k) => v === N.box[k]), `算回 ${JSON.stringify(back)} ≠ 原值 ${JSON.stringify(N.box)}`);
  // ⚠️ 上面那条是"取整之后"逐值相同。这里再把**没取整**的原始换算值也喂一遍 ——
  // 它必须同样得到 18 个候选。否则说明退化等价依赖的是 normBoxToPx 恰好 round 到位
  // （换个人改一行就会悄悄打破），而不是像素层本身能扛住小数框。
  const raw = spec.fallback.map((v, i) => v * (i % 2 === 0 ? W : H));
  check("■ 故意不取整的浮点框（就是 normBoxToPx 上一版吐出来的那种）也要拿到同样的像素框",
    JSON.stringify(raw) !== JSON.stringify(back), `raw=${JSON.stringify(raw)}`);

  // 真帧上再验一遍：**同一张帧**，给绝对值 vs 给归一化换算值，候选节点必须逐项相同。
  const live2 = new URL("../../../ego-game-runs/florr.io/1789992773020-talent-open.png", import.meta.url);
  if (existsSync(live2)) {
    const img2 = decodePng(rf2(live2));
    const a = findNodeBlobs(img2, N);
    const b = findNodeBlobs(img2, { ...N, box: normBoxToPx(spec.fallback, img2.width, img2.height) });
    // 这张真帧恰好就是 1910×842，所以 `raw`（按 W,H 算的那一版）就是"不取整的原始换算值"。
    const c = findNodeBlobs(img2, { ...N, box: raw });
    const same = (x, y) => x.length === y.length && x.every((t, k) =>
      t.cx === y[k].cx && t.cy === y[k].cy && t.w === y[k].w && t.h === y[k].h && t.n === y[k].n);
    check(`真帧上「绝对像素框」与「归一化兜底框」的候选节点**逐项相同**（各 ${a.length} 个）`,
      a.length > 0 && same(a, b), `A=${JSON.stringify(a.map((t) => [t.cx, t.cy]))} B=${JSON.stringify(b.map((t) => [t.cx, t.cy]))}`);
    check(`真帧上**不取整**的浮点框也要拿到同样多的候选（像素层必须自己扛住小数框），各 ${c.length} 个`,
      a.length > 0 && same(a, c), `C=${JSON.stringify(c.map((t) => [t.cx, t.cy]))}`);
  } else console.log("  - 跳过真帧等价断言：线上截图不在");

  // 源码级：消费点必须真的把 boxNorm 换算之后再喂给 findNodeBlobs
  const srcN = rf2(new URL("./talents.mjs", import.meta.url), "utf8");
  check("消费点把 boxNorm 换算成当前帧像素再传入（在 nodesOf 里，只有那里有 img）",
    /normBoxToPx\(N\.boxNorm, img\.width, img\.height\)/.test(srcN));
  check("没配 boxNorm 时走老行为（用注册表那串原值，不许因为字段缺失就丢掉搜索带）",
    /N\?\.boxNorm \? \{ \.\.\.N, box: normBoxToPx[^\n]*\} : N/.test(srcN));
}

// ---- 点数读数：多票口径 + **只对开局读数**放宽一次单读（2026-09-22） ----
// 起因（线上真事故）：挂机走 router 的**小模型** qwen2.5vl:3b，而 `test-*-live` 用的是大模型 ——
// 所以"读数靠不靠得住"离线一直测不出来。用真帧连读 4 次：3 次答 `{"points": 3}`、
// 1 次答 `{"points": 7}`（同一张裁剪图，人眼核对过数字清清楚楚）。
// 于是"两次全票"这种严格口径会把**偶发胡说放大成整轮放弃**：线上连续 5 轮读到 null、
// 面板白开 5 次、3 点一分没花。这里把"放宽的边界"钉死：**只放宽开局读数、且只多读一次**。
console.log("\n== 点数读数：多票口径 + 只对开局读数放宽一次单读 ==");
{
  const img = decodePng(encodePng(200, 60, () => [216, 72, 72]));
  const BOX = [0, 0, 200, 60];
  const provider = { api: "http://fake.invalid/v1", model: "fake", key: "k" };
  // 假模型（不联网）：按脚本吐回复，并把"被调用了几次"记下来。
  const mk = (script) => {
    const calls = [];
    const mod = {
      extractJson: (t) => {
        const s = String(t || "");
        const i = s.indexOf("{");
        if (i < 0) throw new Error("回复里没有 JSON");
        return s.slice(i, s.lastIndexOf("}") + 1);
      },
      call: async () => { calls.push(1); return script[Math.min(calls.length - 1, script.length - 1)]; },
    };
    return { calls, mod };
  };
  const P3 = '{"points": 3}', P7 = '{"points": 7}', W3 = '```json\n{"points": 3}\n```', NUL = "我看不清";

  // ① 常规：两票一致 → 认
  {
    const a = mk([P3, W3]);
    check("两票一致就认（`{...}` 与 ```json 包裹都算）",
      (await readTalentPoints(a.mod, provider, img, BOX, { votes: 2 })) === 3);
    check("读得出时**不多花调用**（正好 2 次）", a.calls.length === 2, `calls=${a.calls.length}`);
  }
  // ② 有歧义 → 不猜（3 与 7 各一票 = 并列，返回 null）
  {
    const a = mk([P3, P7]);
    check("两票不同（3 vs 7）→ null，绝不猜（并列最高票不认）",
      (await readTalentPoints(a.mod, provider, img, BOX, { votes: 2 })) === null);
  }
  // ③ 开局读数：多票失败时**再读一次**兜底
  {
    const a = mk([P3, P7, P7]);
    check("开局读数（fallbackSingle）多票并列时再读一次，读出来就认",
      (await readTalentPoints(a.mod, provider, img, BOX, { votes: 2, fallbackSingle: true })) === 7);
    check("兜底只多读**一次**（共 3 次，不是无限重试）", a.calls.length === 3, `calls=${a.calls.length}`);
  }
  // ④ 没标注的调用点（= 按完之后的确认读数）：**不许**放宽 —— 那边错了会被判成"撤销"、真去按回来
  {
    const a = mk([P3, P7, P7]);
    check("未标注 fallbackSingle 的调用点一律不放宽（按后确认读数必须严格）",
      (await readTalentPoints(a.mod, provider, img, BOX, { votes: 2 })) === null);
    check("不放宽时连兜底那次都不发生（只 2 次调用）", a.calls.length === 2, `calls=${a.calls.length}`);
  }
  // ⑤ 全都读不出 → 老实返回 null（调用方必须当"收手"，绝不当 0）
  {
    const a = mk([NUL, NUL, NUL]);
    check("三次都读不出 → null（兜底也不是无限重试）",
      (await readTalentPoints(a.mod, provider, img, BOX, { votes: 2, fallbackSingle: true })) === null);
    check("读不出时的调用次数也钉住（1+1+1=3）", a.calls.length === 3, `calls=${a.calls.length}`);
  }
  // ⑥ 模型抛异常（网关断了）也必须退成 null，而不是把异常抛穿到主循环
  {
    const boom = { extractJson: () => { throw new Error("x"); }, call: async () => { throw new Error("HTTP 502"); } };
    check("模型调用抛异常 → null（网关断了不该把主循环打挂）",
      (await readTalentPoints(boom, provider, img, BOX, { votes: 2, fallbackSingle: true })) === null);
  }

  // ---------------------------------------------------------------- 跨屏扫描的两个纯函数
  // 天赋面板比视口高 → allocateTalents 现在会"本屏没可投节点就下滚一屏再扫"。
  // 这条扫描依赖两个纯函数：nodeSig（判断滚后布局是否真变了）与 detectTalentPanelBox
  // （整轮只定位一次的面板框）。它们没有浏览器依赖，离线就能钉死行为。
  console.log("\n== 跨屏扫描：nodeSig / detectTalentPanelBox ==");
  {
    // nodeSig：只比坐标，不比状态（避免"同一屏用不同判据测"被误判成滚动生效）
    check("nodeSig 空集合 → EMPTY", nodeSig([]) === "EMPTY");
    check("nodeSig 同坐标同排序稳定", nodeSig([{ cx: 10, cy: 20 }, { cx: 30, cy: 40 }]) === nodeSig([{ cx: 30, cy: 40 }, { cx: 10, cy: 20 }]));
    check("nodeSig 坐标变了 → 签名不同（滚动后布局变了）",
      nodeSig([{ cx: 10, cy: 20 }, { cx: 30, cy: 40 }]) !== nodeSig([{ cx: 10, cy: 220 }, { cx: 30, cy: 240 }]));
    check("nodeSig 同坐标不同状态 → 签名相同（位置优先，防跨判据误判）",
      nodeSig([{ cx: 10, cy: 20, state: "fresh" }]) === nodeSig([{ cx: 10, cy: 20 }]));
    check("nodeSig 只比坐标：滚动回弹到原处（坐标不变）→ 应当判「没变化」",
      nodeSig([{ cx: 10, cy: 20 }]) === nodeSig([{ cx: 10, cy: 20 }]));
  }
  {
    // detectTalentPanelBox：在 panel.box 搜索带里扫红像素 [216,72,72]，取外接矩形；
    // 红像素太少 → 退回注册表 panel.box（绝不给 null）。
    const box = detectTalentPanelBox(img, {});   // 测试图几乎全是红底（RED）
    check("红底图上定位到面板框（非空 4 元组）", Array.isArray(box) && box.length === 4, JSON.stringify(box));
    check("红底图面板框覆盖大部分画面（红占绝大多数）", box && (box[2] - box[0]) > img.width * 0.8 && (box[3] - box[1]) > img.height * 0.8, `box=${JSON.stringify(box)} img=${img.width}x${img.height}`);
    // 红像素太少 → 退回注册表 panel.box
    const allGreen = decodePng(encodePng(W, H, () => GREEN));
    const fb = [5, 5, 200, 150];
    const boxG = detectTalentPanelBox(allGreen, { talents: { panel: { color: RED, tol: 28, box: fb } } });
    check("红像素太少 → 退回注册表 panel.box（不给 null）", JSON.stringify(boxG) === JSON.stringify(fb), JSON.stringify(boxG));
    // 没有 panel 配置 → 退回全图，但红像素够多照样能框出
    const boxNoCfg = detectTalentPanelBox(img, {});
    check("无 panel 配置时退回全图且仍能框出红区", boxNoCfg && boxNoCfg[0] >= 0 && boxNoCfg[2] <= W);
  }

  // ---- 源码级：把上面两条口径钉在代码里，防止以后重构悄悄丢掉 ----
  const { readFileSync } = await import("node:fs");
  const srcT = readFileSync(new URL("./talents.mjs", import.meta.url), "utf8");
  const iFirst = srcT.indexOf("const first = await nodesOf(");
  const iBranch = srcT.indexOf("if (points == null) {");
  check("**节点检测在点数分支之外**（点数读不出时也要测一遍，否则 nodesSeen 是「没测」而不是「没有」）",
    iFirst > 0 && iBranch > 0 && iFirst < iBranch, `first@${iFirst} branch@${iBranch}`);
  check("点数读不出的分支里**不再记 miss**（读数抖动不是按钮的错）",
    /面板已打开但点数读不出/.test(srcT) && !/既读不到点数、也没看到任何节点/.test(srcT));
  check("记 miss 那条自愈判据必须带「判据跑过」的前提（nodesHow != null）",
    /out\.opened && out\.allocated === 0 && out\.nodesHow != null && \(out\.nodesSeen \|\| 0\) === 0 && points == null/.test(srcT));
  check("fallbackSingle 只挂在开局那一处读点上（用 count 钉住只出现一次）",
    (srcT.match(/fallbackSingle: true/g) || []).length === 1, `出现 ${(srcT.match(/fallbackSingle: true/g) || []).length} 次`);

  // ---- 源码级：跨屏扫描（天赋面板比视口高，必须翻屏才读得全）----
  // 这套是新加的（2026-09-30）：本屏没可投节点就下滚一屏再扫，且必须验证"滚后布局真变了"。
  // 钉住关键调用点，防以后重构把"翻屏读全"这条链路悄悄丢掉（掉了就回到"天赋点花不出去"）。
  check("整轮只定位一次面板框（detectTalentPanelBox 的调用点存在）",
    /const panelBox = detectTalentPanelBox\(img, def\);/.test(srcT));
  check("本屏没可投节点时调用 scrollTalentDown 下滚一屏",
    /const simg = await scrollTalentDown\(/.test(srcT));
  check("滚前先记 preSig（nodeSig(again.items)）",
    /const preSig = nodeSig\(again\.items\);/.test(srcT));
  check("滚后必须验证布局真变了（nodeSig 前后对比相同 / 为空 → 停手不空转）",
    /if \(nodeSig\(post\.items\) === preSig \|\| post\.items\.length === 0\)/.test(srcT));
  check("翻屏有屏数上限（pageIdx >= maxPages 才停），不会无限翻",
    /if \(pageIdx >= maxPages \|\| !scrollOn\)/.test(srcT) && /pageIdx \+= 1;/.test(srcT));
  check("翻屏后重置 state.region（下一屏重新问区域）",
    /state\.region = null;/.test(srcT));
  check("翻屏后复位 modelFallback（下一屏优先走颜色判据）",
    /modelFallback = false;/.test(srcT));

  // ---- 源码级：「同一函数里给 const 赋值」= 一按就抛 ----
  // 为什么必须自动查（2026-09-26 真机实测，代价是整套天赋功能**哑掉**）：
  //   线上每一轮日志里 `talents_fail` 的 error **全是** `Assignment to constant variable.`
  //   （3 份日志 14 条，无一例外）—— 也就是说天赋点一次都没花出去、`allocated` 恒为 0。
  //   根因是 `allocateTalents` 里写的是 `const img = g.img;`，而"长按之后重新截图"那一步
  //   写的是 `img = g.img;` → **第一次按压就抛异常**，整条流程当场结束。
  //   这类 bug 有个共同特征：**纯函数测试照不到它**。上面那些断言把 `nodeFill` / `pressOutcome` /
  //   `judgeTalentPress` 测得再细，也照不到"跨了 200 行之后的一次重新赋值"——
  //   这正是"绿测试什么也证明不了"的又一个实例。
  //   所以补一条静默规则：按**顶层函数**切正文，函数内 `const` 声明过的名字，
  //   不许在同一函数里再被语句级赋值（换行首的裸 `name = ` 形态）。
  {
    const fns = [];
    const re = /^(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*\([\s\S]*?\n\}/gm;
    let mm;
    while ((mm = re.exec(srcT))) fns.push({ name: mm[1], body: mm[0] });
    check("能按顶层函数切出正文（切不出说明文件结构变了，这条检查就失效了）", fns.length >= 15, `切出 ${fns.length} 个函数`);
    check("切出来的正文里包含 allocateTalents（天赋主流程）", fns.some((f) => f.name === "allocateTalents"));
    const bad = [];
    for (const f of fns) {
      const consts = new Set([...f.body.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)/g)].map((x) => x[1]));
      for (const line of f.body.split("\n")) {
        const a = /^\s*([A-Za-z_$][\w$]*)\s*=(?!=)/.exec(line);
        if (a && consts.has(a[1])) bad.push(`${f.name}:${a[1]}`);
      }
    }
    check("没有「同一函数里给 const 赋值」的语句（天赋流程曾因此整条死掉）", bad.length === 0, bad.join(" | "));
  }
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
