// ego-ui-locate / test-locate.mjs —— 定位层的回归测试。
//
// 为什么这么测：这一层的"正确答案"是**已知的**（人工实测的坐标就是 ground truth），
// 所以可以做成客观题：**故意把坐标抖 ±40px 再喂进去，看能不能校正回真实位置**。
// 这比"跑一遍看着像是对了"强得多 —— 抖动幅度就代表模型的实际误差（实测 30~60px）。
//
// 跑法：node test-locate.mjs

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  colorDist, normBox, expandBox, modalColor, estimateBackground, foregroundMask, blobsIn, splitWideBlob,
  pickBySize, snapToElement, gridFromRegion, buildAsk, loadCache, recordHit, recordMiss,
  invalidate, cacheGet, detectItems, locate, locateGrid, locateItems, snapPoint, writeCache,
  refineByZoom, withCross, boxW, boxH, persist, shiftBoxInside,
} from "./locate.mjs";
import { decodePng } from "../../ego-browser-core/scripts/pixels.mjs";

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}

// ---------------------------------------------------------------- 造图工具

/** 造一张 RGB 图，底色是带噪点的灰，可在任意位置画实心方块。 */
function makeImg(w, h, bg = [120, 120, 120], noise = 12) {
  const data = Buffer.alloc(w * h * 3);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 3;
      const n = ((x * 7 + y * 13) % 5 - 2) * noise / 2;   // 确定性伪噪声，别用随机（测试要可复现）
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

/** 把种子框按固定模式抖动（可复现），模拟模型"差几十像素"的估计。 */
function jitter(box, dx, dy) {
  return [box[0] + dx, box[1] + dy, box[2] + dx, box[3] + dy];
}
const dist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);

// ---------------------------------------------------------------- 1. 像素原语
console.log("[1] 像素原语");

const im = makeImg(300, 200);
fillBox(im, [100, 60, 160, 120], [40, 190, 70]);
check("众数颜色 = 背景灰", colorDist(modalColor(im, [0, 0, 300, 200]).rgb, [120, 120, 120]) < 12,
  JSON.stringify(modalColor(im, [0, 0, 300, 200])));
check("背景占比够高", modalColor(im, [0, 0, 300, 200]).share > 0.5);

let fm = foregroundMask(im, [0, 0, 300, 200], { tol: 45 });
let bl = blobsIn(fm.mask, fm.W, fm.H, fm.x0, fm.y0, 50);
check("连通块只找到那一个方块", bl.length === 1, JSON.stringify(bl.map((b) => b.n)));
check("块的质心正确", dist([bl[0].cx, bl[0].cy], [130, 90]) <= 2, JSON.stringify([bl[0].cx, bl[0].cy]));
check("块的包围盒正确", bl[0].x0 === 100 && bl[0].y0 === 60 && bl[0].x1 === 159 && bl[0].y1 === 119,
  JSON.stringify(bl[0]));

check("normBox 会摆正顺序", JSON.stringify(normBox([10, 20, 5, 8])) === "[5,8,10,20]");
check("expandBox 会被图边界夹住", JSON.stringify(expandBox([0, 0, 10, 10], 50, im)) === "[0,0,60,60]");

// 背景估计：噪点背景 + 纯色方块。取"全窗口众数"会选出方块本身（这是踩过的坑），
// 必须能从四角判断出背景。
const noisy = makeImg(300, 200, [120, 120, 120], 20);
fillBox(noisy, [100, 60, 160, 120], [40, 190, 70]);
const bgEst = estimateBackground(noisy, [0, 0, 300, 200]);
check("噪点背景下估出的是背景不是方块", colorDist(bgEst.rgb, [120, 120, 120]) < 20, JSON.stringify(bgEst));
check("并说明用了四角判据", bgEst.how === "四角补丁", bgEst.how);

// 干净间隔：直接就是 5 个连通块
const rowImg = makeImg(400, 120);
for (let i = 0; i < 5; i++) fillBox(rowImg, [20 + i * 70, 30, 20 + i * 70 + 61, 91], [40, 190, 70]);
const rowMask = foregroundMask(rowImg, [0, 0, 400, 120], { tol: 45 });
const rowBlobs = blobsIn(rowMask.mask, rowMask.W, rowMask.H, rowMask.x0, rowMask.y0, 50);
check("间距干净时直接就是 5 块", rowBlobs.length === 5, JSON.stringify(rowBlobs.map((b) => b.cx)));

// 间隔被抗锯齿"糊住"：间隙只有中间一小段填上了颜色 → 5 格连成 1 块，必须按列投影切开。
// 这是真实情况：canvas 上相邻的格子经常只差 1~2 像素，抗锯齿会把它们连起来。
const aaImg = makeImg(400, 120);
for (let i = 0; i < 5; i++) fillBox(aaImg, [20 + i * 62, 30, 20 + i * 62 + 60, 91], [40, 190, 70]);
for (let i = 0; i < 4; i++) fillBox(aaImg, [80 + i * 62, 52, 82 + i * 62, 70], [72, 162, 90]);  // 糊住的间隙（抗锯齿混合色）
const aaMask = foregroundMask(aaImg, [0, 0, 400, 120], { tol: 45 });
const aaBlobs = blobsIn(aaMask.mask, aaMask.W, aaMask.H, aaMask.x0, aaMask.y0, 50);
check("糊住的并排格会连成 1 块（这正是要切分的原因）", aaBlobs.length === 1, JSON.stringify(aaBlobs.map((b) => b.w)));
const parts = splitWideBlob(aaImg, aaBlobs[0], { bg: aaMask.bg, tol: 45 });
check("按列投影切成 5 格", parts.length === 5, JSON.stringify(parts.map((p) => p.cx)));
check("切开后中心点对得上",
  parts.every((p, i) => Math.abs(p.cx - (50 + i * 62)) <= 4), JSON.stringify(parts.map((p) => p.cx)));

// 尺寸众数筛选
check("pickBySize 只留下像同类的那几块",
  pickBySize([{ n: 100, w: 60, h: 60 }, { n: 100, w: 62, h: 58 }, { n: 900, w: 300, h: 200 }]).length === 2);

