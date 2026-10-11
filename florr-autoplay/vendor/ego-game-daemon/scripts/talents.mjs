// ego-game-daemon / talents.mjs —— 进阶功能：点天赋树、组卡组（背包）、合成。
//
// 为什么单独成模块：这三件事都发生在"对局中的 UI 面板"里，跟主循环（打怪）是两套节奏。
// 主循环关心"下一步打哪"，这里关心"把面板打开、找到可点的东西、点掉、关掉"。
//
// 三条关键结论，都是实测出来的，改代码前先看这里：
//
// ① **"找哪个元素"交给模型，"它在哪"交给像素**。画布游戏 UI 抓不到 DOM。
//    早期做法是让 VLM 报坐标 —— 实测误差常几十像素、经常点空；
//    后来改成"像素 + 人工量坐标" —— 准，但换一个游戏就得重新量一遍。
//    现在拆成两层（见 ego-ui-locate）：
//      模型说"是哪个东西"（背包按钮 / 天赋节点 / 面板右上角的 ×）
//      像素说"它具体在哪"（连通块质心）
//      验过就写进 ui-cache.json，下次先看缓存并在它附近再校正一次
//    于是注册表里那些实测坐标从"必须"降级成"提示"（有就省一次模型调用），
//    **新游戏不必预先量坐标**。
//
// ② **天赋节点是"开关"，不是"单向升级"**。实测：同一个节点长按两次，
//    点数 1 -> 2 -> 1（先撤销再装回）；单击则完全没反应；
//    灰节点是锁住的，长按也不动。
//    这意味着"闭眼长按"会把已经加好的天赋**取消掉** —— 所以必须读点数来判断按对没按对，
//    按反了要立刻撤回来。这也是下面为什么非要读 "N 天赋点" 的原因。
//
// ③ **模型给"区域"只给一次，之后靠像素**。天赋树每按一下就重画一次，节点位置会变；
//    要是每按一次都问模型，一轮下来就是十几次调用。所以区域只问一次，
//    后续拿新截图直接跑纯像素的 detectItems（零成本）。

import { decodePng, countColor, findBlobs, pickTiles, toMask, labelComponents, rgbAt, cropToBase64 } from "../../ego-browser-core/scripts/pixels.mjs";
import {
  detectItems, locateGrid, makeContext, findOn, clickTarget, panelOpen, reportMiss,
} from "../../ego-ui-locate/scripts/targets.mjs";
// 「像素提议 + 模型复核」那一层（见 review.mjs 的文件头：为什么加、加在哪、边界在哪）。
// 天赋和装备是它的两个主战场：都是**低频（每轮几次~十几次）、错了代价极大、而且原来
// 完全由像素单独拍板**的地方。加在这里几乎不影响主循环步频（14.4s/步由模型耗时决定）。
import {
  reviewNodeInvested, reviewPanelOpen, readWithVotes, reviewTally, chooseTalentNode,
} from "./review.mjs";

const safeName = (s) => String(s).replace(/[^a-z0-9._-]/gi, "_").slice(0, 60);

/** 截图 -> 像素图 + base64（读字用）。顺便留一份证据文件，方便事后复盘。 */
async function grab(page, core, key, tag) {
  const fsp = await import("node:fs/promises");
  const s = await core.shot(page, safeName(key), tag);
  const buf = await fsp.readFile(s.screenshot);
  return { img: decodePng(buf), b64: buf.toString("base64"), path: s.screenshot };
}

const nodeKey = (t) => `${t.cx},${t.cy}`;
const relOf = (t, img) => [+(t.cx / img.width).toFixed(4), +(t.cy / img.height).toFixed(4)];

/**
 * 长按一个天赋节点后，用"点数怎么变"反推刚才那一下到底干了什么。
 * 抽成纯函数是为了能脱离浏览器做单元测试 —— 这是整套逻辑里最不能出错的一环。
 *   allocated 点数下降 = 这次成功加了一个天赋
 *   revoked   点数上升 = 按到的是**已分配**节点，等于把玩家的天赋取消了
 *   noop      点数不变 = 这一下没生效（灰节点 / 已满级 / 点击丢失）
 *   unknown   读不到点数 = 什么都不能判断，调用方必须当成"收手"而不是 0
 */
export function judgeTalentPress(prev, next) {
  if (next == null || prev == null) return "unknown";
  if (next < prev) return "allocated";
  if (next > prev) return "revoked";
  return "noop";
}

/**
 * 天赋节点的**填充色鲜艳度** —— 把每个节点判成**三档**之一。
 *
 * ⚠️⚠️ **2026-09-21 定论：这是三档，不是两档。**（两档模型我先后试了两个方向，都不对。）
 *
 *   | chroma | state | 它是什么 | 该怎么办 |
 *   |---|---|---|---|
 *   | `< vividMin (20)` | `locked` | **中性灰 `[108,108,108]`** = **锁定**（前置天赋没点） | 按了**什么都不发生** → 别浪费按压 |
 *   | `20 … 79` | `fresh` | **暗彩色**（暗绿 `[116,143,108]`、暗蓝紫 `[96,96,137]`、橄榄 `[147,142,104]`…） | **这才是该按的**（已解锁、还没投资） |
 *   | `≥ investedMax (80)` | `invested` | **发亮彩色**（亮绿 `[142,233,112]`、面板红底 113、花朵 142） | **按下去就是撤销** → 绝不按 |
 *
 * 三条**铁证**（一条比一条硬，且**都是实测**，不是推理）：
 *   ① **帧对差分（决定性）**：`1789869373693-talent-open` → `1789869377145-talent-after`，
 *      节点 (417,566) 的填充色由 `[142,233,112]`（亮绿，chroma 121）变成 `[116,143,108]`
 *      （暗绿，chroma 35），而**同一次事件里点数 15→18→20 上涨** ——
 *      即「按发亮的节点 = 退点 + 变暗」⇒ **发亮 = 已投资**，反过来说**暗彩 = 还没投资**。
 *   ② 全历史 `按了没反应` **944 次**，全部落在 chroma=0 的中性灰上；本轮又实测：
 *      7 个灰节点各按一次、跨 20 帧 2 分钟 **chroma 一字未变** ⇒ **灰 = 锁定**（等级不够）。
 *   ③ `该节点是已分配的，已撤回并装回` **283 次** —— 老代码当"未投资"去按的正是 chroma≥80
 *      那一批（老阈值就是 80，方向写反），按下去全是撤销，正是玩家说的「反复升级取消」。
 *
 * 📌 教训：旧阈值 **80 本身是对的**（暗带 35~52 vs 亮带 121，取中点），错的是**方向**；
 *    而我第一轮"反转"时又只看到"灰 vs 彩"，把**锁定**误当成了**未投资** → 改成只按灰节点，
 *    结果 7 个灰节点全是锁定的，**一点都没花出去**（与修之前症状相同）。
 *    **"没花出去"不能证明"没改对方向"，要看具体按的是哪一档。**
 *
 * **判据**：取节点中心外侧一圈（半径 ≈ 0.30×节点尺寸，避开中间的白色图标）的**逐通道中位数**，
 * 算 chroma = max−min。**与颜色种子（是哪一种色相）无关**，只看三通道极差，所以稳。
 * 色调（暗/亮）与"是哪一种色相"也无关：同一个 C 图标的天赋，18 是暗、118 是灰。
 *
 * ⚠️ `fresh` 是**唯一**该按的一档：按 `invested` = 撤销，按 `locked` = 白费。
 *    万一判错，`pressOutcome` 的像素见证 + 点数复读 + 装回 三道闸兜着（最坏是白按一下）。
 *
 * @returns { chroma, fill, vivid, state, invested }
 *   `state` = `"locked" | "fresh" | "invested"`（图/节点不合法时全都为 `null` = 不作判断）；
 *   `vivid` = `state !== "locked"`（保留给日志/兼容用，**不要再拿它当"该不该按"的判据**）。
 */
export function nodeFill(img, t, opts = {}) {
  const vividMin = opts.vividMin ?? 20;          // 下限：低于它 = 中性灰 = **锁定**
  const investedMax = opts.investedMax ?? 80;    // 上限：达到它 = 发亮 = **已投资**
  const bad = { chroma: null, fill: null, vivid: null, state: null, invested: null };
  if (!img?.data || !t) return bad;
  const w = t.w || t.x1 - t.x0 || 0;
  const h = t.h || t.y1 - t.y0 || 0;
  const r = Math.max(6, Math.round(Math.min(w, h) * (opts.radius ?? 0.3)));
  const cx = t.cx, cy = t.cy;
  const ch = [[], [], []];
  for (let a = 0; a < 360; a += 10) {
    const x = Math.round(cx + r * Math.cos((a * Math.PI) / 180));
    const y = Math.round(cy + r * Math.sin((a * Math.PI) / 180));
    const c = rgbAt(img, x, y);
    if (!c) continue;
    ch[0].push(c[0]);
    ch[1].push(c[1]);
    ch[2].push(c[2]);
  }
  if (ch[0].length < 8) return bad;
  // 逐通道取中位数：比均值稳，个别角度扫到白色图标/高光也拉不动它。
  const med = ch.map((arr) => {
    const s = [...arr].sort((a, b) => a - b);
    return s[s.length >> 1];
  });
  const chroma = Math.max(...med) - Math.min(...med);
  // **三档**（2026-09-21 定论；两档模型是错的，见文件头那三条铁证）：
  //   · < vividMin          → "locked"    中性灰 = **锁定**，按了什么都不发生（实测 944 次白按）
  //   · vividMin..investedMax-1 → "fresh"  暗彩色 = **已解锁、还没投资 → 这才是该按的**
  //   · ≥ investedMax       → "invested" 发亮彩色 = **已经投资了**，按下去是撤销
  const state = chroma >= investedMax ? "invested" : chroma >= vividMin ? "fresh" : "locked";
  return { chroma, fill: med, vivid: state !== "locked", state, invested: state === "invested" };
}

/**
 * 多色板连通块找天赋节点。
 *
 * 为什么是"多色板"而不是单一 node.color（2026-09-21 实测定位的根因）：
 * 一个关键事实：**投资状态与色相无关** —— 同一个 C 图标的天赋，18 是蓝紫（可投）、60/118 是灰（锁定）。
 * 所以两件事都不该靠颜色：找节点不该靠单色，判投资不该靠色相。这里只管找节点。
 *   · 单一 node.color 的接受域是个逐通道 tol 立方体，只框得住一种色相，**容不下别的鲜色**——
 *     实测亮黄节点 [248,229,106] 距绿种子 [125,170,120] 差 200+，单色判据直接漏掉它
 *     → 那个节点永远点不到 → 手里的天赋点花不出去。
 *   · 改成"对一整套覆盖全色相的种子各跑一遍 findBlobs，再把命中的块按 30px 去重合并"：
 *     灰节点和彩节点都会被最靠近它的那个种子抓住（抓节点靠"连通块 + 方形 + 尺寸"，不靠色相）；
 *     背景的彩虹渐变是平滑色带，经 pickTiles 的"方形 + 尺寸"过滤后只剩真正的节点圆饼。
 *   · 能不能按**不由这里决定** —— 交给 nodeFill 的**三档** chroma 判据（见上传的三档表）。
 *
 * 行为：
 *   · 配了 node.colors（数组）→ 用整张色板，外加 node.color（若有）兜底；
 *   · 只配了 node.color → 退化成老行为（单色 findBlobs），向后兼容。
 *
 * @returns 合并去重后的节点块（含 cx,cy,w,h,x0,y0,x1,y1,n）。
 */
/**
 * 把 0..1 归一化的搜索带换成**这张帧**的绝对像素。
 *
 * 为什么必须在消费处换算、不能在 daemon 里算好：同一台机器上并存两种截图分辨率
 * （DPR 1 的 955×421 与 DPR 2 的 1910×842，见下面 `panel.box` 那条注释），
 * 提前按某一档换算出来就会在另一档上整体错位 —— 而区域层给的框天生是归一化的。
 *
 * ⚠️ 结果必须取整（下面 `Math.round` 就是为这个）：归一化 × 帧尺寸换回来天生是浮点
 * （`[60.00265, 160.0019, 780.00007, 849.997]` —— 2026-09-26 的实测值），而 `findBlobs`
 * 拿这些数当下标算术用，**小数下标返回 `undefined`** → 整张掩膜取到的像素全是 undefined
 * → 一个连通块都不剩（真帧实测 18 → 0）。所以这里 round 到"这个归一化值指的是哪个像素"，
 * 退化等价才是**逐值相同**，而不是"差不多"。（像素层另有一道 `rgbAt/x|=0` 兜底，
 * 但这里取整之后，打印出来、传给别的消费方（裁剪、计数）都拿的是同一个整数框。）
 */
