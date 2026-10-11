// ego-game-daemon / review.mjs —— 「像素提议 + 模型复核」这一层。
//
// ══════════════════════════════════════════════════════════════════════════
// 为什么要有这个文件（2026-09-19，玩家要求「增加大模型的使用率以增加鲁棒性」）
// ══════════════════════════════════════════════════════════════════════════
//
// 先看清楚现状，否则很容易把模型调用加错地方：
//   · 主循环**每步本来就调 1 次模型**（实测一轮 129 步 = 129 次调用，全集在同一个模型上）；
//   · 步频 14.4 秒/步 **完全由模型耗时决定**（`--interval` 默认才 1200ms，根本不是瓶颈）。
// 所以"提高使用率"如果加在主循环上，只会让每一步更慢、一轮步数更少 —— 那是**降低**鲁棒性。
//
// 该加的地方是另一类：**低频、错了代价极大、而现在完全由像素单独拍板**的判定。
// 实测排出来的前两名恰好就是玩家点名的两个：
//
//   装备（每轮 1~2 次，全流程纯像素）：
//     · 背包面板开没开 —— 历史事故：站在海边，海水颜色骗过面板判据（tol 太松），
//       于是跳过"点开背包"，在一张**普通对局画面**上找到 1 个假花瓣格 → 配装得出
//       「无需改动」。**整条链完全不报错**，表现为"装备一直不是最优解"。
//     · 「无需改动」这个结论 —— 它是在"只把前 maxScan 个格子送进模型认名字"之后下的，
//       也就是说**还有格子根本没被看过**就宣布最优。
//
//   天赋（每轮 4~7 次，点数读数与节点状态都靠像素/单发读数）：
//     · 节点到底是不是"已投资" —— 按错就是把玩家已经加好的天赋**撤销**（玩家报的
//       「总是在反复升级取消」就是这条）。颜色判据只覆盖到 4/16 个节点，剩下的靠模型路径，
//       而模型路径给的节点**事先没有状态判断**。
//     · 天赋点读数 —— 单发读一次就用来裁决。读数会抖（实测 10/11/17/13/15/15，
//       而且点数**真的会涨**：升级发点），单发读错会污染后面的记账。
//
// 这两处每轮只有几次到十几次调用，**加模型几乎不影响主循环节奏**，却是最脆弱的地方。
//
// ══════════════════════════════════════════════════════════════════════════
// 设计原则（重要，别越界）
// ══════════════════════════════════════════════════════════════════════════
//   **像素提"是什么"，模型复核"是不是"，决策仍然交给纯函数。**
//
// 不让模型做需要多步推理的判断（"这张卡比那张好吗"）—— 那类判断交给 chooseLoadout 这种
// 纯函数干：可单测、可复现、可回归。模型只负责它最擅长、也最稳的那件事：
// **看一张裁剪放大图，回答一个是非题**。
//
// 另一个关键设计：**复核不到 ≠ 否**。模型超时/答不出/JSON 坏了，一律返回 null，
// 由调用方退回像素结论（reconcile 里 pixel 值原样返回）。绝不把"没复核"当成"模型反对"。

import { cropToBase64 } from "../../ego-browser-core/scripts/pixels.mjs";
// 天赋作用知识（2026-10-01：让模型在"点哪个天赋"时知道自己在买什么）。
// 放在 review 层而不是业务层，是为了让**任何**调用方（不止天赋分配）都能拿到同一份作用说明；
// 认不出名字时 `describeNode` 返回 null → 下面那行自动退回「只报位置」，不会瞎编作用误导模型。
import { laneHint as talentLaneHint, describeNode as describeTalentNode } from "./talenttree.mjs";

// ---------------------------------------------------------------- 纯函数（可单测）

/**
 * 同一帧多读几次时的**多数票**。用来治"单发读数会抖"。
 *
 * 规则：
 *   · 只有数字（Number.isFinite）才参与投票，null/NaN 直接丢掉（= 没读到，不是 0）；
 *   · 需要**至少 min 票**才认；票数不够（含"几票各不相同"）→ 返回 null；
 *   · 出现并列最高票 → 返回 null（有歧义就不猜）。
 *
 * 注意 `min = Math.min(min, 读数个数)`：只读 1 次时行为与老代码完全一致（原样返回），
 * 所以这个函数可以无痛替换原来的单发读取。
 *
 * @returns {number|null}
 */