// ---------------------------------------------------------------- 2. 抖动校正（合成图）
console.log("[2] 抖动校正：故意差几十像素，看能不能找回来");
const gt = [130, 90];                       // 方块真实中心
const seedBox = [100, 60, 160, 120];
for (const [dx, dy] of [[0, 0], [30, 20], [-35, 25], [40, -30], [-40, -40]]) {
  const s = snapToElement(im, jitter(seedBox, dx, dy), { expectSize: 60 });
  check(`抖动 (${dx},${dy}) 后校正回真位置`, s.ok && dist([s.cx, s.cy], gt) <= 3,
    JSON.stringify({ ok: s.ok, at: [s.cx, s.cy], why: s.why }));
}

// 邻居干扰：目标旁边还有个更大的块，不应该被带跑
const twin = makeImg(400, 200);
fillBox(twin, [60, 80, 120, 140], [40, 190, 70]);     // 目标（60x60）
fillBox(twin, [150, 70, 230, 150], [200, 60, 60]);    // 邻居（80x80，更大）
const sTwin = snapToElement(twin, jitter([60, 80, 120, 140], 25, 15), { expectSize: 60 });
check("旁边有更大的块时不会被带跑", sTwin.ok && dist([sTwin.cx, sTwin.cy], [90, 110]) <= 6,
  JSON.stringify({ at: [sTwin.cx, sTwin.cy], cand: sTwin.candidates }));

// 空窗口：什么都没有 → 必须 ok:false，不能瞎给坐标
check("窗口里没东西 → ok:false（不猜）", snapToElement(makeImg(200, 200), [50, 50, 110, 110]).ok === false);

// 区域网格
const g = gridFromRegion(rowImg, [0, 0, 400, 120], 5);
check("gridFromRegion 出 5 个", g.ok && g.items.length === 5, JSON.stringify({ ok: g.ok, n: g.items?.length }));
check("网格中心点正确", g.items.length === 5 && g.items.every((it, i) => Math.abs(it.cx - (50 + i * 70)) <= 3),
  JSON.stringify(g.items.map((i) => i.cx)));
check("按阅读顺序排（第一行左起）", g.items.length === 5 && g.items[0].cx < g.items[4].cx);

// 两行的情况：先上后下、行内先左后右
const two = makeImg(400, 300);
for (let i = 0; i < 3; i++) fillBox(two, [30 + i * 70, 40, 30 + i * 70 + 60, 100], [40, 190, 70]);
for (let i = 0; i < 2; i++) fillBox(two, [80 + i * 70, 160, 80 + i * 70 + 60, 220], [40, 190, 70]);
const g2 = gridFromRegion(two, [0, 0, 400, 300], 5);
check("两行共 5 个", g2.items.length === 5, JSON.stringify(g2.items.map((i) => [i.cx, i.cy])));
if (g2.items.length < 5) { console.log("    （继续跑会因为拿不到第 4 个而中断）"); }
check("第 4 个落在第二行第一个",
  g2.items.length === 5 && Math.abs(g2.items[3].cx - 110) <= 4 && Math.abs(g2.items[3].cy - 190) <= 4,
  JSON.stringify(g2.items[3] ? [g2.items[3].cx, g2.items[3].cy] : null));

// ---------------------------------------------------------------- 2b. 模型给区域 → 像素找元素
console.log("[2b] 模型只给一个大概区域，像素负责精确；数量不定也能用");

// 假 VLM：只回一个"大概区域"，故意给得很松（比真实元素外扩一大圈）。
// 这一步是整个设计的分工 —— 模型不必准，只要"指对地方"。
const fakeVlm = (region) => ({
  call: async () => JSON.stringify({ found: true, region, see: "找到一排方块" }),
  extractJson: (t) => t,
});

const rr = await locateGrid(fakeVlm([0, 0, 400, 120]), { model: "x" }, rowImg, { ask: "一排格子", count: 5, cacheKey: "t.grid" });
check("locateGrid 拿到 5 个", rr.ok && rr.items.length === 5, JSON.stringify({ ok: rr.ok, n: rr.items?.length, why: rr.why }));
check("区域松一点也不影响精度（像素说了算）",
  rr.items?.length === 5 && rr.items.every((it, i) => Math.abs(it.at[0] * 400 - (50 + i * 70)) <= 4),
  JSON.stringify(rr.items?.map((i) => Math.round(i.at[0] * 400))));
check("at 是相对坐标（0..1），供 clickAt 直接用", rr.items[0].at[0] > 0 && rr.items[0].at[0] < 1 && rr.items[0].box[2] > rr.items[0].box[0]);

// 模型看不见 / 说不清 → 必须 ok:false，不能瞎给
const blindVlm = { call: async () => '{"found":false}', extractJson: (t) => t };
const rBlind = await locateGrid(blindVlm, {}, rowImg, { ask: "一排格子", count: 5 });
check("模型说找不到 → ok:false（不编坐标）", rBlind.ok === false && rBlind.at === null, JSON.stringify(rBlind.why));

// 数量不定：天赋节点这类，事先不知道有几个
const nodesImg = makeImg(400, 160);
for (let i = 0; i < 6; i++) fillBox(nodesImg, [30 + i * 60, 50, 30 + i * 60 + 42, 92], [40, 190, 70]);
const rNodes = await locateItems(fakeVlm([0, 0, 400, 160]), {}, nodesImg, { ask: "可点的节点", cacheKey: "t.nodes" });
check("locateItems：数量不定也能全找出来（6 个）", rNodes.ok && rNodes.items.length === 6,
  JSON.stringify({ ok: rNodes.ok, n: rNodes.items?.length }));
check("locateItems 不因为'数量不匹配'而失败（去掉数量先验是对的）", rNodes.ok === true);

// detectItems 是纯函数：直接调也行
const di = detectItems(nodesImg, [0, 0, 400, 160]);
check("detectItems 纯函数可用", di.ok && di.items.length === 6, JSON.stringify(di.items?.length));