export const normBoxToPx = (b, W, H) =>
  (Array.isArray(b) && b.length >= 4
    ? [Math.round(b[0] * W), Math.round(b[1] * H), Math.round(b[2] * W), Math.round(b[3] * H)]
    : null);

export function findNodeBlobs(img, N) {
  if (!N) return [];
  const box = N.box;
  const minSize = N.minSize ?? 300;
  const tol = N.tol ?? 45;
  const seeds = Array.isArray(N.colors) && N.colors.length
    ? [...N.colors, ...(N.color ? [N.color] : [])]
    : (N.color ? [N.color] : []);
  if (!seeds.length) return [];
  const seen = [];
  for (const color of seeds) {
    const blobs = pickTiles(findBlobs(img, color, tol, box, minSize),
      { minW: N.minW, maxW: N.maxW, squareTol: 0.5 });
    for (const b of blobs) {
      // 30px 去重：同一节点可能被多个相近色种子都抓到 → 留像素最多的那次。
      const dup = seen.find((o) => Math.abs(o.cx - b.cx) < 30 && Math.abs(o.cy - b.cy) < 30);
      if (dup) { if (b.n > dup.n) Object.assign(dup, b); }
      else seen.push(b);
    }
  }
  // 命中"非节点"的填充色一律剔除（2026-09-21 实测定位的真凶）：
  //   · **面板红底 [196,89,83]**：色板里的 [235,120,120] 种子在 tol=55 下正好罩住它，
  //     于是红线之间的空白碎块被 pickTiles 当成"方形节点" → 实测 (146,311)/(151,349)
  //     这两个空白坐标被反复按了 **223 次**，全打在空气上；
  //   · **花朵/头像图形 [248,229,106]**：面板里的装饰（和 HUD 左上角那颗头像同一个图形），
  //     按了 48 次也永远没反应 —— 它压根不是节点（没有等级徽章）。
  // 剔除依据用"填充色"而不是坐标：面板会随视口缩放，写死坐标不稳。
  const ex = Array.isArray(N.excludeFill) ? N.excludeFill : [];
  const exTol = N.excludeTol ?? 40;
  if (!ex.length) return seen;
  return seen.filter((b) => {
    const f = nodeFill(img, b, {}).fill;
    if (!f) return true;   // 量不出颜色 → 不剔除（宁可多试一次，也别把真节点误杀）
    return !ex.some((c) =>
      Math.abs(f[0] - c[0]) <= exTol && Math.abs(f[1] - c[1]) <= exTol && Math.abs(f[2] - c[2]) <= exTol);
  });
}

/**
 * 长按一个节点**前后**，同一格的填充色状态怎么变了 —— 这是"刚才那一下干了什么"的
 * **像素见证**：不花 VLM 调用、与分辨率无关、也不会因为画面里的数字在跳而说谎。
 *
 * **为什么必须再加这一层**（2026-09-19 实测，玩家报「总是在反复升级取消」）：
 * 原来只用"点数怎么变"反推动作，但点数是**真的会涨**的 —— 把本轮 6 张真截图的点数框
 * 逐张裁出来核对：`10 / 11 / 17 / 13 / 15 / 15`，数字清晰可读、模型也读对了。
 * 上涨的来源至少有三种：**升级会发天赋点**、撤销会把点退回、以及读数抖动。
 * 所以"点数变多"根本不能证明"我刚撤销了天赋"。旧逻辑把每一次上涨都当成撤销，
 * 再花最多 3 次长按去"装回"——而那 3 次长按本身又在花点/撤销。这就是"反复升级取消"。
 *
 * 节点自己的颜色是唯一不会骗人的见证（见 nodeFill 的三档表）：
 *   **该按的 `fresh`（暗彩色）按下去会变成 `invested`（发亮彩色）**；反过来变回 `fresh` 就是被撤销了。
 *   `locked`（中性灰）按了什么都不发生 → 这一档给不出见证，返回 null（交给点数那条老路）。
 *   色相无所谓，只看"暗 ↔ 亮"这一条轴。
 *
 * @returns
 *   "invested"     暗 → 亮：这一下**投进去了**（成功）
 *   "reverted"     亮 → 暗：这一下**把玩家的天赋撤销了**（要装回）
 *   "still-fresh"  仍是暗的：没生效（点丢/没点到/买不起）
 *   "still-invested" 仍是亮的：没生效
 *   null           说不准（入参不全 / chroma 读不出来 / 分辨率变了）→ 调用方必须退回别的判据
 */
export function pressOutcome(before, after) {
  if (!before || !after) return null;
  const b = before.state, a = after.state;
  // 量不出来（chroma 读不出 / 入参不合法）→ 不作判断，调用方退回点数那条老路。
  if (b == null || a == null) return null;
  // 锁定节点按了什么都不发生，"见证"没有意义；前后的量法还可能落在不同状态上 → 一律 null。
  if (b === "locked" || a === "locked") return null;
  if (b === "fresh" && a === "invested") return "invested";     // 暗→亮 = 这一下投进去了
  if (b === "invested" && a === "fresh") return "reverted";     // 亮→暗 = 被撤销了，要装回
  if (b === "fresh" && a === "fresh") return "still-fresh";     // 没生效（例如前置不满足）
  return "still-invested";                                      // 亮→亮
}

/**
 * 读面板上的「N 天赋点」。
 *
 * 三个必须踩对的点：
 *  1) **要把那个数字裁出来放大再问模型**。整屏丢过去问，模型经常直接答 null
 *     （实测就是 null），因为「1 天赋点」那几个字在 1910px 宽的图里太小。
 *  2) extractJson 返回的是**字符串**（不是解析好的对象），得自己 JSON.parse。
 *  3) **框从哪来？** 注册表配了 pointsBox 就用它（快）；没配就请模型指一下
 *     （`talentPoints` 那个词条）—— 新游戏因此不必预先量这个框。
 *
 * 读不到一律返回 null；调用方必须把 null 当"放弃"，不能当 0。
 */
export async function readTalentPoints(vlm, provider, img, box, opts = {}) {
  if (!vlm?.call || !provider) return null;
  let useBox = box;
  if (!useBox && opts.locateBox) {
    // 让模型指出"那个数字在哪" —— 只挑地方，不认字（认字还是要放大）
    const r = await opts.locateBox();
    useBox = r?.region || r?.box || null;
  }
  if (!useBox) return null;
  const one = async () => {
    const b64 = cropToBase64(img, useBox, 4);
    const prompt =
      '这是一个游戏界面局部截图（已放大）。里面有一个数字，右边写着「天赋点」。' +
      '只输出 JSON，不要解释：{"points": <数字>}；如果这个位置没有数字或看不到「天赋点」字样，输出 {"points": null}。';
    try {
      const text = await vlm.call(provider, b64, prompt);
      const raw = vlm.extractJson(text);
      const o = typeof raw === "string" ? JSON.parse(raw) : raw;
      const n = Number(o?.points);
      return Number.isFinite(n) ? n : null;
    } catch {
      return null;
    }
  };
  // votes=1（默认）与老行为完全一致；votes≥2 时**同一帧多读几次取多数**。
  // 为什么是"同一帧多读"而不是"多截几帧"：抖动是**每次调用**的性质（同一张裁剪图，
  // 模型数次会给出不同答案），同一帧多读正好互相纠错；而读不同帧会把"点数真的变了"
  // 混进来 —— 实测点数**真的会涨**（升级发天赋点），那会变成把正常现象当噪声滤掉。
  // 读不出多数票时返回 null，调用方必须当"收手"（绝不当 0，否则会开始撤销）。
  const votes = Math.max(1, Number(opts.votes) || 1);
  const voted = votes === 1 ? await one() : await readWithVotes(one, { count: votes, min: 2 });
  // 多票读不出时，**只对调用方明确标注的"开局读数"**（opts.fallbackSingle）再放宽一次单读。
  // 依据（2026-09-22 实测：真帧 + 真模型，同一张裁剪图连读 4 次）：
  //   3 次答 `{"points": 3}`、1 次答 `{"points": 7}` —— 小模型（挂机走 router 的
  //   `qwen2.5vl:3b`，而 `test-*-live` 用的是大模型，所以离线测不出来）确实会偶发胡说；
  //   而"两次全票"这种严格口径会把**偶发胡说直接放大成"整轮放弃"**：线上实测连续 5 轮
  //   读到 null、面板白开 5 次、3 点一分没花。
  // 为什么**不能**默认对所有调用点放宽：按完之后的确认读数错了会被判成"撤销" → 代码会去
  //   把那一点**按回来**（真伤害，`pressOutcome` 的像素见证就是为这类事加的）；而开局读数
  //   错了最多是"这一轮多按/少按几个"。两边代价不对称，所以只放宽开局那一次。
  if (voted == null && opts.fallbackSingle) {
    const single = await one();
    if (Number.isFinite(single)) return single;
  }
  return voted;
}

// ---------------------------------------------------------------- 天赋树

/**
 * 交给上层用的"找出可点节点"。
 *
 * 两条路：
 *   · 注册表配了颜色判据（老游戏，实测出来的）→ 直接用颜色连通块，快且精确；
 *   · 没有配置（新游戏）→ **请模型圈出那片节点的区域，像素再在区域里精确找**。
 *     区域只问一次（`state.region` 缓存住），之后每张新截图都走纯像素，
 *     所以"每按一次就重画一次树"不会变成"每按一次就调一次模型"。
 *
 * @return { items:[{cx,cy,x0,y0,x1,y1}], how:"color"|"model", why? }
 */
async function nodesOf(img, def, state, askRegion, opts = {}) {
  const T = def?.talents || {};
  const N = T.node;
  // opts.preferModel：颜色判据抓到的节点都用完（或压根没抓到）时，改用
  // "模型圈区域 + 像素找"。这条路吃的是 talentNodes 词表里"可点亮、未锁定"的语义，
  // 能补上颜色判据漏掉的那些节点。
  //
  // 为什么必须有这条路：实测 florr.io 的颜色判据只抓到 **1 个**节点、而且还是**已分配**的
  // —— 长按后被判 revoked（撤销）、装回，然后"没有未试过的可点节点"就收工了，
  // 手里那 1 点天赋**永远花不出去**。
  if ((N?.color || (Array.isArray(N?.colors) && N.colors.length)) && !opts.preferModel) {
    // ★ 区域层给的搜索带（`ui.regions.talentNodes`）是 **0..1 归一化**，这里是它唯一的消费点，
    //   所以在这一行换算成**这一张帧**的绝对像素（换算函数见 `normBoxToPx`）。
    //   `boxNorm` 缺省（= 注册表没配区域层）= 老行为，用 `def.talents.node.box` 那串原值。
    const N2 = N?.boxNorm ? { ...N, box: normBoxToPx(N.boxNorm, img.width, img.height) } : N;
    const items = findNodeBlobs(img, N2)
      // 给每个候选节点贴上**三档状态**标签（见 nodeFill 的长注释）：
      // **`state==="fresh"`（暗彩色）才是唯一该按的**；`invested`（亮彩）按了是撤销、
      // `locked`（中性灰）按了什么都不发生 —— 两档模型（"发灰就能按"）是错的。
      // ⚠️ 阈值**两个都要传**：只传 vividMin 会让 investedMax 退回默认，注册表改值不生效。
      .map((t) => ({ ...t, ...nodeFill(img, t, { vividMin: T.nodeVividMin, investedMax: T.nodeVividMax }) }));
    return { items, how: "color" };
  }
  if (!state.region) {
    const r = await askRegion();
    if (!r?.ok) return { items: [], how: "model", why: r?.why || "模型没圈出节点区域" };
    state.region = r.region || r.box;
  }
  const d = detectItems(img, state.region);
  return d.ok ? { items: d.items, how: "model" } : { items: [], how: "model", why: d.why };
}