export function voteReadings(readings, { min = 2 } = {}) {
  const nums = (readings || []).filter((v) => Number.isFinite(v));
  if (!nums.length) return null;
  const cnt = new Map();
  for (const v of nums) cnt.set(v, (cnt.get(v) || 0) + 1);
  let best = null, bestN = 0, tie = false;
  for (const [v, n] of cnt) {
    if (n > bestN) { best = v; bestN = n; tie = false; }
    else if (n === bestN) tie = true;   // 并列（v !== best 必然成立：Map 的键唯一）
  }
  if (bestN < Math.min(min, nums.length)) return null;
  if (tie) return null;
  return best;
}

/**
 * 像素与模型**冲突**时怎么裁。抽成纯函数是为了把"谁说了算"这条口径钉在单测里。
 *
 * 口径（玩家 2026-09-19 明确）：**默认以模型为准**（preferModel=true）。
 * 理由：这一层只在"像素自己也不确定/历史上出过错"的地方用，而模型的语义判断
 * （"这是个面板吗"、"这格有等级徽章吗"）在这些地方比逐通道比色可靠。
 *
 * model == null 时**一律退回像素**（复核不到 ≠ 模型反对，见文件头）。
 *
 * @returns {{value:any, source:string, overruled:boolean, pixel:any, model:any}}
 *   source: "pixel"(模型没答) | "model"(像素没值) | "agree" | "model-overruled-pixel" | "pixel-kept"
 */
export function reconcile(pixel, model, { preferModel = true } = {}) {
  if (model == null) return { value: pixel, source: "pixel", overruled: false, pixel, model };
  if (pixel == null) return { value: model, source: "model", overruled: false, pixel, model };
  if (model === pixel) return { value: pixel, source: "agree", overruled: false, pixel, model };
  return preferModel
    ? { value: model, source: "model-overruled-pixel", overruled: true, pixel, model }
    : { value: pixel, source: "pixel-kept", overruled: true, pixel, model };
}

/** 把一批复核结果汇总成"模型参与了几次、推翻了几次"—— 这是这一层唯一的 KPI。 */
export function reviewTally(results = []) {
  let reviews = 0, overruled = 0, agree = 0, noAnswer = 0;
  for (const r of results) {
    if (!r) continue;
    if (r.model == null) { noAnswer += 1; continue; }   // 模型没给出答案
    reviews += 1;
    if (r.overruled) overruled += 1;
    else if (r.source === "agree") agree += 1;
  }
  return { reviews, overruled, agree, noAnswer };
}

// ---------------------------------------------------------------- 问模型（裁一小块，放大，问是非题）

/**
 * 裁一小块 → 放大 → 问一个是非题 → 解析 JSON。
 *
 * 为什么要裁小 + 放大（踩过的坑，别改）：整屏丢过去问，模型经常直接答 null ——
 * 关键信息在 1910px 宽的图里太小了。裁出来放大 4 倍就稳（`readTalentPoints` 当初就是这么修的）。
 *
 * **任何一步失败都返回 null**（不是 false、不是 {}）："复核不到"必须能与"模型说否"区分开，
 * 否则一次超时就会被当成"模型反对像素"，把好结论推翻掉。
 *
 * @param opts.scale 放大倍数（默认 4）
 * @returns {object|null} 解析出来的对象；失败一律 null
 */
export async function askCrop(vlm, provider, img, box, prompt, { scale = 4 } = {}) {
  if (!vlm?.call || !provider || !img || !box) return null;
  try {
    const b64 = cropToBase64(img, box, scale);
    const text = await vlm.call(provider, b64, prompt);
    const raw = vlm.extractJson(text);
    const o = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!o || typeof o !== "object") return null;
    return o;
  } catch {
    return null;
  }
}

/** 让模型把"这一小块里那个数字"读出来。读不到返回 null。 */
export async function readNumberByCrop(vlm, provider, img, box, { scale = 4, hint = "" } = {}) {
  const prompt = "这是一个游戏界面局部截图（已放大）。只输出 JSON，不要解释："
    + `{"n": <图中的数字>}；如果看不出数字输出 {"n": null}。${hint}`;
  const o = await askCrop(vlm, provider, img, box, prompt, { scale });
  // 注意：Number(null) === 0、Number("") === 0，都是有限数 —— 直接 Number() 会把
  // 模型的「看不出」悄悄变成「读到了 0」。先拦住空值，再谈转换。
  if (o?.n == null || o.n === "") return null;
  const n = Number(o.n);
  return Number.isFinite(n) ? n : null;
}

// ---------------------------------------------------------------- 领域封装