// ---------------------------------------------------------------- 2c. 模型给的点 → 零成本校正
console.log("[2c] 模型给一个点，像素免费校正（不花模型调用）");

const sp = snapPoint(im, [(130 + 28) / 300, (90 - 24) / 200], { expectSize: 60 });
check("snapPoint 把偏移的点拉回元素中心",
  sp.ok && Math.abs(sp.at[0] * 300 - 130) <= 3 && Math.abs(sp.at[1] * 200 - 90) <= 3,
  JSON.stringify({ at: sp.at, why: sp.why }));
check("snapPoint 汇报挪了多少像素（用来判断是不是模型偏了）", Number.isFinite(sp.moved) && sp.moved > 20, `moved=${sp.moved}`);
check("source 标成 pixel（调用方知道这是高精度）", sp.source === "pixel");

const spEmpty = snapPoint(makeImg(200, 200), [0.5, 0.5]);
check("没有元素可校正时保留原坐标（不判失败）",
  spEmpty.ok === false && spEmpty.at[0] === 0.5 && spEmpty.source === "model", JSON.stringify(spEmpty));

// locate() 走完整三步：模型兜底时 source 必须是 model（调用方要知道精度低）
const fallbackVlm = {
  call: async () => JSON.stringify({ found: true, box: [50, 50, 110, 110], see: "大概是这里" }),
  extractJson: (t) => t,
};
const rFallback = await locate(fallbackVlm, {}, makeImg(200, 200), { ask: "一个按钮" }, { b64: "x" });
check("像素校不动时退回模型坐标，并如实标注 source=model",
  rFallback.ok === true && rFallback.source === "model", JSON.stringify({ src: rFallback.source, why: rFallback.why }));

// 没有 b64 时不该崩，也不该瞎编：直接跳过"模型给框"，如实失败（或走二分）
const rNoB64 = await locate({ call: async () => { throw new Error("不该被调用"); }, extractJson: (t) => t },
  {}, makeImg(200, 200), { ask: "一个按钮" });
check("没有 b64 时不调模型给框，也不崩（如实失败）",
  rNoB64.ok === false && /b64/.test(rNoB64.why), JSON.stringify({ ok: rNoB64.ok, why: rNoB64.why }));

// ---------------------------------------------------------------- 2d. 逐级二分（模型不擅长绝对坐标）
console.log("[2d] 模型报绝对坐标会偏很远 → 改成「目标在中线哪一侧」这种二值相对判断");

// 实测教训：florr.io 主菜单的「开始」按钮，模型嘴上说得对（"正中央绿色按钮，在『游客』右边"），
// 给的框却偏了 494px。而"在四格里的第几个"这种编号问法也连错 3 次（右半说成左半）。
// 唯一稳的是二值比较：问"在中线的左边还是右边"，再问"上边还是下边"。
const zoomImg = makeImg(800, 400);
const TARGET_AT = [610, 300];                      // 目标真实位置（右下象限）
fillBox(zoomImg, [560, 270, 660, 330], [230, 60, 60]);

/** 模拟"回答相对位置很准"的模型：自己维护当前区域，按目标真值回答左右/上下。 */
function zoomStub(truth, marginFrac = 0.12) {
  let region = null, roundStart = null, calls = 0;
  return {
    calls: () => calls,
    get region() { return region; },
    call: async (_p, _b64, prompt) => {
      const t = String(prompt);
      if (!/洋红色/.test(t)) { return JSON.stringify({ found: true, box: [10, 10, 60, 60], see: "大概在这边" }); }
      if (!region) region = [0, 0, 800, 400];
      const isX = /竖线/.test(t);
      if (isX || !roundStart) roundStart = region;       // 一轮从"问左右"开始
      const R = roundStart;
      const w = R[2] - R[0], h = R[3] - R[1];
      const mx = R[0] + w / 2, my = R[1] + h / 2;
      const gx = w * marginFrac, gy = h * marginFrac;
      calls++;
      if (isX) {
        const side = truth[0] < mx ? "left" : "right";
        // 与 refineByZoom 保持一致：两个轴都按"本轮起点"算，且留中线余量
        region = [side === "left" ? R[0] : mx - gx, R[1], side === "left" ? mx + gx : R[2], R[3]];
        return JSON.stringify({ side });
      }
      const side = truth[1] < my ? "top" : "bottom";
      region = [region[0], side === "top" ? R[1] : my - gy, region[2], side === "top" ? my + gy : R[3]];
      roundStart = null;                                  // 本轮结束
      return JSON.stringify({ side });
    },
    extractJson: (t) => t,
  };
}

// 实机教训：目标压在中线附近时（florr.io「开始」按钮在 0.53/0.51），不画参考线模型会把
// "右半"说成"左半"，第一轮就选错、后面全错。所以提问前要在裁剪图上画线。
const crossSrc = makeImg(200, 100, [120, 120, 120], 0);
const marked = withCross(crossSrc, [0, 0, 200, 100]);
check("withCross 尺寸与原区域一致", marked.width === 200 && marked.height === 100);
const px = (im, x, y) => [im.data[(y * im.width + x) * 3], im.data[((y * im.width + x) * 3) + 1], im.data[((y * im.width + x) * 3) + 2]];
check("中间出现了洋红色十字线（竖线）", colorDist(px(marked, 100, 10), [255, 0, 255]) < 8, JSON.stringify(px(marked, 100, 10)));
check("中间出现了洋红色十字线（横线）", colorDist(px(marked, 10, 50), [255, 0, 255]) < 8, JSON.stringify(px(marked, 10, 50)));
check("不是整张图都被涂满（只画线）", colorDist(px(marked, 10, 10), [120, 120, 120]) < 12, JSON.stringify(px(marked, 10, 10)));
// 问左右时只画竖线、问上下时只画横线 —— 一次只让模型比一个方向，判得才准
const onlyX = withCross(crossSrc, [0, 0, 200, 100], { axis: "x" });
check("axis=x 只画竖线（横的位置是干净的）", colorDist(px(onlyX, 10, 50), [120, 120, 120]) < 12, JSON.stringify(px(onlyX, 10, 50)));
check("axis=x 竖线还在", colorDist(px(onlyX, 100, 10), [255, 0, 255]) < 8);
const onlyY = withCross(crossSrc, [0, 0, 200, 100], { axis: "y" });
check("axis=y 只画横线（竖的位置是干净的）", colorDist(px(onlyY, 100, 10), [120, 120, 120]) < 12, JSON.stringify(px(onlyY, 100, 10)));