/**
 * 给"当前可见的天赋节点集合"算一个**稳定签名**，用来判断滚轮之后节点布局有没有真的变化。
 *
 * 为什么需要（天赋面板比视口高，必须翻屏才读得全）：滚轮之后必须验证"布局真的变了"
 * 才算数 —— 没变 = 面板不滚 / 已经滚到底 → 立刻停手，绝不空转。
 *
 * ⚠️ **只比坐标（cx,cy），不比状态**：调用方在"翻屏前/后"用的可能是**不同判据**
 * （颜色判据带 chroma 状态、模型判据没有状态）。如果签名里掺了状态，两次对**同一屏**
 * 用不同判据测出来就会不一样 → 被误判成"滚动生效了"→ 上层又去翻、又去试，可能空转甚至
 * 重复按节点。坐标在两种判据下都一致，所以只靠坐标判断"有没有翻屏"最稳。
 * （状态另有 `pickFresh` 把关，这里不重复承担。）
 *
 * 滚动会让节点整屏平移（cy 变了），或把下面一屏的新节点带进来 → 签名随之改变；
 * 而"没滚动 / 滚动无效（回弹到原处）"时节点坐标不变 → 签名一致。
 */
export function nodeSig(items) {
  if (!Array.isArray(items) || items.length === 0) return "EMPTY";
  return items.map((n) => `${Math.round(n.cx)},${Math.round(n.cy)}`).sort().join("|");
}

/**
 * 定位**天赋红面板**的实际矩形框（整轮只调用一次，翻屏全程复用）。
 *
 * 为什么需要：面板本身不动（动的只是树的内容），所以滚轮落点（面板中心）和
 * "截图前把指针移开节点"的停靠点都必须固定到面板内、且**整轮一致** ——
 * 每屏重检测会因"这一屏可见的节点排布不同"而漂掉（见 petalstats 的 detectBagPanelBox 注释）。
 *
 * 做法：在注册表的 `talents.panel.box`（搜索带）里扫红色像素 [216,72,72]（容差 28），
 * 取红像素的**外接矩形**当面板框；红像素太少（=面板没开/没渲染好）就退回
 * 注册表那串 `panel.box` 原值（宁可落到搜索带中心，也不给 null 让上层崩）。
 *
 * @returns [x0,y0,x1,y1] 像素坐标（已内缩一丢丢，避免把指针停到边缘/滚动条上）
 */
export function detectTalentPanelBox(img, def) {
  const P = def?.talents?.panel;
  const color = P?.color || [216, 72, 72];
  const tol = P?.tol ?? 28;
  const fallback = (Array.isArray(P?.box) && P.box.length >= 4) ? P.box : [0, 0, img.width, img.height];
  const bx0 = Math.max(0, Math.min(img.width, Math.round(fallback[0])));
  const by0 = Math.max(0, Math.min(img.height, Math.round(fallback[1])));
  const bx1 = Math.max(0, Math.min(img.width, Math.round(fallback[2])));
  const by1 = Math.max(0, Math.min(img.height, Math.round(fallback[3])));
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, n = 0;
  for (let y = by0; y < by1; y += 2) {
    for (let x = bx0; x < bx1; x += 2) {
      const c = rgbAt(img, x, y);
      if (!c) continue;
      if (Math.abs(c[0] - color[0]) + Math.abs(c[1] - color[1]) + Math.abs(c[2] - color[2]) <= tol) {
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        n++;
      }
    }
  }
  // 红像素太少 → 多半是面板没开 / 这一帧没渲染好 → 退回注册表搜索带（不会更好也不会更糟）
  if (!Number.isFinite(minX) || n < 500) return [bx0, by0, bx1, by1];
  // 内缩 ~4%：滚轮落点 / 停靠点都该在面板**内部**，避开边缘那圈边框和可能的滚动条
  const padX = Math.round((maxX - minX) * 0.04);
  const padY = Math.round((maxY - minY) * 0.04);
  return [minX + padX, minY + padY, maxX - padX, maxY - padY];
}

/**
 * 在天赋面板里**下滚一屏**（滚轮 = 滑动列表，与局内滚轮=缩放相反）。
 *
 * 流程：把指针移到面板中心 → 滚轮向下 → 等重绘 → 把指针移到面板顶部正中
 * （避开节点，收掉"悬停详情卡"，否则它会盖住下一屏的节点）→ 截一帧返回解码图。
 *
 * ⚠️ 任何一步失败都返回 **null**（调用方据此判"滚轮对这个 canvas 无效"并停手），
 * 绝不抛异常把整条天赋流程打断。
 *
 * @returns 滚动后的解码帧，或 null（失败 / 不支持）
 */
async function scrollTalentDown(page, core, def, key, scrollWaitMs, wheelDy, panelBox, img) {
  if (!panelBox || !core?.at || !page?.mouse?.move || !page?.mouse?.wheel) return null;
  try {
    // 滚轮落点：面板中心（相对坐标，与分辨率无关）
    const fx = (panelBox[0] + panelBox[2]) / 2 / img.width;
    const fy = (panelBox[1] + panelBox[3]) / 2 / img.height;
    const [ax, ay] = await core.at(page, fx, fy);
    await page.mouse.move(ax, ay);
    await page.mouse.wheel(0, wheelDy);
    await page.waitForTimeout(scrollWaitMs);
    // 停到面板顶部正中那一带（标题/开关区，没有节点）→ 收掉悬停详情卡再截图
    const [px, py] = await core.at(page, fx, Math.max(2, panelBox[1] + 24) / img.height);
    await page.mouse.move(px, py);
    const s = await core.shot(page, key, "talent-scroll");
    const buf = await (await import("node:fs/promises")).readFile(s.screenshot);
    return decodePng(buf);
  } catch {
    return null;
  }
}

/**
 * 把可用的天赋点分配掉。
 *
 * 每按一个节点都重新读点数，用"点数有没有下降"来确认这次按对了：
 *   点数下降 -> 分配成功，继续；
 *   点数上升 -> 按到了已分配的节点（等于撤销），立刻再长按一次撤回；
 *   点数不变 -> 该节点不可分配，换一个。
 * 同一个坐标在一轮里只试一次，避免在一个节点上反复横跳。
 *
 * @param opts.vlm       ego-vlm-decide 模块（用于读点数）
 * @param opts.provider  VLM provider 配置
 * @param opts.cachePath ui-cache.json 路径（配了就落盘，学到的东西下次还能用）
 */