/**
 * 复核「某个面板现在开着吗」。
 *
 * 用在装备那条链上（背包/卡组编辑器）。像素判据 `def.backpack.panel` 是**逐通道比色**，
 * 历史事故就是被海水骗过 —— 所以这里让模型看一眼裁剪图，冲突时以模型为准。
 *
 * @param pixelOpen 像素判据的结论；true/false，或 null（没判据/判不出来）
 * @returns {{open:boolean|null, source:string, overruled:boolean, pixel:any, model:any}}
 */
export async function reviewPanelOpen(vlm, provider, img, box, { pixelOpen = null, label = "游戏面板", extra = "" } = {}) {
  const base = { open: pixelOpen, source: "pixel", overruled: false, pixel: pixelOpen, model: null };
  if (!box) return base;
  const prompt = "这是一个游戏界面局部截图（已放大）。只输出 JSON，不要解释："
    + `{"open": true|false} —— 图中能否看到${label}（有面板边框 + 面板内部的标题/一格格的格子 = true；`
    + `看到的是游戏场景：地面、草丛、怪物、海面、血条等 = false）。${extra}`;
  const o = await askCrop(vlm, provider, img, box, prompt);
  const model = o && typeof o.open === "boolean" ? o.open : null;
  const r = reconcile(pixelOpen, model);
  return { open: r.value, source: r.source, overruled: r.overruled, pixel: pixelOpen, model };
}

/**
 * 复核「这一格天赋节点是不是**已经投资过**」。
 *
 * 这是天赋那条链上最贵的一个判错：**按到已投资的节点 = 把玩家加好的天赋撤销**。
 * 颜色判据（chroma）覆盖不到全部节点，模型路径给的节点事先更是没有任何状态判断。
 * 所以"颜色量不出来 / 模型路径给出的节点"这两处，花一次调用问模型，非常划算。
 *
 * 给模型的判据（要写清楚，否则小模型会乱答）—— 2026-09-21 三档定论，别照老印象改回去：
 *   **中性灰**（[108,108,108]，一点彩度都没有）= **锁定**（前置天赋/等级没到）→ 按了**什么都不发生**；
 *   **暗彩色**（暗绿 / 暗蓝紫 / 暗橄榄…，有颜色但发暗）= **已解锁、还没投资** → **这才是可以按的**；
 *   **亮彩色**（鲜绿 / 明黄…，颜色很亮很饱和）= **已经投资过** → **按下去只会撤销**。
 *   一句话：**"有颜色"才说明已解锁，但"太亮"说明已经买过了**；最该按的是介于两者之间的"暗彩色"。
 *   ⚠️ **不要拿"角上有没有数字"当判据**：实测三种节点的角上**都**挂着红字数字徽章，它不区分状态。
 *
 * @param pixelInvested 像素结论 true/false，或 null（chroma 量不出来）
 * @returns {{invested:boolean|null, source:string, overruled:boolean, pixel:any, model:any}}
 */
export async function reviewNodeInvested(vlm, provider, img, t, { pixelInvested = null, size = 110, scale = 3 } = {}) {
  const base = { invested: pixelInvested, source: "pixel", overruled: false, pixel: pixelInvested, model: null };
  if (!t || !img) return base;
  const half = Math.round((t.w || size) * 0.5) + 12;
  const box = [t.cx - half, t.cy - half, t.cx + half, t.cy + half];
  const prompt = "这是一个游戏天赋树上单个节点的截图（已放大）。只输出 JSON，不要解释："
    + '{"invested": true|false} —— 判据以**圆饼的颜色是"灰 / 暗 / 亮"哪一档**为准（这套三档判据在两张真面板的全部候选上整帧量过）：'
    + "**中性灰**（纯灰、一点颜色都没有，实测填充就是 [108,108,108]）= **锁定**，按了不会有事发生，算**未投资**；"
    + "**暗彩色**（有颜色但发暗：暗绿 / 暗蓝紫 / 暗橄榄 / 暗青 / 暗棕）= **已解锁但还没投资**，这是**最该按的**，算**未投资**；"
    + "**亮彩色**（颜色很亮很饱和：鲜绿 / 明黄…）= **已经投资过**，按下去只会把天赋**撤销**，算**已投资**。"
    + "⚠️ **别只看「角上有没有数字徽章」**：实测三种节点的角上**都**挂着红字数字，它不区分状态；唯一可靠的区别是圆饼**灰 / 暗 / 亮**。"
    + "看不出是哪一档就输出 null。";
  const o = await askCrop(vlm, provider, img, box, prompt, { scale });
  const model = o && typeof o.invested === "boolean" ? o.invested : null;
  const r = reconcile(pixelInvested, model);
  return { invested: r.value, source: r.source, overruled: r.overruled, pixel: pixelInvested, model };
}

