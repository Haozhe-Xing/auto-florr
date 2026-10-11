// ego-ui-locate / test-targets.mjs —— 「元素词表 + 提示降级 + 动作封装」的回归测试。
//
// 这一层最容易出的错是**安全方向**的：找不到元素却还是点了一下。
// 所以这里专门钉住"找不到 → 一个鼠标动作都不发"这条性质，用假的 page/core 记录调用次数。
//
// 跑法：node test-targets.mjs   （纯 Node，不需要浏览器）

import {
  VOCAB, KINDS, hintOf, resolveTarget, describeTarget, makeContext, reportMiss, correctPoint, findOn, clickTarget, holdTarget,
} from "./targets.mjs";
import { cacheGet, normBox } from "./locate.mjs";

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}

// ---------------------------------------------------------------- 假注册表：florr.io 的真实形状
const florr = {
  menuStartAt: [0.5305, 0.511],
  deadRespawnAt: [0.493, 0.601],
  ui: { actionBar: { 背包: [0.0209, 0.7767], 天赋: [0.0215, 0.8658], 合成: [0.0223, 0.9501] } },
  talents: { openAt: [0.0215, 0.8658] },
  backpack: { openAt: [0.0209, 0.7767] },
  craft: { openAt: [0.0223, 0.9501] },
  loadout: { slots: 5, maxScan: 12 },
};

// ---------------------------------------------------------------- 造图
function makeImg(w, h, bg = [120, 120, 120]) {
  const data = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 3;
      const n = ((x * 7 + y * 13) % 5 - 2) * 6;
      data[o] = Math.max(0, Math.min(255, bg[0] + n));
      data[o + 1] = Math.max(0, Math.min(255, bg[1] + n));
      data[o + 2] = Math.max(0, Math.min(255, bg[2] + n));
    }
  }
  return { width: w, height: h, bpp: 3, colorType: 2, data };
}
function fillBox(img, box, rgb) {
  const [x0, y0, x1, y1] = normBox(box);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      if (x < 0 || y < 0 || x >= img.width || y >= img.height) continue;
      const o = (y * img.width + x) * 3;
      img.data[o] = rgb[0]; img.data[o + 1] = rgb[1]; img.data[o + 2] = rgb[2];
    }
  }
}

// ---------------------------------------------------------------- 1. 词表
console.log("[1] 元素词表");
check("词表覆盖 daemon/play 用到的所有元素",
  ["menuStart", "deadRespawn", "backpackButton", "talentButton", "craftButton", "closePanel", "talentNodes", "bagSlots", "loadoutSlots"]
    .every((k) => KINDS.includes(k)), JSON.stringify(KINDS));
check("每个词条都有一句中文描述（不是只写个 key 名）",
  KINDS.every((k) => String(VOCAB[k].ask || "").length >= 8));
check("容易点错的地方显式排除（复活 vs 关闭）", /不要点灰色/.test(VOCAB.deadRespawn.ask));
check("天赋按钮的措辞提到角标（角标=有未用点数，是最强特征）", /角标/.test(VOCAB.talentButton.ask));
check("区域类元素（面板/格子/节点）都标了 region",
  ["panel", "talentNodes", "bagSlots", "loadoutSlots"].every((k) => VOCAB[k].region === true));
check("天赋节点标了 variable（数量事先不知道）", VOCAB.talentNodes.variable === true);

// ---------------------------------------------------------------- 2. 坐标降级成提示
console.log("[2] 注册表坐标降级成提示");
check("背包按钮取到实测坐标当提示",
  JSON.stringify(hintOf(florr, "backpackButton")) === JSON.stringify([0.0209, 0.7767]));
check("开始按钮取到 def.menuStartAt", JSON.stringify(hintOf(florr, "menuStart")) === JSON.stringify([0.5305, 0.511]));
check("复活按钮取到 def.deadRespawnAt", JSON.stringify(hintOf(florr, "deadRespawn")) === JSON.stringify([0.493, 0.601]));
check("面板/格子类元素本来就没有单点提示（区域是模型给的）", hintOf(florr, "loadoutSlots") === null);

const t1 = resolveTarget(florr, "backpackButton", "florr.io");
check("resolveTarget 拼出完整 target", t1.ask && t1.hint && t1.expectSize > 0 && t1.kind === "backpackButton");
check("cacheKey 带游戏名（多游戏共用一个缓存文件也不会串）", t1.cacheKey === "florr.io.backpackButton");
check("描述文本能一眼看懂这次要找什么", /有注册表提示/.test(describeTarget(t1)), describeTarget(t1));

// **关键**：全新游戏（注册表里什么坐标都没有）也必须能用 —— 这就是"交给模型"的意义
const unknownGame = { url: "https://example.com" };
const t2 = resolveTarget(unknownGame, "backpackButton", "new.io");
check("没有量过坐标的新游戏：hint 为空但仍然可解析", t2.hint === null && !!t2.ask);
check("并且描述里如实说明'无提示'（排障时一眼看出走的是模型路径）", /无提示/.test(describeTarget(t2)));