export async function allocateTalents(page, def, core, opts = {}) {
  const T = def?.talents || {};
  const out = { attempted: false, opened: false, allocated: 0, revoked: 0, misreads: 0, pixVeto: 0, pressed: 0, noops: 0, modelReviews: 0, modelOverruled: 0, modelPicks: 0, modelPickFails: 0, reason: "skipped", log: [], nodesHow: null, nodesVivid: null, nodesStates: null };
  const key = opts.key || "game";
  const { vlm, provider } = opts;
  // 培养目标（build-aware 决策用）：由策略层传进来，模型据此在候选节点里挑"最该投资的"。
  const goal = String(opts.goal || "").trim();
  const wait = (ms) => page.waitForTimeout(ms);

  // 用共享 context 的**副本**：cache 仍是同一个对象（学习成果共享），
  // 但 img/b64 是"这一刻的画面"，不该往上层的共享 context 里写。
  const ctx = { ...(opts.ctx || makeContext({ def, key, vlm, provider, cachePath: opts.cachePath })) };
  const state = { region: opts.nodeRegion || null };

  out.attempted = true;

  // 打开天赋：模型找按钮（注册表里的 openAt 自动降级成提示）
  const openCtx = { ...ctx, img: null, b64: null };
  const openShot = await grab(page, core, key, "talent-before");
  openCtx.img = openShot.img;
  openCtx.b64 = openShot.b64;
  const opener = await clickTarget(page, core, openCtx, "talentButton", { label: "打开天赋" });
  out.log.push(`打开天赋按钮：${opener.ok ? `找到并点击（${opener.source}）` : `没找到（${opener.why}）`}`);
  await wait(T.openWaitMs ?? 1300);

  let g = await grab(page, core, key, "talent-open");
  ctx.img = g.img;
  ctx.b64 = g.b64;

  // 面板开没开：像素判据优先（便宜），判不出来就问模型
  const open = await panelOpen(vlm, provider, g.img, def, "talentNodes", { b64: g.b64 });
  out.howOpen = open.how;
  if (!open.open) {
    out.reason = `面板没打开（判据：${open.how}${open.what ? `：${open.what}` : ""}）—— 可能不在对局中`;
    await reportMiss(ctx, "talentButton");
    return out;
  }
  out.opened = true;

  if (!vlm?.call || !provider) {
    // 不读点数就没法判断按对没按对，而按反了会**取消**已加的天赋。
    // 宁可不做，也不做可能有害的操作。
    out.reason = "没有可用的 VLM，无法判断按对没按对，放弃（避免误撤销天赋）";
    await closePanel(page, def, core, { ctx, which: "talents", label: "关闭天赋" });
    return out;
  }

  // 读数框：注册表量过就用，没量过就让模型指（只为"圈地方"花一次调用）
  const askPointsBox = (!T.pointsBox && vlm?.call)
    ? () => findOn(page, core, ctx, "talentPoints", {})
    : null;
  let points = await readTalentPoints(vlm, provider, g.img, T.pointsBox, {
    locateBox: askPointsBox, votes: T.pointsVotes ?? 2,
    // **只对"开局读数"放宽一次单读**（见 readTalentPoints 里的注释）：
    // 开局点数是"这一轮能按几个"的上限，读错了最多多按/少按几个；
    // 而按完之后的确认读数错了会**误判成撤销**（真伤害），那边绝不放宽。
    fallbackSingle: true,
  });
  out.log.push(`开局天赋点 ${points}`);

  // ── 节点检测：**纯像素、零模型调用**，所以无论点数读没读出来都先跑一次 ──
  //   点数读出来了 → 它是"该按哪个"的候选集；
  //   点数没读出来 → 它是**唯一**能证明"面板到底开对没有"的证据（见函数末尾的自愈段）。
  //   ⚠️⚠️ 老代码把它写在 `points > 0` 分支**里面**，于是 `points == null` 时 `nodesSeen` 恒为 0
  //   —— 那是"**没测过**"，不是"没有节点"。两者混起来会让"既读不到点数、又没看到节点
  //   ⇒ 点错了按钮"这条判据**恒真**：每次读数抖动都会被冤枉成"按钮点错了"，`reportMiss`
  //   还会把**正确**的缓存坐标删掉（2026-09-22 线上实测：连续 5 轮读数抖动 → 连冤 5 次 +
  //   缓存被删 + 每轮白开一次面板、那几点一分没花）。
  // ⚠️ `let` 而不是 `const`：下面"长按之后重新截图"那几处会把它换掉（`img = g.img`）。
  //    写成 `const` 的后果不是"少一次更新"，而是**每次长按都抛 `Assignment to constant variable.`**
  //    → 整个天赋流程在第一次按压时结束、`allocated` 恒为 0 —— 而 `grab`/`nodeFill` 那些
  //    纯函数测试**照不到这一行**（2026-09-26 才发现：3 份线上日志的 `talents_fail` 全是这个错）。
  //    test-talents.mjs 末尾有一条按函数切正文的静态检查专门盯这类"跨行重新赋值"。
  let img = g.img;
  const askRegion = () => findOn(page, core, { ...ctx, img, b64: g.b64 }, "talentNodes", {});
  // 记下"一共看到几个可点节点"，否则日志里只有一句"没节点可点"，
  // 分不清是"树里真没有"还是"判据没抓到"——这两种情况的排查方向完全相反。
  const first = await nodesOf(img, def, state, askRegion);
  out.nodesHow = first.how;
  out.nodesSeen = first.items.length;
  // = **三档**（2026-09-21 定论，见 nodeFill）：locked（灰=锁定）/ fresh（暗彩=该按）/ invested（亮彩=已投资）。
  const stateN = (s) => first.items.filter((n) => n.state === s).length;
  const lockedN = first.how === "color" ? stateN("locked") : null;
  const freshN = first.how === "color" ? stateN("fresh") : null;
  const investedN = first.how === "color" ? stateN("invested") : null;
  out.nodesVivid = first.how === "color" ? freshN : null;   // 语义：**可投(暗彩)** 的个数（三档里的 fresh）
  out.nodesStates = first.how === "color" ? { locked: lockedN, fresh: freshN, invested: investedN } : null;
  out.log.push(`识别到候选节点 ${out.nodesSeen} 个（判据：${first.how}）`
    + (first.how === "color"
      ? `：锁定(灰) ${lockedN} 个、**可投(暗彩) ${freshN} 个**、已投资(亮彩) ${investedN} 个`
        + `（chroma <${T.nodeVividMin ?? 20} 锁定；≥${T.nodeVividMax ?? 80} 已投资）`
      : "")
    + `，待分配 ${points == null ? "?" : points} 点`);
  if (first.why) out.log.push(`节点区域说明：${first.why}`);

  if (points == null) {
    // 面板开着（`opened` 是像素判据给的），但点数读不出 → **不能按**：按完没法确认
    // 是"加了一点"还是"撤了一点"。但**按钮坐标是对的**，所以这里绝不记 miss。
    out.reason = "面板已打开但点数读不出（读数抖动），本轮不按";
  } else if (points <= 0) {
    out.reason = "没有可用天赋点";
  } else {
    const tried = new Set();
    const cap = T.maxAllocations ?? 12;
    const budget = points;

    let modelFallback = false;
    // 天赋树比视口高 → **跨屏扫描**（2026-09-30 补，用户确认天赋面板可用滚轮滑动列表）。
    //   · 面板本身不动（动的只是内容），所以面板框**整轮只定位一次**，翻屏全程复用同一框去滚。
    //   · 每翻一屏都**验证节点布局真的变了**才算数：没变 = 面板不滚 / 已滚到底 → 立刻停手，绝不空转。
    //   · 屏数上限（默认 3）：翻屏期间 bot 是停着的，不能无限翻。
    //   · 面板内滚轮 = 滑动列表（不是缩放），与局内语义相反；滚轮落点在面板内、用完移开避免悬停卡。
    let pageIdx = 0;
    const maxPages = T.maxTalentPages ?? 3;
    const scrollOn = opts.scroll !== false;
    const scrollWaitMs = T.scrollWaitMs ?? 650;
    const wheelDy = T.wheelDy ?? 600;
    const panelBox = detectTalentPanelBox(img, def);   // 红面板框，整轮只定位一次
    // 硬过滤：**只按 `fresh`（暗彩色）那一档**。三档各有各的理由：
    //   · invested（发亮彩色）：按下去**必然是撤销** → 绝不按（老代码就是把这个当"可点"，按出 283 次装回）；
    //   · locked（中性灰  : 前置天赋没点，按了**什么都不发生** → 也别浪费按压
    //     （全历史 914 次 `按了没反应` + 本轮实测 7 个灰节点按完 20 帧零变化）；
    //   · fresh（暗彩色）  : **唯一该按的一档** —— 全历史唯一一次"按完点数真下降 + 节点由暗变亮"就是它；
    //   · state == null   : 量不出来（说不准）→ 不在这条路上按，交给模型判据；
    //   · state undefined : 模型判据给的节点（没有 chroma 这一说）→ 保留，按模型的
    //     「可点亮/未锁定」语义去点，按完由 pressOutcome 的像素见证兜底。
    const pickFresh = (res) => res.items
      .filter((n) => !tried.has(nodeKey(n)) && (n.state === "fresh" || n.state === undefined))
      .sort((a, b) =>
        (a.state === b.state ? 0 : a.state === "fresh" ? -1 : 1) || a.y0 - b.y0 || a.x0 - b.x0);

    for (let i = 0; i < cap && out.allocated < budget; i++) {
      let again = await nodesOf(img, def, state, askRegion, { preferModel: modelFallback });
      let fresh = pickFresh(again);

      // 颜色判据的节点都试过了（或压根没抓到）→ 换成"模型圈区域"再找一遍。
      // **只切一次**，避免每轮循环都多问一次模型。
      if (!fresh.length && !modelFallback && first.how === "color") {
        modelFallback = true;
        state.region = null;          // 换了判据就得重新问一次区域
        out.log.push("颜色判据的节点都试过了 → 改用模型圈区域再找一遍可点节点");
        again = await nodesOf(img, def, state, askRegion, { preferModel: true });
        fresh = pickFresh(again);
        out.nodesHow = again.how;
        out.nodesSeen = again.items.length;
        out.log.push(`模型判据下重新识别到 ${out.nodesSeen} 个可点节点`);
      }
      if (!fresh.length) {
        // 本屏没有可投节点 → 滚轮**下滚一屏**再扫（天赋树比视口高，不滚就读不全、点数花不出去）。
        //   验证滚后节点布局**真的变了**（否则面板不滚 / 已滚到底）→ 停手，绝不空转。
        if (pageIdx >= maxPages || !scrollOn) {
          out.reason = "没有未试过的可点节点"; break;
        }
        const preSig = nodeSig(again.items);
        const simg = await scrollTalentDown(page, core, def, key, scrollWaitMs, wheelDy, panelBox, img);
        if (!simg) {
          out.log.push("滚轮对天赋面板无效（无法滚动）→ 停止扫描");
          out.reason = "没有未试过的可点节点"; break;
        }
        img = simg;
        // 翻屏后：模型圈的区域是屏幕绝对坐标、已失效 → 下次重新问；颜色判据仍是主角（屏幕相对框），
        // 所以把 modelFallback 也复位，让下一屏优先走颜色判据而不是沿用上屏的模型区域。
        state.region = null;
        modelFallback = false;
        const post = await nodesOf(img, def, state, askRegion, { preferModel: modelFallback });
        if (nodeSig(post.items) === preSig || post.items.length === 0) {
          out.log.push("滚轮下滚后节点布局未变化（面板不滚或已滚到底）→ 停止扫描");
          out.reason = "没有未试过的可点节点"; break;
        }
        out.log.push(`已下滚至第 ${pageIdx + 1} 屏，继续扫描可投节点（本屏 ${post.items.length} 个候选）`);
        pageIdx += 1;
        continue;   // 重新进循环，nodesOf 会扫新的一屏
      }

      // ---- 让模型在**安全候选集**里挑"最该投资的"（build-aware 决策）----
      // 玩家 2026-09-21 明确把这个决策交给模型（纯代码默认取"最上最左"，与培养目标无关）。
      // 边界：候选 `fresh` 已由纯代码过滤（只含"未投资 + 本轮没试过"），模型只能在安全集里挑
      //       —— 选错也只是挑了个次优的未投资节点，**不会撤销已有天赋**；
      //       模型答不出 / 给越界序号 → 退回 fresh[0]，绝不让这一步空转。
      let t = fresh[0];
      const pickBudget = T.maxPicks ?? 6;
      if (fresh.length > 1 && vlm?.call && provider && out.modelPicks < pickBudget) {
        const cp = await chooseTalentNode(vlm, provider, img, fresh.slice(0, 8), { goal });
        if (cp.pick) {
          out.modelPicks += 1;
          t = cp.pick;
          out.log.push(`模型在 ${Math.min(fresh.length, 8)} 个候选里挑了第 ${cp.index + 1} 个 (${t.cx},${t.cy})（培养目标：${goal || "均衡"}）`);
        } else {
          out.modelPickFails += 1;
          out.log.push(`模型没能选出候选（${cp.why || "答不出"}）→ 退回纯代码排序：取最上最左 (${t.cx},${t.cy})`);
        }
      }
      tried.add(nodeKey(t));
      const [fx, fy] = relOf(t, img);

      // 按压**前**这一格的状态。颜色判据已经量过（`t.state`）；模型判据没量过 ——
      // 就在这个坐标上现量一次（纯像素，不花 VLM 调用）：nodeFill 只需要坐标和填充色，
      // 不需要连通块判据先认出它是个节点。
      const beforeFill = t.state == null
        ? nodeFill(img, { cx: t.cx, cy: t.cy, w: t.w, h: t.h }, { vividMin: T.nodeVividMin, investedMax: T.nodeVividMax })
        : { state: t.state, vivid: t.vivid, chroma: t.chroma, invested: t.invested };
      // ⚠️ **按下去之前**的最后一道闸：量出来"已投资"（发亮）就绝不按。
      // 按已投资的节点必然是撤销（把玩家加好的天赋取消），没有任何好处 —— 跳过它，
      // tried 已记录，下一轮不会再选它。这道闸对模型判据同样有效。
      // 顺带也把"锁定"（中性灰）挡掉：按了什么都不发生，只是在浪费按压和挂机风险时间。
      const vmax = T.nodeVividMax ?? 80, vmin = T.nodeVividMin ?? 20;
      if (beforeFill.state === "invested") {
        out.log.push(`跳过节点 (${t.cx},${t.cy})：填充色显示它**已经投资过**（发亮，chroma=${beforeFill.chroma} ≥ ${vmax}），按下去只会撤销`);
        continue;
      }
      if (beforeFill.state === "locked") {
        out.log.push(`跳过节点 (${t.cx},${t.cy})：填充色显示它是**锁定的**（中性灰，chroma=${beforeFill.chroma} < ${vmin}），按了不会有事发生`);
        continue;
      }
      // ⚠️ 像素**量不出来**时（chroma 读不出）—— 这正是"该问模型"的时候（见 review.mjs 的文件头）：
      // 按错一次就是把玩家已经加好的天赋**撤销**，而颜色判据只覆盖到 4/16 个节点，
      // 「模型圈区域 + 像素找节点」那条路给的候选**事先没有任何状态判断**。
      // 花一次调用问模型"这格点过没有"，是这一整层里最划算的一笔。
      // ⚠️ 判"量不出来"要看 `state == null`（三档模型里的"不作判断"），不能看 `vivid`：
      //    `vivid` 现在只是 `state !== "locked"` 的兼容位（fresh 与 invested 都是 true）。
      const revBudget = T.maxReviews ?? 4;   // 复核预算：加在低频高风险处，不能变成每步都问
      if (beforeFill.state == null && out.modelReviews < revBudget) {
        const rv = await reviewNodeInvested(vlm, provider, img, t, { pixelInvested: null });
        if (rv.model != null) {
          out.modelReviews += 1;
          if (rv.invested === true) {
            out.modelOverruled += 1;
            out.log.push(`跳过节点 (${t.cx},${t.cy})：像素量不出状态，**模型复核说它已经投资过** → 不按（按下去只会撤销）`);
            continue;
          }
          out.log.push(`节点 (${t.cx},${t.cy}) 像素量不出状态，模型复核说它**还没投资过** → 按它`);
        } else {
          // 复核不到 ≠ 模型反对（见 review.mjs）：退回原行为（按），并如实记一句，便于排障
          out.log.push(`节点 (${t.cx},${t.cy}) 像素量不出状态，模型也没给出答案（超时/答不出）→ 按原计划按它`);
        }
      }

      const preW = img.width;
      out.pressed += 1;   // 真按下去了一次（与 noops 配对，dashboard 用"按压数 vs 空按数"判判据是否失效）
      await core.holdAt(page, fx, fy, T.holdMs ?? 900, "长按天赋");
      await wait(900);

      g = await grab(page, core, key, "talent-after");
      img = g.img;
      // 按压的**像素见证**（见 pressOutcome 的长注释）：回看**同一个坐标**这一格的填充色。
      // 分辨率变了就放弃（那样坐标对不上，量到的是别的东西）—— 返回 null 走旧判据，不会更糟。
      const afterFill = beforeFill.state != null && preW === img.width
        ? nodeFill(img, { cx: t.cx, cy: t.cy, w: t.w, h: t.h }, { vividMin: T.nodeVividMin, investedMax: T.nodeVividMax })
        : null;
      let pix = pressOutcome(beforeFill, afterFill);
      // 像素见证**说不准**时（坐标对不上 / chroma 读不出）再问一次模型：这一格现在是不是"已投资"了？
      // 用途与 pix === "invested" 完全一样 —— 点数上涨、但这一格确实变成了已投资，就**不该去装回**
      // （那是"反复升级取消"的放大器，见 pressOutcome 的长注释）。
      if (pix == null && out.modelReviews < (T.maxReviews ?? 4)) {
        const rv = await reviewNodeInvested(vlm, provider, img, t, { pixelInvested: null });
        if (rv.model != null) {
          out.modelReviews += 1;
          if (rv.invested === true) {
            pix = "invested";
            out.modelOverruled += 1;
            out.log.push(`像素见证说不出 (${t.cx},${t.cy}) 的状态 → **模型复核说它已变成已投资** → 判成功投资，不做装回`);
          } else {
            pix = "still-fresh";
          }
        }
      }
      // 面板还在不在：**只当"省一次调用"的提前优化，绝不当判据。**
      // 为什么不能当判据（2026-09-18 实测数字）：`def.talents.panel` 是**绝对像素**判据
      //   · 真天赋面板 955×421  → 红像素 37674  < 阈值 50000  → 被判"没开"（假阴性！）
      //   · 成就面板   1910×842 → 红像素 65338  ≥ 阈值 50000  → 被判"已开"（假阳性）
      // 而且同一台机器上并存两种截图分辨率（DPR 1 的 955×421 与 DPR 2 的 1910×842），
      // 绝对像素阈值在两种分辨率下会直接翻面 —— `panel.box` / `minPx` 是这份注册表里
      // **唯一**与分辨率相关的数据，其余坐标都是 0..1 的比例。
      // 真判据是**紧接着那次点数读取**：面板真关了必然读不到 → 下一行已经处理了。
      // 原来这里直接 `break`，后果是"面板明明开着、节点也找到了，却在长按之后被判成
      // 意外关闭" → **天赋点一个都花不出去**（整轮 allocated:0 的直接原因之一）。
      const openNow = await panelOpen(vlm, provider, img, def, "talentNodes", { b64: g.b64, pixelOnly: first.how === "color" });
      if (!openNow.open) {
        out.log.push(`提示：像素判据说面板已关闭（${openNow.how}${openNow.n != null ? `，n=${openNow.n}` : ""}）—— 该判据已知不可靠，以点数读取为准`);
      }

      let next = await readTalentPoints(vlm, provider, img, T.pointsBox, { locateBox: askPointsBox });
      if (next == null) { out.reason = "读不到天赋点，收手"; break; }
      // 数字刷新可能比截图慢一拍：先按"没变化"处理一次是不够的，
      // 再等一会儿补读一次，避免把"按成功了但没读到"误判成"这个节点没用"。
      if (next === points) {
        await wait(700);
        const retry = await grab(page, core, key, "talent-retry");
        img = retry.img;
        const againPts = await readTalentPoints(vlm, provider, img, T.pointsBox, { locateBox: askPointsBox });
        if (againPts != null) next = againPts;
      }

      const verdict = judgeTalentPress(points, next);
      const pointsBefore = points;
      if (verdict === "allocated") {
        const drop = pointsBefore - next;
        // ⚠️ **一次按压不可能掉很多点**，而"掉得多 + 像素说这一格没变"= 读数塌了，不是真花了点。
        // 实测（daemon-1790003257，旧判据下）：`开局天赋点 23` → 按一下读到 0 → 记为 `分配 +23`，
        // 而**同一行的像素见证明说该格仍是未投资**。后果是本轮天赋步骤立刻以"天赋点已用完"收场，
        // 剩下的点这一轮就没机会花了（点数只在开局读一次，之后只在按压后读）。
        // 判据必须是**两个条件同时成立**：只在"像素看不到任何变化"时才怀疑读数 ——
        // 真投进去了那格会由灰变彩，pix 会是 invested，那时掉多少都认。
        if (pix === "still-fresh" && drop > 2) {
          out.misreads += 1;
          out.log.push(`点数从 ${pointsBefore} 塌到 ${next}（一按掉 ${drop} 点），但像素见证该格**毫无变化**`
            + ` → 判为读数误读，不计入分配、本轮沿用 ${pointsBefore} 点`);
          continue;
        }
        out.allocated += drop;
        points = next;
        // ⚠️ 这里必须打**真实差值**。旧代码写的是 `分配 +${1}`（字面量 1），于是
        // "开局 13 点、按一下变成 10 点"（差 3）在日志里也记成 `+1` —— 正是这行误导性日志
        // 让"点数读数在抖"这个关键线索一直没被发现。别改回去。
        out.log.push(`分配 +${drop} -> 剩余 ${points} 点`
          + (pix === "invested" ? "｜像素见证：该格已由可投(暗彩)变成已投资(亮彩)"
            : pix === "still-fresh" ? "｜像素见证：该格看上去仍是可投(暗彩)（点数下降可能来自别处）" : ""));
        if (points === 0) { out.reason = "天赋点已用完"; break; }
      } else if (verdict === "revoked") {
        // 点数变多了 —— 按理会是"按到了已分配的节点，把玩家自己加好的天赋取消了"。
        //
        // ⚠️ **但"点数变多"根本不能证明这件事**（2026-09-19 实测把这条钉死）：
        // 把本轮 6 张真截图的「N 天赋点」框逐张裁出来核对（/tmp/pointsbox-montage.png）——
        // `10 / 11 / 17 / 13 / 15 / 15`：**数字清晰可读、模型也读对了**，是点数**真的在涨**。
        // 上涨的来源至少有三种：**升级会发天赋点**、撤销会退点、读数抖动。
        // 旧逻辑把每一次上涨都当作撤销，再花最多 3 次长按去"装回"，而那 3 次长按本身又在花点/撤销
        // —— 这就是玩家说的「点天赋的逻辑不对，总是在反复升级取消」。
        // 实测代价：一轮 1000 秒里 7 次天赋事件，allocated 报 20 / 15 / 17 / 18 / 2 / 20 / 20，
        // 而每一轮手里最多只有 13 个点 —— 这些数字物理上不可能，全是这条错判的产物。
        //
        // 所以顺序改成：① 先看**像素见证**（不花 VLM 调用，也不会因为数字在跳而说谎）；② 说不准才用点数复读。
        if (pix === "invested") {
          // 刚才那一格从"可投(暗彩)"变成了"已投资(亮彩)" —— 这一下**投进去了**，上涨另有原因。
          out.allocated += 1;
          out.pixVeto += 1;
          out.log.push(`点数上涨（${pointsBefore} → ${next}）但像素见证该格已由可投(暗彩)变成已投资(亮彩)`
            + ` → 判为成功投资（上涨另有原因：升级发点/读数抖动），**不做装回**`);
          continue;
        }
        const baseline = points;
        if (pix === "reverted") {
          // 像素独立确认了这一格真的从"已投资(亮彩)"变回"可投(暗彩)" —— 比点数更硬的证据，不必再花 VLM 复读。
          out.log.push(`像素见证：该格已由已投资(亮彩)变回可投(暗彩)（确认是撤销）→ 装回`);
        } else {
          // ⚠️ **动手之前必须先复读确认**（这是"反复升级取消"的另一个放大器）：
          // 同一轮实测读数会抖：开局 13 → 10 → 12 → **17** → 12 → 10（17 比开局还高）；
          // 还有一次单按 0 → 15。一次误读被判成"撤销"后，旧代码会花最多 3 次长按去"装回"，
          // 而每次复读的又是同样会抖的点数 —— 日志里留下成片的
          // `该节点是已分配的，已撤回并装回（剩余 10 点）`，连着四条读数一模一样，
          // 说明**什么都没发生过**。四轮统计 revoked/allocated ≈ 26%，runs 里堆了 1714 张 `talent-revoke` 截图。
          //
          // 复读的判据很简单：真撤销了点数会稳定停在高位（复读必然仍然 > baseline）；
          // 只是读错了，复读就会回到原值。读错 → 不按键、不计数、跳过这个节点。
          await wait(250);
          const chk = await grab(page, core, key, "talent-verify");
          img = chk.img;
          const confirm = await readTalentPoints(vlm, provider, chk.img, T.pointsBox, { locateBox: askPointsBox });
          if (confirm == null || confirm <= baseline) {
            out.misreads += 1;
            out.log.push(`点数跳升未被复读确认（${baseline} → 复读 ${confirm ?? "读不到"}），判为误读，不按键（节点 (${t.cx},${t.cy})）`);
            continue;
          }
          points = confirm;
        }
        // 确认了才走"装回"：按一下、读一次点数，确认点数回到撤销前的值才算装回；最多试 3 次，
        // 还回不去就**停手**并如实上报，不做更多可能破坏的操作。
        let restored = false;
        for (let k = 0; k < 3 && !restored; k++) {
          await core.holdAt(page, fx, fy, T.holdMs ?? 900, "长按撤销");
          await wait(700);
          const back = await grab(page, core, key, "talent-revoke");
          img = back.img;
          const after = await readTalentPoints(vlm, provider, back.img, T.pointsBox, { locateBox: askPointsBox });
          if (after == null) {
            // 读不到不能算失败，否则会因为"读不到"而反复长按，反而更危险。
            points = baseline;
            restored = true;
            out.log.push("装回后读不到点数，按原值记账");
            break;
          }
          points = after;
          if (after <= baseline) restored = true;
        }
        out.revoked += 1;
        if (restored) {
          out.log.push(`该节点是已分配的，已撤回并装回（剩余 ${points} 点）`);
        } else {
          // 装回没确认成功：这一格本身可能已经被撤销过一次，不能再碰（tried 已记录，
          // 外层 pickFresh 会自动跳过它）。但**绝不能因为这一格搞不定，就把剩下的天赋点全部作废** ——
          // 实测旧逻辑在这里 break，导致每轮 ~15/18 点永久没花出去，角色长期"半吊子天赋"，
          // 这正是玩家觉得"角色不是最优"的真凶之一。
          // 正确做法：跳过这一格，转去试别的节点；颜色判据的节点都试完后会自动切到
          // 「模型圈区域」那条路，专门找「可点亮/未锁定」的节点，正好避开已经分配过的。
          out.log.push(`⚠ 节点 (${t.cx},${t.cy}) 装回未确认（点数仍为 ${points}，撤销前 ${baseline}），跳过该节点，继续尝试其他节点`);
          continue;
        }
      } else {
        // 真按了、但点数没动。计入 noops —— dashboard 用它判"有可投节点却怎么按都不生效"。
        // ⚠️ 为什么要单独计数而不看 `allocated`：`allocated` 会被**读数塌陷误读**抬高
        //    （实测旧日志里一轮 12 个天赋事件里有 3 次记了 `allocated:23`，可实际 0 点花出去），
        //    于是"没花出去"这件事在账面上被掩盖了。noops 是**逐次按压**的事实，不会撒谎。
        out.noops += 1;
        out.log.push(`节点 (${t.cx},${t.cy}) 按了没反应，跳过`);
      }
    }
    if (out.reason === "skipped") out.reason = "done";
    // 一个都没分出去的时候，把"看到几个节点、还剩几点"补进原因里：
    // 下次看日志能一眼分清是"树上真没得点"还是"找节点/长按没生效"。
    if (out.allocated === 0) {
      out.reason += `（识别到 ${out.nodesSeen} 个候选节点[${out.nodesHow}]`
        + (out.nodesStates
          ? `：锁定(灰) ${out.nodesStates.locked}、**可投(暗彩) ${out.nodesStates.fresh}**、已投资(亮彩) ${out.nodesStates.invested}`
          : "")
        + `，剩 ${points} 点未分配）`;
    }
    // 误读次数要单独冒出来：它是"点数读数不可靠"的直接指标，
    // >0 就说明这一轮有若干次按键被正确地拦住了（而不是白等 45 秒那种沉默的浪费）。
    if (out.misreads > 0) out.reason += ` ｜拦下 ${out.misreads} 次点数误读`;
    // 按压产出比：`按了 N 次、其中 M 次毫无反应`。这是**唯一不会被读数误读掩盖**的指标 ——
    // 有可投节点却按了没反应，说明判据/坐标/点数有真问题（而不是"树上没得点"）。
    if (out.pressed > 0) out.reason += ` ｜按压 ${out.pressed} 次、其中 ${out.noops} 次毫无反应`;
    // 像素见证拦下多少次"假撤销"：这是本轮修复的直接指标（见 pressOutcome 的长注释）。
    // 每拦下 1 次，就等于少了一次"白按 3 下 + 3 次多余读数"。
    if (out.pixVeto > 0) out.reason += ` ｜像素见证拦下 ${out.pixVeto} 次假撤销`;
    // 模型复核的参与度与战果 —— 这一层唯一该看的 KPI（见 review.mjs 的文件头）。
    // `复核 N 次`衡量"模型被用起来没有"，`其中推翻像素 M 次`衡量"它到底有没有用"。
    if (out.modelReviews > 0) {
      out.reason += ` ｜模型复核 ${out.modelReviews} 次（推翻像素结论 ${out.modelOverruled} 次）`;
    }
  }

  // ── 自愈：判成"面板已打开"，但**节点判据确实跑过、且一个节点都没抓到**，点数也读不出来 ──
  // 真面板一定有点数框 + 若干圆饼节点，所以"判据跑过了还是两样都没有"时，"开对了"几乎不成立。
  // 真机踩到（2026-09-18）：`ui-cache.json` 把「天赋按钮」学成了「成就」奖杯
  // （坐标 0.0455,0.038 == ui.topRow.成就），点开的是**成就面板**；成就面板也是红色，
  // 于是 `panelOpen` 的红像素判据被骗过（`how:"pixel"`），一路走到"关闭天赋"时又点到
  // 「商店」被禁区拦下 → 每 30 秒 `talents_fail` 一次，吃掉 42% 的步数。
  // 这里记一次 miss，连着两次就把那条缓存丢掉，下一轮改用注册表提示/模型重找。
  //
  // ⚠️⚠️ 条件里的 **`out.nodesHow != null`（判据跑过）不可省**：`nodesSeen === 0` 有歧义 ——
  //   "判据跑了但树上一个圆饼都没有" 与 "压根没测" 都会是 0。少了它，这条判据就退化成
  //   `opened && points == null`，**每次读数抖动都会冤枉一次按钮**、把正确的缓存坐标删掉
  //   （2026-09-22 线上实测：5 轮读数抖动 → 连冤 5 次）。
  //   口径：**证据不足时宁可不删** —— 误删一条正确坐标的代价是每轮退化成 hint/模型重找；
  //   而漏删一条错坐标，下一轮这条判据还会再问它一次（每轮都跑，不会漏掉）。
  if (out.opened && out.allocated === 0 && out.nodesHow != null && (out.nodesSeen || 0) === 0 && points == null) {
    out.log.push("⚠ 判成已打开，但节点判据跑过仍一个节点都没有、点数也读不到 → 判定为「点错了按钮」，记一次 miss");
    await reportMiss(ctx, "talentButton");
  }

  await closePanel(page, def, core, { ctx, vlm, provider, which: "talents", label: "关闭天赋" });
  // 把**还剩几点**回给调用方：这是 daemon 决定"多久之后再来一次"的唯一依据。
  //   剩 >0  = 这次没花完（多半是撞到已分配节点中途停手）→ 该尽快再试；
  //   剩 =0  = 确实没有了 → 没必要频繁开面板（开面板 = 站着不动，是最脆的时候）。
  // 读不到点数（面板没开/没 VLM）时是 null，调用方按"不知道"处理，走常规间隔。
  out.points = typeof points === "number" ? points : null;
  return out;
}