const zv = zoomStub(TARGET_AT);
const zr = await refineByZoom(zv, { model: "x" }, zoomImg, "那个红色方块", { rounds: 3 });
check("三分轮之后拿到一个小区域", zr.ok && zr.rounds === 3, JSON.stringify({ ok: zr.ok, rounds: zr.rounds, why: zr.why }));
check("区域明显缩小（宽 ≤ 全图 1/4）",
  zr.ok && boxW(zr.box) <= 800 / 4, JSON.stringify(zr.box.map(Math.round)));
check("目标确实落在剩下的区域里",
  zr.ok && TARGET_AT[0] >= zr.box[0] && TARGET_AT[0] <= zr.box[2] && TARGET_AT[1] >= zr.box[1] && TARGET_AT[1] <= zr.box[3],
  JSON.stringify({ box: zr.box, truth: TARGET_AT }));
check("返回了走过的区域链（供像素逐级复核）",
  zr.ok && Array.isArray(zr.chain) && zr.chain.length === zr.rounds + 1 && zr.chain[0][0] === 0 && zr.chain[0][2] === 800,
  JSON.stringify(zr.chain));

// 关键回归：目标贴着中线时模型会判错 —— 但"留中线余量"必须让目标仍在区域内
// （实测 florr.io「开始」按钮 x=0.53，模型在贴近中线的小窗口里把"左"说成"右"）
{
  const nearLine = [403, 200];              // 只比中线(400)右 3px
  const img2 = makeImg(800, 400);
  fillBox(img2, [380, 180, 430, 220], [230, 60, 60]);
  const stub = zoomStub(nearLine);
  const rr = await refineByZoom(stub, { model: "x" }, img2, "贴着中线的方块", { maxRounds: 2 });
  check("贴线目标：判错也不丢（余量保住它）",
    rr.ok && nearLine[0] >= rr.box[0] && nearLine[0] <= rr.box[2] && nearLine[1] >= rr.box[1] && nearLine[1] <= rr.box[3],
    JSON.stringify({ box: rr.box.map(Math.round), truth: nearLine }));
}

// 看不到目标 → 第一轮就说看不到 = 整屏都没有，立刻收手
const blindZoom = { call: async () => '{"side":null}', extractJson: (t) => t };
const zrBlind = await refineByZoom(blindZoom, { model: "x" }, zoomImg, "不存在的东西", { rounds: 3 });
check("第一轮就说看不到 → ok:false（不瞎缩）", zrBlind.ok === false && /看不到/.test(zrBlind.why), JSON.stringify(zrBlind));

// 中途才说看不到 = 上一轮判错了 → 退回上一层，而不是把整件事判失败
function flakyStub(truth, failAtRound) {
  let region = null, k = 0;
  const apply = (side) => {
    const w = region[2] - region[0], h = region[3] - region[1];
    const mx = region[0] + w / 2, my = region[1] + h / 2;
    const gx = w * 0.12, gy = h * 0.12;          // 与 refineByZoom 同步：留中线余量
    if (side === "left") region = [region[0], region[1], mx + gx, region[3]];
    else if (side === "right") region = [mx - gx, region[1], region[2], region[3]];
    else if (side === "top") region = [region[0], region[1], region[2], my + gy];
    else if (side === "bottom") region = [region[0], my - gy, region[2], region[3]];
  };
  return {
    call: async (_p, _b64, prompt) => {
      const t = String(prompt);
      if (!/洋红色/.test(t)) return JSON.stringify({ found: true, box: [10, 10, 60, 60] });
      if (!region) region = [0, 0, 800, 400];
      const round = Math.floor(k / 2);            // 每轮问两次（先左右、再上下）
      if (round >= failAtRound) { k++; return JSON.stringify({ side: null }); }
      const mx = region[0] + (region[2] - region[0]) / 2;
      const my = region[1] + (region[3] - region[1]) / 2;
      let side;
      if (/竖线/.test(t)) side = truth[0] < mx ? "left" : "right";
      else side = truth[1] < my ? "top" : "bottom";
      // 第 0 轮故意答反（模拟"把右半说成左半"），之后按真值答
      if (round === 0) side = { left: "right", right: "left", top: "bottom", bottom: "top" }[side];
      apply(side); k++;
      return JSON.stringify({ side });
    },
    extractJson: (t) => t,
  };
}
const zrFlaky = await refineByZoom(flakyStub(TARGET_AT, 1), { model: "x" }, zoomImg, "那个红色方块", { rounds: 3 });
check("中途说看不到 → 回退到「最后被确认包含目标的区域」（不判失败）",
  zrFlaky.ok && /回退/.test(zrFlaky.note || ""), JSON.stringify({ ok: zrFlaky.ok, note: zrFlaky.note, box: zrFlaky.box }));
check("回退后的区域仍然包着目标（宁可范围大，也不能指到错的地方）",
  zrFlaky.ok && TARGET_AT[0] >= zrFlaky.box[0] && TARGET_AT[0] <= zrFlaky.box[2]
    && TARGET_AT[1] >= zrFlaky.box[1] && TARGET_AT[1] <= zrFlaky.box[3],
  JSON.stringify({ box: zrFlaky.box, truth: TARGET_AT }));

// 整条链路：模型绝对坐标错得离谱时，source 应该标成 zoom
const zw = zoomStub(TARGET_AT);
const rr2 = await locate(zw, { model: "x" }, zoomImg, { ask: "那个红色方块", expectSize: 100 });
check("模型绝对坐标不可信时改走二分，source=zoom", rr2.ok && rr2.source === "zoom",
  JSON.stringify({ src: rr2.source, at: rr2.at, why: rr2.why }));
