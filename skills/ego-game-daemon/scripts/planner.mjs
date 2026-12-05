// ego-game-daemon / planner.mjs —— 「决策模型」给「操控模型」的作战计划。
//
// 分层（2026-09-27 玩家定调：**决策这种频率不高的都用 122B**）：
//   决策层（本模块，低频 ~3 分钟一次，122B）  → 定"接下来几分钟去哪、优先打谁、优先捡谁"
//   操控层（ego-vlm-decide，每步一次，3B）    → 拿着计划逐步执行（aim/hold）
//
// 为什么必须分层：操控那个 3B 是**单帧视野** —— 它每步只看一张图，自然会
// "哪儿有怪打哪儿、没怪就乱走"，坚持不了一个方向。而"去哪里刷"这件事本来就不该
// 每步重新决定（决定一次管几分钟才叫策略）。把它抽出来交给强模型低频做，
// 再把结论**每步都注入**操控提示词（玩家选的节奏：每步都注入，不是变化时才注入 ——
// 3B 会在几步之内把没再提的目标忘掉）。
//
// 这个文件全是纯函数（和 strategy.mjs 同一纪律）：不碰浏览器、不碰网络，
// 规划判错会让整局跑偏，必须能脱离真实环境单测。真正调 122B 的地方在 daemon.mjs。

/** 默认规划节奏：3 分钟一次。太快 = 122B 阻塞主循环的次数变多（一次 15~20s）；太慢 = 计划过时。 */
export const DEFAULT_PLAN_EVERY_MS = 180000;

/**
 * 拼给决策模型（122B）的规划提示词。
 *
 * ⚠️ 写法上的两条硬规则（都是从区域分类那层踩过的坑带过来的）：
 *   ① 坐标一律 0..1 的小数，**明说不要像素** —— 122B 也会混着报像素（[669,709]）。
 *   ② 只输出一行紧凑 JSON —— 大模型的输出也会被 max_tokens 截断，多一个字都是风险。
 *
 * @param ctx { level, modeLabel, modeReason, topCause, lastPlanText,
 *              talentPoints, bagMsSince }
 */
export function buildPlannerPrompt(ctx = {}) {
  const L = [];
  L.push("这是一张游戏截图。请为**接下来几分钟**制定一份作战计划：决定持续移动的目标地点、");
  L.push("画面里最值得优先攻击的目标、最值得优先去捡的掉落物，");
  L.push("以及**要不要在有空档时去点天赋、要不要去查看背包**（这两件都要站着不动开面板，");
  L.push("由你判断值不值得，安全时机由操控层把关）。");
  L.push("你只负责定目标，不负责每一步怎么动 —— 操控层会拿着这份计划逐步执行。");
  L.push("");
  L.push("当前状况：");
  if (Number.isFinite(ctx.level)) L.push(`- 等级：${ctx.level}`);
  if (ctx.modeLabel) {
    L.push(`- 当前打法：${ctx.modeLabel}${ctx.modeReason ? `（${ctx.modeReason}）` : ""}`);
  }
  if (ctx.topCause) L.push(`- 你最近最常见的死因：${ctx.topCause}（规划时避开它的地盘）`);
  if (ctx.talentPoints != null) L.push(`- 天赋点：上次看是 ${ctx.talentPoints} 点${ctx.talentPoints > 0 ? "（还没花完）" : "（已花完）"}`);
  if (Number.isFinite(ctx.bagMsSince)) {
    L.push(`- 距上次查看背包：${Math.round(ctx.bagMsSince / 60000)} 分钟`);
  }
  if (ctx.lastPlanText) {
    L.push(`- 上一份计划：${ctx.lastPlanText}`);
    L.push("  （可以延续，也可以推翻 —— 推翻就说明为什么；没变的必要就照抄。）");
  }
  L.push("");
  L.push('只输出一行紧凑 JSON，不要其它文字、不要代码块、不要换行：');
  L.push('{"target":{"aim":[0.5,0.5],"desc":"一句话说明为什么去那里"},"attack":{"name":"目标名","at":[0.7,0.4]},"collect":{"name":"掉落物名","at":[0.6,0.7]},'
    + '"talent":{"want":true,"why":"为什么"},"bag":{"want":false,"why":"为什么"}}');
  L.push("");
  L.push("规则：");
  L.push("- target.aim = **目标地点**：接下来几分钟持续移动的方向（0..1 相对坐标，画面上的一个点）。");
  L.push("  要选去了有收益的地方：敌人密集、掉落多、或当前打法需要的方向；不要原地、不要含糊的方向词 ——");
  L.push("  给一个**具体的点**，操控层会把鼠标持续放在那个方向。");
  L.push("- attack = 画面里最值得**优先攻击**的目标（你的等级打得动的），写名字 + 它现在的位置。");
  L.push("  画面里没有合适的目标就整个填 null，不要编。");
  L.push("- collect = 最值得**优先收集**的掉落物（地上的小方块花瓣/卡牌，稀有度颜色越暖越优先），");
  L.push("  写名字或稀有度 + 位置。没有就 null。");
  L.push("- talent.want = **要不要去点天赋**：天赋点还没花完 / 刚升过级 → true（越早花掉收益越大）；");
  L.push("  明确 0 点且没升级 → false（开面板站着不动是纯风险，没收益就别开）。");
  L.push("- bag.want = **要不要去查看背包**（换装 / 读花瓣数值）：很久没查 / 刚打到明显更好的卡 → true；");
  L.push("  刚查过没几分钟、或当前打法在逃命 → false。");
  L.push("  ⚠️ want=true 只表示「批准去做」：真正动手的时机由操控层挑安全空档（要站着不动开面板），");
  L.push("  所以别因为「现在正在打架」就答 false —— 打架过去之后这个阶段还长着。");
  L.push("- 数字一律 0..1 的小数，**不要报像素**。");
  L.push("- 打法是「保守求生」或「刚复活重建」时：目标地点应是**远离威胁的空旷方向**，attack 倾向 null。");
  L.push("- 计划要能执行几分钟，不要写「这一秒该干嘛」。");
  return L.join("\n");
}