// ---------------------------------------------------------------- 背包 / 卡组

/**
 * 读背包里可见的花瓣格子（只看得到屏幕上那一屏，不翻页）。
 *
 * 打开背包的按钮、以及"花瓣格子在哪儿"都由模型描述 + 像素定位，
 * 所以**注册表里没量过背包坐标的游戏也能用**。
 *
 * @param opts.maxScan 最多读几格（模型圈区域时用）
 * @param opts.ctx     复用外部 context（共享缓存）；不传就自己建一个
 */
/**
 * 天赋流程**整段抛异常**时的退避（纯函数，有单测）。
 *
 * 和 `planTalentRetry` 是**两件事**，别混：
 *   · `planTalentRetry` 管的是"面板开对了、但点数没花完"——那时该**更快**再试（30 秒档）；
 *   · 这里管的是"流程本身挂了"（例如缓存被污染，点到了禁区被判定位错误）——
 *     再试也没有用，必须**退避**。
 *
 * 真机踩到（2026-09-18）：缓存把「天赋按钮」学成「成就」奖杯后，这里每 30 秒撞一次、
 * 一轮撞了 56 次，吃掉整轮 **42%** 的步数而毫无产出。指数退避 → 60s/120s/180s 封顶。
 *
 * @param streak 连续失败次数（从 1 开始）
 * @param busyMs 第一次退避（默认 30 秒）
 * @param idleMs 封顶值（默认 3 分钟；同时也是"确认 0 点"的那档，量级与之对齐）
 */