/**
 * 纯函数：把模型给的"选第几个"序号落回候选数组。
 *
 * 抽出来是为了能脱离 VLM 单测（见 test-review.mjs）。口径：
 *   · 序号必须是 **1..N 的整数**（给模型看的是 1 基，比 0 基自然，模型更少数错）；
 *   · 越界 / 非整数 / 没给 → 返回 {pick:null}，调用方必须**退回纯代码排序**，不能猜。
 *
 * @returns {{pick:object|null, index:number|null, why:string|null}}
 */
export function pickFromChoice(cands, o) {
  const n = Array.isArray(cands) ? cands.length : 0;
  const idx = Number.isInteger(o?.pick) ? o.pick : null;
  if (idx == null) return { pick: null, index: null, why: "模型没给出序号（答不出/没看清）" };
  if (idx < 1 || idx > n) return { pick: null, index: null, why: `模型给的序号 ${idx} 越界（候选只有 ${n} 个）` };
  return { pick: cands[idx - 1], index: idx - 1, why: null };
}

/**
 * 让模型在**已经过滤好的候选节点**里挑"下一步最该投资的"（build-aware 决策）。
 *
 * 玩家 2026-09-21 明确要求把"点哪个天赋节点"这个决策交给模型（默认实现是纯代码取的
 * "最上最左"）。但**边界必须清楚**，否则会把已经踩过的坑再踩一遍：
 *   · 候选集 `cands` 已经由纯代码过滤好（只含"未投资 + 本轮没试过"的安全节点），
 *     模型**只能在安全集里挑** —— 选错也只是"挑了个次优的未投资节点"，不会撤销已有天赋；
 *   · 模型答不出 / 给越界序号 → 返回 pick:null，调用方**退回纯代码排序**（fresh[0]），
 *     绝不因为模型没答就让这一步空转；
 *   · "已投资绝不按"这条硬规则**始终由调用方在按压前的最后一道闸把关**，不依赖模型。
 *
 * 输入用**整帧**（不裁剪）：要看到节点之间的相对位置/图标才谈得上"build 判断"。
 * 候选按"画面相对位置"描述给模型 —— 它认位置比认绝对坐标稳（与 ego-ui-locate 同思路）。
 *
 * @param cands [{cx,cy,...}...]  像素定位好的候选节点
 * @param opts.goal 培养目标描述（来自策略层：模式名 + 说明），越具体越好
 * @returns {{pick:object|null, index:number|null, raw:any, source:string, why:string|null}}
 */
export async function chooseTalentNode(vlm, provider, img, cands, { goal = "", scale = 1, extra = "", nameOf, laneHint = true } = {}) {
  const base = { pick: null, index: null, raw: null, source: "none", why: null };
  if (!vlm?.call || !provider || !img?.width || !cands?.length) return { ...base, why: "缺输入（VLM/图像/候选）" };
  // 候选位置用**相对百分比**描述：模型对"左上 / 中下"这种定性位置远比绝对像素稳。
  // 🔴 2026-10-01：只报位置 = 让模型按坐标盲选（"保守求生"和"极限输出"在它眼里一模一样）。
  //    现在每个候选额外带一句**它是什么天赋、加什么效果**（认不出名字就只报位置，绝不编）。
  //    `nameOf(cand, i)` 是命名钩子（默认关）：将来接上 OCR/节点命名后，模型就能按作用挑。
  const lines = cands.map((c, i) => {
    const at = `位于画面 (${Math.round((c.cx / img.width) * 100)}%, ${Math.round((c.cy / img.height) * 100)}%)`;
    const name = nameOf ? nameOf(c, i) : null;
    const d = name ? describeTalentNode({ ...c, width: img.width }, name) : null;
    return `候选${i + 1}: ${at}${d ? `；这里是「${d}」` : ""}`;
  });
  const prompt = "这是一张 florr.io **天赋树整屏**截图（已放大）。"
    + "玩家当前的培养目标是：" + (goal || "均衡发展（攻防并重，先补核心）") + "。\n"
    + "下面是**已经确认还没投资过**的候选节点，你只能从这些里挑一个：\n" + lines.join("\n") + "\n"
    // 各支路的作用速查 —— 不给这张表，模型只能"看图标猜"，换 goal 也换不出不同选择。
    + (laneHint ? talentLaneHint() + "\n" : "")
    + "只输出 JSON，不要解释：" + '{"pick": <序号>} —— '
    + "挑一个**最符合上述培养目标**、现在最该投资的节点：先看每个候选在哪条支路上（按上面那张表判断它的作用），"
    + "再按培养目标挑最值那 1 点天赋的。"
    + "（这些候选的位置**已经由像素判据确认过还没投资**，你只管按培养目标挑，不必再自己判断投没投资过。）"
    + "只有当你根本看不清这些位置、或画面不是天赋树时，才输出 {\"pick\": null}，**不要随便挑一个**。" + extra;
  const o = await askCrop(vlm, provider, img, [0, 0, img.width, img.height], prompt, { scale });
  const r = pickFromChoice(cands, o);
  return { pick: r.pick, index: r.index, raw: o, source: "model", why: r.why };
}