const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0));
/**
 * 0..1 的二元坐标，形状不对就给 null（绝不猜）。
 * 🔴 出界就是出界（[669,709] 是像素，不是"夹到边上的 1.0"）—— 区域层踩过"猜回来"
 * 的路子：猜对了没奖励、猜错了没惩罚，模型于是继续乱报。这里直接拒收，让
 * plan_error 事件把这次回答整个退回去。
 */
const pt = (v) => {
  if (!Array.isArray(v) || v.length < 2) return null;
  const a = v.slice(0, 2).map(Number);
  if (!a.every((n) => Number.isFinite(n)) || a.some((n) => n < -0.01 || n > 1.01)) return null;
  return [clamp01(a[0]), clamp01(a[1])];
};
const clip = (s, n) => String(s || "").slice(0, n);

/**
 * 把决策模型的回答整形成计划。**形状不对就给 null** —— 一份读不懂的计划
 * 比没有计划更糟（操控层会拿着乱坐标跑一整个刷新周期）。
 *
 * 容忍两种形状（真模型探针实测过的跑偏）：
 *   ① {"target":{…},"attack":{…},"collect":{…}}   ← 提示词要求的
 *   ② {"aim":…,"attack":…,"collect":…}            ← target 那层被省掉
 */
export function normalizePlan(j) {
  if (!j || typeof j !== "object") return null;
  // 两种形状都认：① target 层在；② target 层被省掉（aim/attack/collect 全在顶层）。
  // ② 要把 attack/collect **留在顶层读**，不能整个塞进 target 里弄丢。
  const o = j.target && typeof j.target === "object" ? j : { ...j, target: { aim: j.aim, desc: j.desc } };
  const aim = pt(o.target?.aim);
  if (!aim) return null;
  const sub = (x) => {
    if (!x || typeof x !== "object") return null;
    const at = pt(x.at);
    const name = clip(x.name || x.desc || "", 40);
    if (!at && !name) return null;
    return { name: name || null, at };
  };
  // talent / bag（2026-09-27）：是否点天赋 / 是否查看背包。**want 必须是布尔**
  // （模型答 "yes"/1 都不算表态 → null = 不表态，daemon 沿用旧节奏）。
  // 为什么不猜：这两个字段会拦住真实的动作（开面板），猜错一次的代价不是白跑一趟。
  const decision = (x) => {
    if (!x || typeof x !== "object") return null;
    if (typeof x.want !== "boolean") return null;
    return { want: x.want, why: clip(x.why, 60) || null };
  };
  return {
    target: { aim, desc: clip(o.target?.desc, 80) || null },
    attack: sub(o.attack),
    collect: sub(o.collect),
    talent: decision(o.talent),
    bag: decision(o.bag),
  };
}