check("二分最后落点贴近目标（不再偏几百像素）",
  rr2.ok && Math.abs(rr2.at[0] * 800 - TARGET_AT[0]) <= 60 && Math.abs(rr2.at[1] * 400 - TARGET_AT[1]) <= 40,
  JSON.stringify(rr2.at));

// 实机最坑的一幕：模型框偏了 530px（落在空草地），像素在那个**错误位置**也能"找到"别的东西
// 而报成功 —— 于是整条链路直接采信、点空，连二分的门都没进。所以二分的优先级必须高于模型框。
{
  const decoyImg = makeImg(800, 400);
  fillBox(decoyImg, [560, 270, 660, 330], [230, 60, 60]);   // 真目标：右下
  fillBox(decoyImg, [30, 350, 90, 395], [230, 60, 60]);     // 干扰物：左下（正好在模型那个错框附近）
  const zs = zoomStub(TARGET_AT);
  const decoyVlm = {
    call: async (p, b, prompt) => (/洋红色/.test(String(prompt))
      ? zs.call(p, b, prompt)
      : JSON.stringify({ found: true, box: [20, 340, 120, 400], see: "我猜在左下角" })),
    extractJson: (t) => t,
  };
  const rrDecoy = await locate(decoyVlm, { model: "x" }, decoyImg,
    { ask: "那个红色方块", expectSize: 100 }, { b64: "x" });
  check("模型框指到干扰物时，以二分结果为准（不点错东西）",
    rrDecoy.ok && rrDecoy.source === "zoom"
    && Math.abs(rrDecoy.at[0] * 800 - TARGET_AT[0]) <= 60 && Math.abs(rrDecoy.at[1] * 400 - TARGET_AT[1]) <= 40,
    JSON.stringify({ src: rrDecoy.source, at: rrDecoy.at }));
}

// 关掉二分（zoom:false）时行为退回"用模型坐标"，source=model
const rr3 = await locate(zw, { model: "x" }, zoomImg, { ask: "那个红色方块" }, { zoom: false, b64: "x" });
check("可以显式关掉二分（zoom:false）", rr3.ok && rr3.source === "model", JSON.stringify({ src: rr3.source }));

// ---------------------------------------------------------------- 3. 提示词
console.log("[3] 提示词");
const ask = buildAsk("左下角的背包按钮", { width: 1910, height: 842 });
check("提示词里写了图尺寸（模型要靠它换算坐标）", ask.includes("1910") && ask.includes("842"));
check("提示词要求只输出 JSON", ask.includes("只输出 JSON"));
check("提示词允许 found:false（不许编）", ask.includes('"found": false'));
check("提示词说明不必非常精确（因为我们会校正）", ask.includes("不必非常精确"));

// ---------------------------------------------------------------- 4. 学习缓存
console.log("[4] 学习缓存");
let cache = loadCache(null);
check("空缓存不炸", cacheGet(cache, "x") === null);
recordHit(cache, "backpack.open", { ok: true, at: [0.0209, 0.7767], box: [20, 635, 60, 675], source: "pixel" });
check("记一次命中", cacheGet(cache, "backpack.open").hits === 1);
check("缓存存的是相对坐标（换分辨率不失效）", cacheGet(cache, "backpack.open").fx === 0.0209);
recordHit(cache, "backpack.open", { ok: true, at: [0.0209, 0.7767], box: [20, 635, 60, 675], source: "cache" });
check("再命中会累加", cacheGet(cache, "backpack.open").hits === 2);
recordMiss(cache, "backpack.open");
check("失败一次还留着（可能只是这一刻画面特殊）", cacheGet(cache, "backpack.open") !== null);
recordMiss(cache, "backpack.open");
check("连续失败两次就丢掉（布局可能变了）", cacheGet(cache, "backpack.open") === null);
recordHit(cache, "a.b", { ok: true, at: [0.1, 0.2], box: [1, 2, 3, 4], source: "pixel" });
invalidate(cache, "a.b");
check("invalidate 能手动清掉", cacheGet(cache, "a.b") === null);
check("ok:false 不会被写进缓存", (() => {
  const c = loadCache(null);
  recordHit(c, "k", { ok: false, at: [0.5, 0.5] });
  return cacheGet(c, "k") === null;
})());

// 落盘必须**和磁盘上已有的内容合并**：缓存文件是全局共享的，而调用方可能是
// 一个临时新建的空 context（比如一次性 CLI）。直接覆盖会把上一轮学到的位置全冲掉 ——
// 表现成"每次都要重新找一遍，学了跟没学一样"。
{
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "uicache-"));
  const file = path.join(dir, "ui-cache.json");
  await fs.promises.writeFile(file, JSON.stringify({
    version: 1,
    items: {
      "g.a": { fx: 0.1, fy: 0.1, hits: 3, at: "2026-01-01T00:00:00.000Z" },
      "g.b": { fx: 0.2, fy: 0.2, hits: 1, at: "2026-01-01T00:00:00.000Z" },
    },
  }));
  // 一个"空 context"只学到了 g.c，落盘时不能把 g.a / g.b 冲掉
  const fresh = loadCache(null);
  recordHit(fresh, "g.c", { ok: true, at: [0.3, 0.3], box: [1, 2, 3, 4], source: "pixel" });
  await writeCache(fresh, file);
  const onDisk = JSON.parse(await fs.promises.readFile(file, "utf8"));
  check("落盘会与磁盘合并（不冲掉别人学到的）",
    ["g.a", "g.b", "g.c"].every((k) => onDisk.items[k]), JSON.stringify(Object.keys(onDisk.items)));

  // 同一个键：内存里更新 → 内存赢
  const newer = loadCache(JSON.parse(JSON.stringify(onDisk)));
  recordHit(newer, "g.a", { ok: true, at: [0.9, 0.9], box: [9, 9, 19, 19], source: "pixel" });
  await writeCache(newer, file);
  const onDisk2 = JSON.parse(await fs.promises.readFile(file, "utf8"));
  check("同一个键以更新的那份为准", onDisk2.items["g.a"].fx === 0.9, JSON.stringify(onDisk2.items["g.a"]));

  // 墓碑：连续失败被删掉的键，合并时不许"复活"
  const doomed = loadCache(JSON.parse(JSON.stringify(onDisk2)));
  recordMiss(doomed, "g.b");
  recordMiss(doomed, "g.b");
  check("连续失败两次从内存里删掉", cacheGet(doomed, "g.b") === null);
  await writeCache(doomed, file);
  const onDisk3 = JSON.parse(await fs.promises.readFile(file, "utf8"));
  check("删掉的键不会在合并时复活", !onDisk3.items["g.b"], JSON.stringify(Object.keys(onDisk3.items)));

  // 又找回来了 → 墓碑要撤掉，否则下次合并又把它删了（"刚学会又忘了"）
  const revived = loadCache(JSON.parse(JSON.stringify(onDisk3)));
  recordHit(revived, "g.b", { ok: true, at: [0.25, 0.25], box: [1, 1, 9, 9], source: "pixel" });
  await writeCache(revived, file);
  const onDisk4 = JSON.parse(await fs.promises.readFile(file, "utf8"));
  check("重新找到的键能正常落盘", onDisk4.items["g.b"]?.fx === 0.25, JSON.stringify(onDisk4.items["g.b"]));

  await fs.promises.rm(dir, { recursive: true, force: true });
}