/**
 * 让模型看一眼**整帧**，说出"这到底是什么页面"。
 *
 * ⚠️ 这是**诊断**，不是复核 —— 与上面几个封装有一个刻意的区别：
 *   复核层会**改结论**（冲突时以模型为准）；
 *   这一层**只负责记证据**，返回值**不参与任何分支判断**。
 * 所以它答得再离谱也不会让 bot 变瘸，而它答对了就能解释那些"只有结论、没有证据"的历史事故。
 *
 * 为什么需要它：自愈链上最贵的动作是**整页重载**（直接作废这一轮），
 * 而重载前后手上只有像素判据 + 我们自己的屏幕分类，**没有第二意见**。
 * 2026-09-19 那轮 4 份日志里 `level_up_rejected` 66 次（屏幕跑偏后从别的网页上读 HUD）、
 * `restart` 10 次 —— 全都只有结论。有了这一条，事后能直接看到"重载前模型看到的是什么"。
 *
 * 类别是**互斥枚举**，不让模型自由发挥 —— 自由发挥出来的是散文，没法聚合、没法告警：
 *   game    游戏进行中（能看到自己的角色 / 花瓣 / 怪物）
 *   loading 加载中 / 连接中
 *   dead    死亡结算页
 *   afk     挂机检测弹窗（要求拖动或点击以证明不是机器人）
 *   menu    主菜单 / 开始界面
 *   panel   某个面板（背包 / 卡组 / 天赋树 / 合成）
 *   other   以上都不是（**很可能就是"跑偏到了别的网页"**）
 *
 * @returns {{kind:string, raw:any, source:"model"}|null}
 *   看不出 / 答了个没见过的词 / 任何失败 → 一律 null（当"没答"，调用方只能记 0，不能拿它当结论）
 */
export const SCREEN_KINDS = ["game", "loading", "dead", "afk", "menu", "panel", "other"];

export async function reviewScreenKind(vlm, provider, img, { hint = "", scale = 1 } = {}) {
  if (!vlm?.call || !provider || !img?.width || !img?.height) return null;
  const prompt = "这是一张网页游戏的**整屏**截图。只输出 JSON，不要解释："
    + '{"kind": "..."} —— kind 只能取这 7 个值之一：'
    + "game=游戏进行中（能看到自己的角色/花瓣/怪物）；loading=加载中或连接中；"
    + "dead=死亡结算页；afk=挂机检测弹窗（要求拖动或点击以证明不是机器人）；"
    + "menu=主菜单/开始界面；panel=某个面板（背包/卡组/天赋树/合成）；"
    + 'other=以上都不是（例如这就只是一张普通网页）。看不出来就输出 {"kind": null}。' + hint;
  const o = await askCrop(vlm, provider, img, [0, 0, img.width, img.height], prompt, { scale });
  const k = typeof o?.kind === "string" ? o.kind.trim().toLowerCase() : null;
  // 空值 / 不在枚举里（模型自由发挥）→ 一律当"没答"。宁可记 0，也不往日志里灌一个假类别。
  if (!k || !SCREEN_KINDS.includes(k)) return null;
  return { kind: k, raw: o, source: "model" };
}

/**
 * 带**多读投票**的读数：同一帧读 count 次，用 voteReadings 取多数。
 *
 * 为什么不是"读不同帧"：抖动是**每次调用**的性质（同一个裁剪图，模型数次可能给出不同答案），
 * 所以对同一帧多读几次正好能互相纠错；而读不同帧会把"点数真的变了"混进来。
 *
 * @param readFn async () => number|null   通常传 readTalentPoints 的绑定版本
 * @returns {number|null} 没有多数票时返回 null（调用方必须当"收手"，不能当 0）
 */
export async function readWithVotes(readFn, { count = 2, min = 2 } = {}) {
  const readings = [];
  for (let k = 0; k < Math.max(1, count); k++) readings.push(await readFn());
  return voteReadings(readings, { min });
}