// ⚠️ 回归：`extra.hint = null`（调用方"还没学到位置"时的空值）**不能**清掉注册表提示。
//    踩过：daemon 传了 { hint: null }，把实测坐标清掉，白白退到逐级二分 —— 一次 44 秒。
check("extra.hint=null 只当'没提供'，不清掉注册表提示",
  JSON.stringify(resolveTarget(florr, "menuStart", "florr.io", { hint: null }).hint)
    === JSON.stringify([0.5305, 0.511]),
  JSON.stringify(resolveTarget(florr, "menuStart", "florr.io", { hint: null }).hint));
check("extra.hint 给了数组就覆盖（LearnedAt 学到更准的位置时用得上）",
  JSON.stringify(resolveTarget(florr, "menuStart", "florr.io", { hint: [0.61, 0.62] }).hint)
    === JSON.stringify([0.61, 0.62]));

// 覆盖优先级：extra > games.json 的 uiTargets > 词表默认
const withOverride = { ...unknownGame, uiTargets: { backpackButton: { ask: "左上角那个小箱子图标", expectSize: 40 } } };
const t3 = resolveTarget(withOverride, "backpackButton", "x.io");
check("games.json 的 uiTargets 能覆盖措辞", t3.ask === "左上角那个小箱子图标");
check("uiTargets 能覆盖尺寸", t3.expectSize === 40);
const t4 = resolveTarget(withOverride, "backpackButton", "x.io", { ask: "临时改的", count: 3 });
check("extra 优先级最高（可以临时覆盖）", t4.ask === "临时改的");
check("uiTargets 也能写成一句话（字符串简写）",
  resolveTarget({ uiTargets: { craftButton: "那个锤子" } }, "craftButton", "y.io").ask === "那个锤子");

// ---------------------------------------------------------------- 3. 动作封装
console.log("[3] 动作封装");

// 假 page/core：只记录"有没有发鼠标动作"
const mkPage = () => {
  const log = [];
  return {
    log,
    mouse: {
      click: async (x, y, o) => { log.push(["click", x, y, o?.label]); },
      move: async (x, y) => { log.push(["move", x, y]); },
      down: async () => { log.push(["down"]); },
      up: async () => { log.push(["up"]); },
    },
    waitForTimeout: async () => {},
  };
};
const core = {
  clickAt: async (page, fx, fy, label) => { const p = [Math.round(1920 * fx), Math.round(1080 * fy)]; await page.mouse.click(p[0], p[1], { label }); return p; },
  holdAt: async (page, fx, fy, ms, label) => { const p = [Math.round(1920 * fx), Math.round(1080 * fy)]; await page.mouse.move(p[0], p[1], { label }); await page.mouse.down(); await page.mouse.up(); return p; },
};

const IMG = makeImg(400, 200);
fillBox(IMG, [170, 80, 230, 140], [40, 190, 70]);   // "背包按钮" 在 (200,110)

const okVlm = {
  call: async () => JSON.stringify({ found: true, box: [150, 60, 250, 160], see: "左下角有个方块图标" }),
  extractJson: (t) => t,
};
const ctx = { ...makeContext({ def: unknownGame, key: "new.io", vlm: okVlm, provider: { model: "x" } }), img: IMG, b64: "AAAA" };

const found = await findOn(null, core, ctx, "backpackButton");
check("findOn 无提示也能靠模型+像素找到", found.ok === true, JSON.stringify({ ok: found.ok, why: found.why }));
check("找到的位置就是真实元素（200,110）",
  found.ok && Math.abs(found.at[0] * 400 - 200) <= 4 && Math.abs(found.at[1] * 200 - 110) <= 4,
  JSON.stringify(found.at));
check("结果里带回 kind 和 target（便于日志/缓存核对）", found.kind === "backpackButton" && !!found.target);

const page = mkPage();
const clicked = await clickTarget(page, core, ctx, "backpackButton");
check("找到时真的点了一下", clicked.clicked === true && page.log.length >= 1, JSON.stringify(page.log));

// **安全性质**：找不到就必须一个鼠标动作都不发
const page2 = mkPage();
const blindVlm = { call: async () => '{"found":false}', extractJson: (t) => t };
const ctxBlind = { ...ctx, vlm: blindVlm, img: makeImg(200, 200) };
const clickedBlank = await clickTarget(page2, core, ctxBlind, "backpackButton");
check("找不到 → ok:false 且不点击（绝不'随便点一下'）",
  clickedBlank.ok === false && clickedBlank.clicked === false && page2.log.length === 0,
  JSON.stringify({ log: page2.log, why: clickedBlank.why }));
check("失败时 at 为 null（不给低精度坐标让人误用）", clickedBlank.at === null);