/**
 * 把计划拼成**注入操控提示词**的文本块。没有计划就给空串（操控层行为与今天完全一致）。
 *
 * 优先级要写明白：计划 > 打法指令（strategy 的 directives）> 通用策略，
 * 但**保命预判仍然最高** —— 计划是几分钟前的旧信息，danger 是这一帧的新信息，
 * 新信息赢。缺一节就省一节，别写「无」。
 */
export function planBlock(plan, now = Date.now(), opts = {}) {
  if (!plan?.target?.aim) return "";
  const madeAgo = Number.isFinite(opts.madeAt) && opts.madeAt > 0
    ? Math.max(0, Math.round((now - opts.madeAt) / 1000))
    : null;
  const L = [];
  L.push(`【作战计划】${madeAgo != null ? `（决策模型 ${madeAgo} 秒前制定）` : ""}—— 本阶段照此执行：`);
  const [ax, ay] = plan.target.aim;
  L.push(`- 目标地点：持续朝 [${ax.toFixed(2)}, ${ay.toFixed(2)}] 移动${plan.target.desc ? ` —— ${plan.target.desc}` : ""}。`);
  if (plan.attack) {
    const [x, y] = plan.attack.at || plan.target.aim;
    L.push(`- 优先攻击：${plan.attack.name || "画面里的主要敌人"}（位置约 [${x.toFixed(2)}, ${y.toFixed(2)}]）—— 看到它优先打。`);
  }
  if (plan.collect) {
    const [x, y] = plan.collect.at || plan.target.aim;
    L.push(`- 优先收集：${plan.collect.name || "地上的掉落物"}（位置约 [${x.toFixed(2)}, ${y.toFixed(2)}]）—— 安全前提下先去捡。`);
  }
  // talent / bag（2026-09-27）：这两个是**给 bot 侧动作的授权**（要不要去开天赋/背包面板），
  // 但也让操控模型知道 —— 接下来几帧画面上可能叠着面板，那是计划安排的，不是异常。
  if (plan.talent) {
    L.push(`- 点天赋：本阶段${plan.talent.want ? "**要去**" : "**不要去**"}点天赋${plan.talent.why ? ` —— ${plan.talent.why}` : ""}。`);
  }
  if (plan.bag) {
    L.push(`- 查看背包：本阶段${plan.bag.want ? "**要去**" : "**不要去**"}查看背包${plan.bag.why ? ` —— ${plan.bag.why}` : ""}。`);
  }
  L.push("- 本计划比上面的打法指令更具体，冲突时按计划来；**但 danger>=0.7 的保命预判仍然最高优先** —— 计划是几分钟前的旧信息，保命是这一帧的新信息。");
  return L.join("\n");
}

/**
 * 该不该重新规划。四种触发，按理据从强到弱：
 *   ⓪ 刚试过不管成败都先冷静（minRetryMs = min(everyMs, 60s)）—— 失败不清空旧计划、
 *      但如果没有这一档，"第一次规划失败"会在**每一步**都重试，把 122B 打成常驻阻塞
 *      （regionMaxAttempts 那个教训在这里同样适用）；
 *   ① 没有计划 / 计划归属的"这条命"已经结束（死亡重开 —— 旧计划是给上一具尸体定的）；
 *   ② 打法变了（explore 的"换区域"本来就是计划该干的事，打法一换计划必须跟着换）；
 *   ③ 到期（默认 3 分钟）。
 * 纯函数：daemon 每步调一次，便宜。
 */
export function shouldReplan(state, opts = {}) {
  const everyMs = Number(opts.everyMs) > 0 ? Number(opts.everyMs) : DEFAULT_PLAN_EVERY_MS;
  const minRetryMs = Math.min(everyMs, 60000);
  const now = Number(state?.now) || 0;
  // ⓪ 刚试过（无论成败）：冷静一档再试，别拿 122B 当心跳
  if (Number.isFinite(state?.lastAttemptAt) && state.lastAttemptAt > 0 && now - state.lastAttemptAt < minRetryMs) return false;
  if (!state?.plan) return true;
  if (!Number.isFinite(state.lastPlanAt) || state.lastPlanAt <= 0) return true;
  if (Number.isFinite(state.lifeStartAt) && state.planLife !== state.lifeStartAt) return true;
  if (state.mode && state.planMode && state.planMode !== state.mode) return true;
  return (now - state.lastPlanAt) >= everyMs;
}