export function talentFailBackoffMs(streak, { busyMs = 30000, idleMs = 180000 } = {}) {
  const n = Math.max(1, Math.floor(Number(streak) || 1));
  const cap = Math.max(Number(busyMs) || 0, Number(idleMs) || 0);
  return Math.min((Number(busyMs) || 0) * 2 ** (n - 1), cap);
}

/** "背包/物品栏"这一类按钮在注册表里可能的叫法（小写比较）。 */
const BAG_KEYS = new Set([
  "bag", "bags", "backpack", "inventory", "items", "item", "equip", "equipment",
  "背包", "物品", "物品栏", "包裹", "行囊", "装备", "背包按钮",
]);

/**
 * 找"打开背包"按钮的坐标 —— **键名绝不能写死**。
 *
 * 早先这里写的是 `def.ui.actionBar.背包`，等于把这个插件焊死在"中文 + florr 这一套命名"上：
 * 换个游戏、或者注册表里换个叫法（bag / inventory / 物品…），这一行就悄悄失效，
 * 表现为"背包永远打不开"，而且很难想到是键名对不上。
 *
 * 取坐标的优先级（从最直白到最兜底）：
 *   ① def.backpack.openAt  —— 最推荐，新游戏只要量这一个点
 *   ② def.ui.actionBar 里名字像"背包"的那一项（bag/backpack/inventory/背包…都认）
 *   ③ 都没有 → 返回 null，交给调用方用模型定位（uiTargets.backpackButton）
 */
export function bagOpenCoord(def) {
  const explicit = def?.backpack?.openAt;
  if (Array.isArray(explicit) && explicit.length >= 2
      && typeof explicit[0] === "number" && typeof explicit[1] === "number") return explicit;

  const bar = def?.ui?.actionBar;
  if (bar && typeof bar === "object") {
    for (const [k, v] of Object.entries(bar)) {
      if (!Array.isArray(v) || v.length < 2) continue;
      if (typeof v[0] !== "number" || typeof v[1] !== "number") continue;
      if (BAG_KEYS.has(String(k).trim().toLowerCase())) return v;
    }
  }
  return null;
}

/**
 * **绝对不许点**的 UI 名字（小写比较）——玩家明令禁止，点错一次就是事故。
 *
 * florr.io 左上角那排里，「退出」直接回主菜单、「商店」弹出氪金面板，
 * 两种都是"点了就必须人工救场"。以前全靠"模型应该不会指到那儿"，
 * 而模型是会指错的，所以这里做成**坐标级禁区**（见 installUiClickGuard）。
 *
 * 语言无关：shop/store/quit/exit/leave + 商店/退出 都认。
 * 换应用可以用 `def.ui.noClick` 追加（或者整个替换名单）。
 */
const NO_CLICK_KEYS = new Set([
  "shop", "store", "market", "quit", "exit", "leave", "logout",
  "商店", "商城", "市集", "退出", "离开", "登出",
]);

/**
 * 收集 def.ui 里所有"禁止点击"的坐标（各分组都扫一遍，键名不写死语言）。
 * @returns [{ name, at:[fx,fy], tol:[dx,dy] }]
 */
export function noClickZones(def) {
  const ui = def?.ui;
  if (!ui || typeof ui !== "object") return [];
  const tol = Array.isArray(def?.ui?.noClickTol) ? def.ui.noClickTol : [0.035, 0.05];
  const extra = new Set((def?.ui?.noClickNames || []).map((s) => String(s).trim().toLowerCase()));
  const zones = [];
  for (const [group, entries] of Object.entries(ui)) {
    if (!entries || typeof entries !== "object" || Array.isArray(entries)) continue;
    if (String(group).startsWith("$")) continue;
    for (const [k, v] of Object.entries(entries)) {
      if (!Array.isArray(v) || v.length < 2) continue;
      if (typeof v[0] !== "number" || typeof v[1] !== "number") continue;
      const key = String(k).trim().toLowerCase();
      if (key.startsWith("$")) continue;
      if (!NO_CLICK_KEYS.has(key) && !extra.has(key)) continue;
      zones.push({ name: String(k), at: v, tol, group: String(group) });
    }
  }
  return zones;
}

/**
 * 把禁区装到 core 上。之后**所有** `core.clickAt` 都会先过这一关；
 * 命中就抛 `blocked` 错误（失败如上所述优于静默成功）。
 *
 * @returns 装了几个禁区（0 表示注册表里没有这类项，那就没护栏，得留意）
 */
/**
 * 天赋面板打开后，按这次的结果决定"多久之后再试一次"。
 *
 * 这是 daemon 里那段排期逻辑的**纯函数版本**（抽出来好测）：
 *   - 还有点数没花完（实测最常见的"按到已分配节点→停手"）→ 短间隔 busy，尽快补一次
 *   - 确认 0 点、且这期间没升过级 → 拉长 idle（没货源，不必常开面板）
 *   - 确认 0 点、中间升过级 → 常规（升级会重新触发，但稳妥起见不拉太长）
 *   - 读不到点数 → 常规
 *   - busy 连着没花完达到上限 → 熔断，退回常规（别把人钉在原地反复开面板）
 *
 * @param r   allocateTalents 的返回值（看 r.opened 与 r.points）
 * @param ctx { everyMs, idleMs, busyMs, busyCap, lastLevelUpAt, lastTalentZeroAt, busyStreak }
 * @returns  { waitMs, hint, busyStreak }  —— daemon 据此 `lastTalentAt = now - everyMs + waitMs`
 */
export function planTalentRetry(r, ctx) {
  const {
    everyMs = 60000, idleMs = 180000, busyMs = 30000, busyCap = 3,
    lastLevelUpAt = null, lastTalentZeroAt = 0, busyStreak = 0,
  } = ctx || {};
  if (!r || !r.opened) {
    return { waitMs: everyMs, hint: "面板没打开", busyStreak };
  }
  const left = typeof r.points === "number" ? r.points : null;
  if (left != null && left > 0 && busyStreak < busyCap) {
    return { waitMs: busyMs, hint: `还有 ${left} 点没花完`, busyStreak: busyStreak + 1 };
  }
  if (left !== null && left <= 0) {
    const idle = lastLevelUpAt == null || lastLevelUpAt <= lastTalentZeroAt;
    return {
      waitMs: idle ? idleMs : everyMs,
      hint: idle ? "确认 0 点且未升级" : "确认 0 点（中间升过级，按常规间隔）",
      busyStreak: 0,
    };
  }
  if (left != null && left > 0) {
    return { waitMs: everyMs, hint: `连续 ${busyStreak} 次没花完，退回常规间隔`, busyStreak };
  }
  return { waitMs: everyMs, hint: "读不到点数", busyStreak: 0 };
}

/**
 * 把禁区装到 core 上。之后**所有** `core.clickAt` 都会先过这一关；
 * 命中就抛 `blocked` 错误（失败如上所述优于静默成功）。
 *
 * @returns 装了几个禁区（0 表示注册表里没有这类项，那就没护栏，得留意）
 */
export function installUiClickGuard(core, def) {
  const zones = noClickZones(def);
  if (!core?.setClickGuard) return 0;
  core.setClickGuard((fx, fy) => {
    if (!Number.isFinite(fx) || !Number.isFinite(fy)) return null;
    for (const z of zones) {
      if (Math.abs(fx - z.at[0]) <= z.tol[0] && Math.abs(fy - z.at[1]) <= z.tol[1]) {
        return `禁止点「${z.group}.${z.name}」（玩家指定不许碰）`;
      }
    }
    return null;
  });
  return zones.length;
}