// ---------------------------------------------------------------- 4. 缓存记账
console.log("[4] 缓存记账（学错了要能自己忘掉）");
const ctxCache = { ...ctx, cache: makeContext({ def: unknownGame, key: "new.io" }).cache, cachePath: null };
const hit1 = await findOn(null, core, ctxCache, "backpackButton");
check("验过的位置写进缓存", hit1.ok && cacheGet(ctxCache.cache, "new.io.backpackButton") !== null);
const k = await reportMiss(ctxCache, "backpackButton");
check("reportMiss 按游戏+元素定位到同一条缓存", k === "new.io.backpackButton");
check("失败一次仍然保留（可能只是这一刻画面特殊）", cacheGet(ctxCache.cache, k) !== null);
await reportMiss(ctxCache, "backpackButton");
check("连续失败两次就丢掉（布局变了，重新学）", cacheGet(ctxCache.cache, k) === null);

// ---------------------------------------------------------------- 5. 零成本校正模型给的点
console.log("[5] 模型给的点：像素免费校正");
const cp = correctPoint(IMG, [(200 + 30) / 400, (110 - 22) / 200], { expectSize: 60 });
check("把模型偏掉的点拉回元素中心",
  cp.ok && Math.abs(cp.at[0] * 400 - 200) <= 4 && Math.abs(cp.at[1] * 200 - 110) <= 4,
  JSON.stringify({ at: cp.at, why: cp.why }));
const cpBad = correctPoint(makeImg(200, 200), [0.5, 0.5]);
check("校不动就原样保留（不判失败，因为本来就在用低精度坐标）", cpBad.ok === false && cpBad.at[0] === 0.5);

// ---------------------------------------------------------------- 6. 点到禁区 = 定位错了
// 真机事故（2026-09-18）：ui-cache.json 把 florr.io 的「天赋按钮」学成了「成就」奖杯
// （0.0455,0.038 == ui.topRow.成就）、把「关闭面板」学成了「商店」（0.1314,0.038）。
// 于是点开的是成就面板、关面板时被禁区拦下抛异常 → 每 30 秒失败一次，吃掉整轮 42% 的步数。
// 关键点：**缓存是自证的**（snapToElement 只验"那儿有没有元素"，不验"是不是对的元素"），
// 所以一条错缓存会一直被当成命中用下去（那条缓存 329 命中 / 0 未命中）。
// 修法：点到禁区 = 手里这个位置是错的 → 记 miss 让它自愈，且**不抛异常**打断调用方。
console.log("[6] 点到禁区（blocked）：记 miss 自愈，且不打断调用方");
{
  const blockedCore = {
    clickAt: async () => { const e = new Error("禁止点击（禁止点「topRow.商店」）：0.1314,0.038 —— 关闭天赋"); e.blocked = true; throw e; },
    holdAt: async () => { const e = new Error("禁止点击（禁止点「topRow.商店」）：0.1314,0.038 —— 长按节点"); e.blocked = true; throw e; },
  };
  const ctxB = { ...ctx, cache: makeContext({ def: unknownGame, key: "new.io" }).cache };
  await findOn(null, core, ctxB, "backpackButton");            // 先让它学到一条
  const ck = "new.io.backpackButton";
  check("先有一条缓存（复现「越学越错」的前提）", cacheGet(ctxB.cache, ck) !== null);

  const pageB = mkPage();
  let threw = null;
  let res = null;
  try { res = await clickTarget(pageB, blockedCore, ctxB, "backpackButton"); } catch (e) { threw = e; }
  check("点到禁区**不抛异常**（一处定位错误不该打挂整条业务流程）", threw === null, String(threw));
  check("返回 blocked:true 且 clicked:false（调用方按「没点到」处理）",
    res && res.blocked === true && res.clicked === false && /定位错误/.test(res.why || ""), JSON.stringify(res && res.why));
  check("一个鼠标动作都没发出去（禁区确实是硬边界）", pageB.log.length === 0, JSON.stringify(pageB.log));
  check("记了一次 miss，但一次还没丢（可能只是这一刻画面特殊）", cacheGet(ctxB.cache, ck) !== null);
  await clickTarget(pageB, blockedCore, ctxB, "backpackButton");
  check("连着两次点到禁区 → 那条错缓存被丢掉（**这就是自愈**）", cacheGet(ctxB.cache, ck) === null);

  // 不是 blocked 的错误（真异常）必须原样抛上去，别被这条兜底吞掉
  const boomCore = { clickAt: async () => { throw new Error("页面已关闭"); }, holdAt: async () => {} };
  let threw2 = null;
  try { await clickTarget(pageB, boomCore, ctxB, "backpackButton"); } catch (e) { threw2 = e; }
  check("非 blocked 的错误照旧抛（兜底只兜禁区，不吞真异常）",
    threw2 !== null && /页面已关闭/.test(String(threw2.message)), String(threw2));

  let threw3 = null;
  try { await holdTarget(pageB, blockedCore, ctxB, "backpackButton", 500); } catch (e) { threw3 = e; }
  check("长按（holdTarget）同样不抛、且记 miss", threw3 === null, String(threw3));
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