// ⚠️ 回归：`cachePath` 放在 opts 里（findOn / locate 的用法）也必须真的落盘 ——
//    只认 target.cachePath 的话，学习**跨进程就白学了**（daemon 里踩过：ui-cache.json 一直没生成）。
{
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ui-cache-opt-"));
  const file = path.join(dir, "ui-cache.json");
  const im = makeImg(300, 200);
  fillBox(im, [120, 80, 180, 140], [230, 60, 60]);
  const v = { call: async () => JSON.stringify({ found: true, box: [80, 40, 220, 180] }), extractJson: (t) => t };
  const r = await locate(v, {}, im, { ask: "红块", expectSize: 60, cacheKey: "t.red" },
    { b64: "x", cachePath: file });
  const exists = fs.existsSync(file);
  check("成功定位会落盘（cachePath 走 opts 也算）", r.ok && exists,
    JSON.stringify({ ok: r.ok, exists }));
  if (exists) {
    const saved = JSON.parse(await fs.promises.readFile(file, "utf8"));
    check("落盘内容里确实有刚学到的那一条", !!saved.items?.["t.red"],
      JSON.stringify(Object.keys(saved.items || {})));
  }
  await fs.promises.rm(dir, { recursive: true, force: true });
}

// 未验证的猜测（source=model）不该进缓存 —— 否则脏位置会被当成"学到的"
{
  const cache = loadCache(null);
  await persist(cache, { cacheKey: "g.guess" }, { ok: true, at: [0.5, 0.5], source: "model" });
  check("source=model 的结果不写进缓存（那是没验证过的猜测）", cacheGet(cache, "g.guess") === null);
  await persist(cache, { cacheKey: "g.good" }, { ok: true, at: [0.4, 0.6], source: "pixel" });
  check("验证过的结果照常写进缓存", !!cacheGet(cache, "g.good"));
}

// ---------------------------------------------------------------- 5. 实机截图（有标准答案）
console.log("[5] 实机截图：拿真实坐标当标准答案");
// 实机截图目录跟着运行目录走：EGO_RUNS_DIR 指哪就读哪（没给 → dsh 自留地）。
const RUNS = path.join(
  process.env.EGO_RUNS_DIR || path.join(process.env.HOME || "", ".dsh", "florr-runs"),
  "florr.io");
const pick = (kw) => {
  try {
    const f = fs.readdirSync(RUNS).filter((n) => n.includes(kw) && n.endsWith(".png"))
      .map((n) => ({ n, t: fs.statSync(path.join(RUNS, n)).mtimeMs }))
      .sort((a, b) => b.t - a.t)[0];
    return f ? path.join(RUNS, f.n) : null;
  } catch { return null; }
};
// ⚠️ 必须用**钉死的基准图**，不能"取最新一张截图"：
//    对局里装备的花瓣不同，卡组横条能连出的块就是 3 / 4 / 5 个（实测三种都出现过），
//    而下面的 SLOTS / BAG 是人工针对**某一张**图量的 ground truth。
//    拿会变的截图去套固定答案 = 对局状态一变就误报 —— autopilot 连跑之后必现。
const FIXTURE = new URL("../assets/fixture-backpack.png", import.meta.url);
const hasFixture = fs.existsSync(FIXTURE);
const bagShot = hasFixture ? FIXTURE : pick("-backpack.png");
// 同理，对局截图也**必须钉死**：`pick()` 取的是"最新一张"，而最新一张可能是
// 「连接中……」那一帧、或开着面板的一帧 —— 那些画面上左下角动作栏根本不在，
// 于是吸附测试必然 0/6，看着像"吸附坏了"，其实是**图不对**（2026-09-17 真踩到：
// 卡住那轮把 -d25.png 刷成连接中画面，这条断言就一直红）。
const FIXTURE_INGAME = new URL("../assets/fixture-ingame.png", import.meta.url);
const hasIngameFixture = fs.existsSync(FIXTURE_INGAME);
const gameShot = hasIngameFixture
  ? FIXTURE_INGAME
  : pick("-d25.png") || pick("-d24.png") || pick("-d23.png");