export async function readBackpack(page, def, core, opts = {}) {
  const B = def?.backpack || {};
  const key = opts.key || "game";
  const ctx = opts.ctx || makeContext({ def, key, vlm: opts.vlm, provider: opts.provider, cachePath: opts.cachePath });
  const maxScan = opts.maxScan ?? def?.loadout?.maxScan ?? 12;

  // 「点开 → 验开 → 没开就补一次」。
  // 为什么要验：实测点击会**静默失效** —— 页面刚回来、画布还没拿到焦点时，click 落在按钮上、
  // 游戏却没反应。失败形态很隐蔽：opened=true + 0 格，上层会当成"背包里没卡"，配装白跑一轮且不报错。
  // 判据优先用注册表像素（def.backpack.panel），便宜且稳；没配判据的游戏保持原样（不额外问模型）。
  const hasPred = !!(def?.backpack?.panel?.color && def?.backpack?.panel?.box);
  // 注册表里量过的"打开背包"坐���是确定性的，优先用它直接点，
  // 不依赖模型找按钮（模型找按钮是实测最容易静默失效的一环）。
  const bagCoord = bagOpenCoord(def);
  let opener = null, g = null, r = null, panelSeen = false, petalSlots = [];
  // 「像素提议 + 模型复核」的账（见 review.mjs 的文件头）：复核几次、推翻了像素几次。
  // 这两个数会带出去给上层写进日志 —— 模型到底有没有被用起来、有没有用，必须看得见。
  let modelReviews = 0, modelOverruled = 0;
  const reviewLog = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    // 面板已经开了就别再点：florr 的背包按钮是 toggle，再点一下反而关掉。
    // 先用像素判据确认一次状态（没配判据的游戏跳过这步，按"没开"处理）。
    let needClick = true;
    if (hasPred) {
      try {
        const pre = await core.shot(page, key, "bp-pre");
        const preImg = decodePng(await (await import("node:fs/promises")).readFile(pre.screenshot));
        const po = await panelOpen(opts.vlm, opts.provider, preImg, def, "bagSlots", { pixelOnly: true });
        needClick = !po.open;
      } catch { /* 判据失败就当没开，照常点 */ }
    }
    if (needClick) {
      // 两条路轮换：坐标快而确定，模型慢但能适应"按钮被挤走/界面变了一下"。
      // 只认一条路的话，遇到死亡结算页之类的临时状态就整轮打不开（实测踩过）。
      const useCoord = bagCoord && attempt !== 1;
      if (useCoord) {
        // 走 core.clickAt 而不是裸 page.mouse.click —— 前者会先过**点击禁区**
        // （详见 installUiClickGuard）。绕过它就等于给"点进商店"留了一扇后门。
        await core.clickAt(page, bagCoord[0], bagCoord[1], "打开背包");
        opener = { ok: true, source: "actionBarCoord" };
      } else {
        // 按钮、面板文案都不再依赖 def.backpack —— 新游戏给一句描述就够了
        opener = await clickTarget(page, core, ctx, "backpackButton", { label: "打开背包" });
      }
    } else {
      opener = { ok: true, source: "alreadyOpen" };
    }
    await page.waitForTimeout(B.openWaitMs ?? 1200);

    g = await grab(page, core, key, attempt ? "backpack-retry" : "backpack");
    // 主路径：纯像素找花瓣块（不依赖模型，稳，解决 bagSlots 偶发返 0）。
    // 兜底：像素一颗都没找到时再让模型认一次（模型偶尔能补回像素漏的）。
    petalSlots = detectPetalSlots(g.img, def);
    let rWhy = null;
    if (petalSlots.length === 0) {
      const shotCtx = { ...ctx, img: g.img, b64: g.b64 };
      const mr = await findOn(page, core, shotCtx, "bagSlots", { count: maxScan });
      if (mr?.itemsPixel?.length) {
        petalSlots = mr.itemsPixel.map((t) => {
          const [cx, cy] = refineToPetal(g.img, t.cx, t.cy, 42);
          return { cx, cy };
        });
        rWhy = mr.why;
      }
    }
    // r 是循环外声明的 let（见上方 opener/g/r/panelSeen），这里直接赋值，循环体结束后仍可见
    r = { ok: petalSlots.length > 0, why: rWhy, source: "pixels" };
    let panelN = null;
    if (hasPred) {
      const po = await panelOpen(opts.vlm, opts.provider, g.img, def, "bagSlots", { pixelOnly: true });
      panelSeen = po.open;
      panelN = po.n ?? null;
    } else {
      panelSeen = r.ok;   // 没判据时只能以"有没有格子"为准
    }
    // ⚠️ 判据齐全时，**"有格子"还不够，面板也必须真被认成开着** —— 两个条件都要。
    // 反例（2026-09-18 实测）：站在海边，海水颜色骗过了面板判据（tol 太松，见 games.json
    // 的 $tolWhy），于是 readBackpack 跳过"点开背包"这一步，直接在一张**普通对局画面**上
    // 找花瓣格，找到 1 个假格子（叶子图标）→ 配装得出"无需改动"。整条链**完全不报错**，
    // 表现为"装备一直不是最优解"。
    // 这里要求两者一致：不一致就继续重试（needClick 会先看面板状态，已经开着不会再点一下关掉）。
    // 宁可三试之后如实报"背包没打开"，也不要拿着假清单往下走 —— 沉默的错答案比响亮的失败贵得多。
    if (hasPred && r.ok && !panelSeen) {
      // ⚠️ 这里正是**像素判据自己出过事**的地方：站在海边时海水颜色骗过了逐通道比色
      // （`def.backpack.panel.tol` 太松），判据说"没开"，而那些格子其实是真的 → 上层据此
      // 得出"无需改动"，**整条链不报错**，表现为"装备一直不是最优解"。
      //
      // 所以**丢弃之前先让模型看一眼裁剪图**（review.mjs 的 reviewPanelOpen）：
      // 玩家口径是"冲突时以模型为准"。代价只在这两条判据冲突时才发生，
      // 而装备每轮才跑 1~2 次 —— 加在这里几乎不影响主循环步频（14.4s/步由模型耗时决定）。
      const pbox = def?.backpack?.panel?.box || null;
      const rv = await reviewPanelOpen(opts.vlm, opts.provider, g.img, pbox, {
        pixelOpen: panelSeen,
        label: "背包/卡组面板",
        extra: "注意：面板是红色的，里面有标题和许多一格格的卡牌格子；海面、草地、怪物、血条都不算。",
      });
      if (rv.model != null) {
        modelReviews += 1;
        if (rv.overruled) modelOverruled += 1;
      }
      reviewLog.push(`面板判据与格子检测冲突（判据说没开 n=${panelN}，却检测到 ${petalSlots.length} 个格子）`
        + ` → 模型复核说「${rv.model == null ? "答不出" : rv.model ? "开着" : "关着"}」`
        + ` → ${rv.open ? "以模型为准：保留这些格子" : "维持像素结论：丢弃这批格子"}`);      if (!rv.open) {
        r = { ok: false, why: `在非背包画面上误检到 ${petalSlots.length} 个"花瓣格"（面板判据说没开：n=${panelN}；模型复核也说是关着）`, source: "pixels" };
        petalSlots = [];
      }
    }
    // ⚠️ **必须"有格子"才算成功** —— 面板开了但一格都没检测到是**偶发**的
    // （实测：面板刚弹出还在铺/这一帧正好是空屏），此时若就此罢手，上层会拿到
    // opened=true + 0 格，表现成"背包里没卡"，整轮配装白跑且不报错。
    // 所以这里以 r.ok（有没有格子）为准，而不是 panelSeen（面板开没开）。
    // 重试是安全的：上面 needClick 会先看面板状态，已经开了就不会再点一下把它关掉。
    if (r.ok || !opener.ok) break;
    // 面板没开/还没识别到格子 → 多半是点击没落到画布上，或者展开动画还没完。
    // 先截一帧把焦点拿回来、多等一会儿，再补一次。
    await core.shot(page, key, "backpack-focus").catch(() => {});
    await page.waitForTimeout(600);
  }

  if (!r?.ok) {
    return {
      opened: !!panelSeen, shot: g.path, slots: [], how: null,
      reason: !opener.ok ? `没找到打开背包的按钮（${opener.why}）`
        : panelSeen ? `没识别到花瓣格子（${r.why}）`
          : "背包没打开（点击没生效，重试一次仍未开）",
      openSource: opener.source,
      modelReviews, modelOverruled, reviewLog,
    };
  }
  return {
    opened: true,
    shot: g.path,
    how: "pixels",
    region: null,
    openSource: opener.source,
    // 像素找出的就是花瓣质心（已经在花瓣上，不用再 refine），截到 maxScan 为止。
    slots: petalSlots.slice(0, maxScan).map((t) => ({
      cx: t.cx, cy: t.cy, rel: [t.cx / g.img.width, t.cy / g.img.height],
    })),
    modelReviews, modelOverruled, reviewLog,
  };
}

/**
 * 把"格子中心"收敛到"格子里的花瓣图标质心"。
 * 模型识别的是绿色方块（背景），花瓣图标常常偏在方块一角；直接按方块中心按下去会按空、
 * 导致"拿起失败、拖拽静默失败"。做法：取该窗口里出现最多的颜色当背景，
 * 把明显偏离背景的像素（=花瓣主体/描边）求质心，作为真正的花瓣位置。
 * 空格子（整片都是背景色）找不到偏离像素 → 退回原中心（交给上层按"拿不起"处理）。
 */
function refineToPetal(img, cx, cy, half = 42) {
  const x0 = Math.max(0, Math.floor(cx - half)), x1 = Math.min(img.width, Math.ceil(cx + half));
  const y0 = Math.max(0, Math.floor(cy - half)), y1 = Math.min(img.height, Math.ceil(cy + half));
  const { data, width } = img;
  if (x1 <= x0 || y1 <= y0) return [cx, cy];
  // 背景 = 窗口内出现最多的量化颜色
  const hist = Object.create(null);
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      const key = (data[i] >> 4) + "," + (data[i + 1] >> 4) + "," + (data[i + 2] >> 4);
      hist[key] = (hist[key] || 0) + 1;
    }
  }
  let bgKey = null, bgN = 0;
  for (const k in hist) if (hist[k] > bgN) { bgN = hist[k]; bgKey = k; }
  if (!bgKey) return [cx, cy];
  const [br, bg, bb] = bgKey.split(",").map((v) => Number(v) * 16);
  // 偏离背景最多的像素质心 = 花瓣
  let sx = 0, sy = 0, n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      const d = Math.abs(data[i] - br) + Math.abs(data[i + 1] - bg) + Math.abs(data[i + 2] - bb);
      if (d > 70) { sx += x; sy += y; n++; }
    }
  }
  if (!n) return [cx, cy];
  return [sx / n, sy / n];
}

/**
 * 纯像素找背包里的"花瓣格子"——**不依赖模型**，解决 model-based bagSlots 检测偶发返 0 的问题。
 *
 * 思路：florr 背包面板是**连续绿底**（格子底色 rgb≈64,144,80），花瓣是上面一颗颗孤立的亮/暗色块。
 * 所以不能靠"找绿色方块"（整片绿会糊成一个连通块），而该**排除绿底+蓝面板、剩下的连通块就是花瓣**。
 * 每个花瓣块质心 = 真正的花瓣位置（直接能按，不需要再 refine）。
 *
 * @returns [{ cx, cy }] 按 (y,x) 排序的花瓣质心（全图像素坐标）
 */