if (!bagShot) {
  console.log("  · 跳过（这台机器上没有背包截图）");
} else {
  const img = decodePng(fs.readFileSync(bagShot));
  check("截图尺寸符合预期（1910×842）", img.width === 1910 && img.height === 842, `${img.width}x${img.height}`);

  // 标准答案：人工实测的卡组槽位
  const SLOTS = [[795, 723], [875, 723], [955, 723], [1034, 723], [1114, 723]];
  const gLo = gridFromRegion(img, [700, 660, 1200, 790], 5);
  if (hasFixture) {
    check("卡组横条里找出 5 个槽位", gLo.ok && gLo.items.length === 5,
      JSON.stringify({ ok: gLo.ok, n: gLo.items?.length, why: gLo.why }));
    if (gLo.items?.length === 5) {
      const errs = gLo.items.map((it, i) => Math.round(dist([it.cx, it.cy], SLOTS[i])));
      check("5 个槽位的位置都对准（误差 ≤ 6px）", Math.max(...errs) <= 6, JSON.stringify(errs));
    }
  } else {
    console.log("  · 没有钉死的基准图 → 用最新截图做宽松校验（槽位数随装备变化）");
    check("卡组横条里能找出槽位（宽松：≥3）", gLo.items.length >= 3,
      JSON.stringify({ n: gLo.items?.length }));
  }

  // 标准答案：人工实测的背包装花瓣格子（第一行 5 个 + 第二行 2 个）
  const BAG = [[144, 710], [213, 709], [283, 709], [353, 710], [422, 709], [248, 780], [318, 779]];
  const gBag = gridFromRegion(img, [90, 650, 700, 830], 7);
  check("背包区里找出 7 个花瓣格", gBag.items.length === 7, JSON.stringify(gBag.items.map((i) => [i.cx, i.cy])));
  if (gBag.items.length === 7) {
    const errs = gBag.items.map((it, i) => Math.round(dist([it.cx, it.cy], BAG[i])));
    check("背包格子的位置都对准（误差 ≤ 8px）", Math.max(...errs) <= 8, JSON.stringify(errs));
  }
}

if (!gameShot) {
  console.log("  · 跳过（这台机器上没有对局截图）");
} else {
  const img = decodePng(fs.readFileSync(gameShot));
  // 标准答案：注册表里人工实测的左下角三个方块
  const ACTIONS = [
    { name: "背包", at: [0.0209, 0.7767] },
    { name: "天赋", at: [0.0215, 0.8658] },
    { name: "合成", at: [0.0223, 0.9501] },
  ];
  let snapped = 0;
  for (const a of ACTIONS) {
    const gt = [a.at[0] * img.width, a.at[1] * img.height];
    const size = 44;
    const seed = [gt[0] - size / 2, gt[1] - size / 2, gt[0] + size / 2, gt[1] + size / 2];
    // 抖 ±40px：这就是模型的实际误差量级
    for (const [dx, dy] of [[32, 26], [-36, -28]]) {
      const s = snapToElement(img, jitter(seed, dx, dy), { expectSize: size });
      if (s.ok && dist([s.cx, s.cy], gt) <= 14) snapped++;
    }
  }
  // 这三个是**小按钮压在杂乱的草地背景上**，是最难的一种。
  // 只要 6 次里有 4 次能校正回来，就说明这条路在真实场景下成立；
  // 剩下的靠 locate() 的缓存学习 + 动作复核来兜（模型坐标 + 一次验证）。
  // 降级路径（没钉死基准图、只能拿最新截图）要先确认**这张图确实是对局画面**：
  // 不抖动的种子都吸不上 → 画面上根本没有动作栏（连接中 / 面板挡着）→ 跳过，别误报。
  const looksInGame = ACTIONS.filter((a) => {
    const gt = [a.at[0] * img.width, a.at[1] * img.height];
    const size = 44;
    const seed = [gt[0] - size / 2, gt[1] - size / 2, gt[0] + size / 2, gt[1] + size / 2];
    return snapToElement(img, seed, { expectSize: size }).ok;
  }).length;

  if (!hasIngameFixture && looksInGame < 2) {
    console.log(`  · 跳过（最新截图不是对局画面：3 个动作按钮里只有 ${looksInGame} 个在位。` +
      `想要稳定跑这条，就放一张 assets/fixture-ingame.png）`);
  } else {
    check("杂乱背景下的小按钮，抖动后能校正回来（≥4/6）", snapped >= 4, `snapped=${snapped}/6`);
    console.log(`    （说明：${snapped}/6 —— 剩下的靠缓存学习和动作复核兜底，这也是把 source 标出来的原因）`);
  }
}

// ------------------------------------------------- 空区域诊断 + 外扩重试
console.log("\n[8] 区域里没东西时：found 必须是 0，且要外扩救一次");

// (a) 真实踩过：区域里一块都没有时 early-return 漏了 `found`，
//     上层把 undefined 拼进原因 → 日志变成"只找到 undefined"，看不出到底是 0 个还是没跑。
const emptyImg = makeImg(300, 200);
const gEmpty = gridFromRegion(emptyImg, [0, 0, 120, 80], 5);
check("gridFromRegion 空区域 found===0（不是 undefined）", gEmpty.found === 0, JSON.stringify(gEmpty.found));
const dEmpty = detectItems(emptyImg, [0, 0, 120, 80]);
check("detectItems 空区域 found===0（不是 undefined）", dEmpty.found === 0, JSON.stringify(dEmpty.found));

const emptyVlm = { call: async () => '{"found": true, "region": [0, 0, 120, 80]}', extractJson: (t) => t };
const rEmpty = await locate(emptyVlm, { model: "x" }, emptyImg, { ask: "一排格子", count: 5 }, { b64: "x" });
check("失败原因里不再出现 undefined", !String(rEmpty.why).includes("undefined"), rEmpty.why);

// (b) 模型框偏小（只盖到 y=80，格子主体在 y=90~150）→ 外扩重试应当救回来
const rowImg2 = makeImg(400, 200);
for (let i = 0; i < 5; i++) fillBox(rowImg2, [20 + i * 70, 90, 70 + i * 70, 150], [200, 60, 60]);
const smallVlm = { call: async () => '{"found": true, "region": [10, 10, 380, 80]}', extractJson: (t) => t };
const rGrow = await locate(smallVlm, { model: "x" }, rowImg2, { ask: "一排格子", count: 5 }, { b64: "x" });
check("模型框偏小时，外扩重试能救回来", rGrow.ok === true, JSON.stringify({ ok: rGrow.ok, why: rGrow.why, n: rGrow.items?.length }));
check("救回来之后 region 用的是放大后的框", rGrow.ok && rGrow.region[3] > 80, JSON.stringify(rGrow.region));