export function detectPetalSlots(img, def) {
  const PB = def?.backpack?.panel;
  // 检测阈值**全部可配**（def.backpack.petalDetect）：这套数字是按 florr 的花瓣大小量出来的，
  // 换个游戏/别的分辨率就要重标；写死在代码里等于逼着别人改源码。默认值 = florr 实测值。
  const PD = def?.backpack?.petalDetect || {};
  const box = PB?.box || [0, 0, img.width, img.height];
  const blue = PB?.color || PD.fallbackPanelColor || [96, 144, 208];
  const minW = PD.minW ?? 38, maxW = PD.maxW ?? 95;
  const minArea = PD.minArea ?? 500, maxArea = PD.maxArea ?? 9000;
  // 单个连通块小于这个面积就当噪点（文字碎笔画之类）
  const minBlob = PD.minBlob ?? 120;
  const [bx0, by0, bx1, by1] = box;
  const X1 = Math.min(bx1, img.width), Y1 = Math.min(by1, img.height);

  // 1) 推导"格子底色"：面板里出现最多的非蓝颜色（量化后）
  const hist = new Map();
  for (let y = by0; y < Y1; y += 2) {
    for (let x = bx0; x < X1; x += 2) {
      const c = rgbAt(img, x, y);
      if (!c) continue;
      const db = Math.abs(c[0] - blue[0]) + Math.abs(c[1] - blue[1]) + Math.abs(c[2] - blue[2]);
      if (db < 50) continue; // 蓝面板不算
      const k = `${c[0] >> 4 << 4},${c[1] >> 4 << 4},${c[2] >> 4 << 4}`;
      hist.set(k, (hist.get(k) || 0) + 1);
    }
  }
  let bgK = null, bgN = 0;
  for (const [k, n] of hist) if (n > bgN) { bgN = n; bgK = k; }
  const bg = bgK ? bgK.split(",").map(Number) : null;

  // 2) mask = 远离蓝面板 且 远离绿底面
  const maskPred = (c) => {
    if (!c) return false;
    const dblue = Math.abs(c[0] - blue[0]) + Math.abs(c[1] - blue[1]) + Math.abs(c[2] - blue[2]);
    if (dblue < 60) return false;
    if (bg) {
      const dbg = Math.abs(c[0] - bg[0]) + Math.abs(c[1] - bg[1]) + Math.abs(c[2] - bg[2]);
      if (dbg < 55) return false;
    }
    return true;
  };
  const { mask, w, h, x0, y0 } = toMask(img, maskPred, box);
  const comps = labelComponents(mask, w, h, { minSize: minBlob, connectivity: 8 });
  // 3) 过滤：只留"一格花瓣"大小的近似方块（剔除文字横线、被同类色粘在一起的超大块）
  const sizeOk = comps
    .map((c) => ({ cx: c.cx + x0, cy: c.cy + y0, w: c.x1 - c.x0, h: c.y1 - c.y0, n: c.n }))
    .filter((s) => s.w >= minW && s.w <= maxW && s.h >= minW && s.h <= maxW
      && s.n >= minArea && s.n <= maxArea);

  // 4) 剔除"伪装成花瓣的 UI 元素"（实测踩过）：左下角动作栏那几个按钮就在 panel.box 里，
  //    且尺寸和连通块大小都落在花瓣的筛选区间里（实测左下角「背包/天赋/合成」三个按钮都被
  //    误当成花瓣返了回来）。上层拿这种假花瓣当拖拽起点，什么都抓不起来，
  //    表现为"拖动发过了但槽位没变化（没落地）"。
  //    注册表里既然量过这些 UI 的坐标，就按"离已知 UI 太近"直接排掉。
  const uiPts = [];
  const pushUiGroup = (grp) => {
    const g = def?.ui?.[grp];
    if (!g || typeof g !== "object") return;
    for (const v of Object.values(g)) {
      if (Array.isArray(v) && v.length >= 2 && typeof v[0] === "number" && typeof v[1] === "number") {
        uiPts.push([v[0] * img.width, v[1] * img.height]);
      }
    }
  };
  // 要扫哪些 UI 分组也**可配**（默认这几个是 florr 的；新游戏一般至少要有 loadoutSlots）
  (PD.uiGroups || ["actionBar", "topRow", "settingsTabs", "loadoutSlots"]).forEach(pushUiGroup);
  // 半径取宽一点：底部卡组那一排（现在两排都算了）**本身就该排掉**（它们不是背包里的花瓣），
  // 而"注册表标的 UI 坐标"和"该元素实际占据的中心"之间可能差几十像素。
  // 【已证伪的旧说法】这里原来写着"实测差了 72px —— 槽位图案中心比 loadoutSlots 标称坐标低了
  // 整整 72px"。2026-09-18 用像素校验重测（把 registry 坐标画到 1910x842 真截图上，
  // 再用"亮且低饱和"抠出图标团块求质心）：实测图标中心 (795,720)(874,718)(955,719)(1034,719)
  // vs registry (795,723)(875,723)(955,723)(1034,723) —— **只差 3~5px**，72px 那个数站不住，
  // 极可能是当时把另一档分辨率的数记混了。所以这个半径只是**保险**，不是必需的补偿。
  const UI_GUARD = PD.uiGuard ?? 88;
  const nearUi = (cx, cy) => uiPts.some(([ux, uy]) => Math.abs(cx - ux) < UI_GUARD && Math.abs(cy - uy) < UI_GUARD);

  const slots = sizeOk.filter((s) => !nearUi(s.cx, s.cy)).sort((a, b) => a.cy - b.cy || a.cx - b.cx);
  return slots;
}

/**
 * 组卡组：把背包里的花瓣拖到底部卡组槽位。
 *
 * 默认什么都不做 —— 换装会改掉玩家自己的搭配，而且"哪个花瓣更强"是策略问题，
 * 自动化不该替玩家拍板。要开就传 picks。
 *
 * @param picks [{from:背包第几格(0起), to:卡组第几槽(0起)}]，也接受简写 [[from,to],...]
 * @param opts.slots 卡组槽位坐标（不传就自己找）
 */
export async function equipDeck(page, def, core, picks, opts = {}) {
  const out = { attempted: false, equipped: 0, reason: "skipped", log: [] };
  // 容忍两种写法：{from,to} 对象，或者 [from,to] 简写
  const list = (Array.isArray(picks) ? picks : []).map((p) =>
    (Array.isArray(p) ? { from: Number(p[0]), to: Number(p[1]) } : p));
  if (!list.length) {
    out.reason = "未配置 picks，跳过（换装会改玩家自己的搭配，默认不动）";
    return out;
  }

  out.attempted = true;
  const bp = await readBackpack(page, def, core, opts);
  if (!bp.opened || !bp.slots.length) {
    out.reason = bp.reason || "背包打开失败或没识别到花瓣格子";
    await closeBackpack(page, def, core, opts).catch(() => {});
    return out;
  }
  out.log.push(`背包可见花瓣 ${bp.slots.length} 个（判据：${bp.how}）`);

  // 卡组槽位：优先用注册表量过的（准），没有就现找（新游戏）
  const slots = await resolveLoadoutSlots(page, core, def, opts);
  if (!slots.ok) {
    out.reason = `没找到底部卡组槽位（${slots.why}）`;
    return out;
  }
  out.slotSource = slots.source;

  // 【拿起验证】按下后背包面板应收起（蓝色像素骤降），否则说明格子是空的/没压在花瓣上。
  // ⚠️ 保留备用/调试用：主流程刻意不传它，原因见下面 dragEquipFast 的注释（中途截图会拖过 1.5s 超时）。
  const PB = def.backpack?.panel;
  const panelPx = (img) => (PB ? countColor(img, PB.color, PB.tol, PB.box) : 0);
  const pickupVerify = async () => {
    if (!PB) return true;
    const s = await core.shot(page, opts.key || "game", "pickup-check");
    const vimg = decodePng(await fsp.readFile(s.screenshot));
    return panelPx(vimg) < 5000;
  };
  for (const p of list) {
    const src = bp.slots[p.from];
    const dst = slots.slots[p.to];
    if (!src || !dst) { out.log.push(`跳过越界项 ${JSON.stringify(p)}`); continue; }
  // 单步快拖（见 core.dragEquipFast 注释）：florr.io 拿起后有 ~1.5s 拖拽超时，
  // 多步拖拽会被静默取消，花瓣落不到槽位。
  //
  // 必须带 pump（推帧），否则整次拖拽会被游戏无视 —— 见 core.dragEquipFast 的注释。
  // 注意 dragEquipFast 恒返回"已拿起"，所以 held 不再是可靠信号；
  // equipped 只能表示"拖动已发出"，真是否落地要看槽位回读（equipDeck 由调用方/上层校验）。
  const dragPump = async () => {
    try { await core.shot(page, opts.key || "game", "drag-pump"); } catch { /* 推不动就算了 */ }
  };
  const dragCfg = def?.backpack?.drag || def?.loadout?.drag || {};
  const held = await core.dragEquipFast(page, src.rel, dst, { pump: dragPump, ...dragCfg });
  await page.waitForTimeout(450);   // 松手后等重绘完成再继续
    if (held) {
      out.equipped++;
      out.log.push(`拖动 背包#${p.from} -> 槽位#${p.to + 1} ✓`);
    } else {
      out.log.push(`拖动 背包#${p.from} -> 槽位#${p.to + 1}：源拿不起（空格子？坐标没压在花瓣上）`);
    }
  }

  await closeBackpack(page, def, core, opts).catch(() => {});
  out.reason = "ok";
  return out;
}

/**
 * 拿到"底部卡组槽位"的相对坐标。
 *
 * 两条路：注册表量过就直接用（最快）；没量过就请模型圈区域 + 像素找 N 个。
 * 返回的 source 标明来源，排障时一眼能看出这次是"量过的"还是"现找的"。
 */
export async function resolveLoadoutSlots(page, def, core, opts = {}) {
  const measured = def?.ui?.loadoutSlots;
  const n = opts.slots ?? def?.loadout?.slots ?? measured?.length ?? 5;
  if (measured?.length >= n) {
    return { ok: true, slots: measured.slice(0, n), source: "registry" };
  }
  const key = opts.key || "game";
  const ctx = opts.ctx || makeContext({ def, key, vlm: opts.vlm, provider: opts.provider, cachePath: opts.cachePath });
  const g = await grab(page, core, key, "loadout-slots");
  const r = await findOn(page, core, { ...ctx, img: g.img, b64: g.b64 }, "loadoutSlots", { count: n });
  if (!r.ok) return { ok: false, why: r.why, source: "model", shot: g.path };
  return { ok: true, slots: r.itemsPixel.map((t) => relOf(t, g.img)), source: "model", shot: g.path };
}

/**
 * 关掉当前面板。位置同样交给定位层：注册表里的 closeAt 只当提示，
 * 没量过（新游戏）就让模型找"当前面板右上角的 ×"。
 */
export async function closePanel(page, def, core, opts = {}) {
  const ctx = opts.ctx || makeContext({ def, key: opts.key, vlm: opts.vlm, provider: opts.provider, cachePath: opts.cachePath });
  const hint = opts.hint !== undefined
    ? opts.hint
    : (opts.which ? def?.[opts.which]?.closeAt : null) || def?.talents?.closeAt || def?.backpack?.closeAt || def?.craft?.closeAt || null;
  let img = null, b64 = null;
  if (opts.vlm?.call) {
    const g = await grab(page, core, opts.key || "game", "close-before");
    img = g.img; b64 = g.b64;
  }
  const r = await clickTarget(page, core, { ...ctx, img, b64 }, "closePanel", { hint, label: opts.label || "关闭面板" });
  // 没关掉（含"点到禁区被判为定位错误"）→ 用注册表量过的 closeAt **直接兜底点一次**。
  // 为什么兜底（2026-09-18 真机）：closePanel 被缓存学成了「商店」坐标，locate 的 snapToElement
  // 又只验"那儿有没有元素"、不验"是不是对的"，于是每 30 秒撞一次禁区、整轮天赋 0 产出。
  // 注册表里的 closeAt 是玩家实测的「关闭」按钮、本身不在禁区表里，比依赖 locate 的 snap 可靠；
  // 直接 core.clickAt 走显式坐标、完全绕开缓存/缩放/模型，等于给"关面板"上双保险。
  // 若 closeAt 命中禁区（那是注册表写错，属配置事故），core.clickAt 会抛 blocked，这里不再
  // 强行重试，如实上报即可 —— 一处定位错不该把整条流程打挂。
  let closed = r.clicked === true;
  if (!closed && Array.isArray(hint) && hint.length >= 2) {
    try {
      await core.clickAt(page, hint[0], hint[1], (opts.label || "关闭面板") + "（兜底:closeAt）");
      closed = true;
    } catch (err) {
      if (!err?.blocked) throw err;   // 非禁区错误照常往上抛；禁区错误说明 closeAt 自身不可点，放弃兜底
    }
  }
  await page.waitForTimeout(opts.waitMs ?? 650);
  // 只有真没关掉、且不是"命中禁区被拦"（那条 clickTarget 内部已记过一次 miss）才补记。
  if (!closed && !r.blocked) await reportMiss(ctx, "closePanel").catch(() => {});
  return { ok: closed, source: closed && r.blocked ? "closeAt" : r.source, at: r.at, why: r.why, blocked: r.blocked === true };
}

/** 关掉背包面板（readBackpack 的搭档）。 */
export const closeBackpack = (page, def, core, opts = {}) =>
  closePanel(page, def, core, { ...opts, which: "backpack", label: "关闭背包" });

/** 关掉天赋面板。 */
export const closeTalents = (page, def, core, opts = {}) =>
  closePanel(page, def, core, { ...opts, which: "talents", label: "关闭天赋", waitMs: 700 });

// ---------------------------------------------------------------- 合成

/**
 * 只负责打开合成面板 —— 合成本身要挑 5 个相同花瓣、还要赌成功率，
 * 策略性强，这里不擅自消耗材料。
 */
export async function openCraft(page, def, core, opts = {}) {
  const C = def?.craft || {};
  const key = opts.key || "game";
  const ctx = opts.ctx || makeContext({ def, key, vlm: opts.vlm, provider: opts.provider, cachePath: opts.cachePath });
  let img = null, b64 = null;
  if (opts.vlm?.call) {
    const g = await grab(page, core, key, "craft-before");
    img = g.img; b64 = g.b64;
  }
  const r = await clickTarget(page, core, { ...ctx, img, b64 }, "craftButton", { label: "打开合成" });
  await page.waitForTimeout(C.openWaitMs ?? 1200);
  return { ok: r.clicked === true, source: r.source, at: r.at, why: r.why };
}

export async function closeCraft(page, def, core, opts = {}) {
  return closePanel(page, def, core, { ...opts, which: "craft", label: "关闭合成", waitMs: 600 });
}

export { decodePng, countColor, findBlobs, pickTiles, locateGrid };