// (c) 关掉重试就应当还是失败 —— 证明上面的成功**确实来自重试**，不是碰巧
const rNoGrow = await locate(smallVlm, { model: "x" }, rowImg2, { ask: "一排格子", count: 5 }, { b64: "x", retryGrow: false });
check("retryGrow:false 时不重试（仍然失败）", rNoGrow.ok === false, JSON.stringify(rNoGrow.why));

// ---------------------------------------------------------------- 越界框
//
// 真机事故（loadout 背包格子）：模型给出 region=[396,814,584,998]，
// 画面只有 1910×842。原实现直接 clamp → 框被裁成 188×28 的一条缝，
// 缝里找到 2 个元素就当成"识别成功"，于是背包里几十张卡只认出 2 张，
// 配装实际在瞎配、且全程不报错。修法：把框**平移**回画面内，而不是裁掉。
console.log("[越界框] 模型把框画到画面外");
{
  const img = makeImg(400, 300);
  const moved = shiftBoxInside([396, 814, 584, 998], { width: 400, height: 300 });
  check("越界框被平移回画面内", moved[0] >= 0 && moved[1] >= 0 && moved[2] <= 400 && moved[3] <= 300, JSON.stringify(moved));
  check("保留了模型给的大小（没被裁成一条缝）", moved[2] - moved[0] === 188 && moved[3] - moved[1] === 184, JSON.stringify(moved));
  check("下边贴到画面底边", moved[3] === 300, JSON.stringify(moved));

  const inb = shiftBoxInside([10, 10, 110, 60], { width: 400, height: 300 });
  check("界内的框原样不动", JSON.stringify(inb) === JSON.stringify([10, 10, 110, 60]), JSON.stringify(inb));

  const tiny = shiftBoxInside([-900, -900, 50, 50], { width: 400, height: 300 });
  check("整块跑到画面外时退化为画面内合法框", tiny[0] >= 0 && tiny[1] >= 0 && tiny[2] <= 400 && tiny[3] <= 300 && tiny[2] > tiny[0], JSON.stringify(tiny));

  // 端到端：同样的图，模型给一个越界框，修复后应当仍能凑出 5 个格子
  const img2 = makeImg(400, 300);
  for (let i = 0; i < 5; i++) fillBox(img2, [20 + i * 70, 90, 70 + i * 70, 150], [200, 60, 60]);
  const oobVlm = { call: async () => '{"found": true, "region": [10, 90, 390, 460]}', extractJson: (t) => t };
  const rOob = await locate(oobVlm, { model: "x" }, img2, { ask: "一排格子", count: 5 }, { b64: "x" });
  check("越界框经过平移后仍能识别成功", rOob.ok === true, JSON.stringify({ ok: rOob.ok, why: rOob.why, n: rOob.items?.length }));
  check("框被平移回了画面内", rOob.ok && rOob.region[3] <= 300, JSON.stringify(rOob.region));
}

// ---------------------------------------------------------------- 漏检（found>0 ≠ 找全了）
//
// 真机事故：背包面板里 3 排约 15 张卡，模型只圈住了左下角一个角 → 找到 3 个，
// 而代码看到 found>0 就判"成功"，于是配装只看得见 1/5 的卡，且全程不报错。
// 修法：对声明了 growWhileMore 的目标（"这类元素全都要"），持续外扩直到不再明显变多；
//      再用 gridRowsOnly 把外扩时卷进来的孤立误检（画面边缘长得像的东西）滤掉。
console.log("[漏检] 模型只圈住一角 → 外扩补齐 + 滤掉孤立误检");
{
  const img = makeImg(400, 300);
  // 3×3 的格子，间距 60（40×40）
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      fillBox(img, [40 + c * 60, 60 + r * 60, 80 + c * 60, 100 + r * 60], [200, 60, 60]);
    }
  }
  // 画面右下角放一个"长得像但其实是别的 UI"的孤立块 —— 外扩后会被卷进来
  fillBox(img, [330, 250, 370, 290], [200, 60, 60]);

  // 模型只圈了第一行
  const vlm1 = { call: async () => '{"found": true, "region": [30, 50, 210, 110]}', extractJson: (t) => t };
  const tgt = { region: true, variable: true, ask: "格子", expectSize: 40 };

  // 注意：locate 返回的 items 是**归一化**坐标（at=[fx,fy]），不是像素 cx/cy
  const noGrow = await locate(vlm1, { model: "x" }, img, tgt, { b64: "x" });
  const grew = await locate(vlm1, { model: "x" }, img, { ...tgt, growWhileMore: true }, { b64: "x" });
  const nNo = noGrow.items?.length || 0, nGrew = grew.items?.length || 0;
  check("不开外扩：只能找到模型圈住的那部分", nNo > 0 && nNo < 9, String(nNo));
  check("开外扩：找回了漏掉的格子", nGrew > nNo && nGrew >= 9, `${nNo} -> ${nGrew}`);
  check("外扩后区域确实变大了", grew.region[2] >= 300 || grew.region[3] >= 200, JSON.stringify(grew.region));

  const filtered = await locate(vlm1, { model: "x" }, img, { ...tgt, growWhileMore: true, gridRowsOnly: true }, { b64: "x" });
  const fit = filtered.items || [];
  check("加行一致性过滤：孤立误检被丢掉", fit.length === 9, `${nGrew} -> ${fit.length}`);
  check(
    "保留下来的都是成行的格子（同一行至少 2 个）",
    fit.every((it) => fit.filter((o) => Math.abs(o.at[1] - it.at[1]) <= 0.04).length >= 2),
    JSON.stringify(fit.map((i) => i.at.map((v) => Math.round(v * 100) / 100)))
  );
  check(
    "右下角那个孤立块不在结果里",
    !fit.some((it) => it.at[0] > 0.8 && it.at[1] > 0.8),
    JSON.stringify(fit.map((i) => i.at.map((v) => Math.round(v * 100) / 100)))
  );
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
