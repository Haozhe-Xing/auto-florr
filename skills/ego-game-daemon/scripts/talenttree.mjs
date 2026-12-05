/**
 * talenttree.mjs —— florr.io **天赋树**的作用知识（谁来给决策模型读懂天赋用）。
 *
 * ⚠️ 为什么要单独一套（2026-10-01 用户点题："让决策模型在点天赋时理解天赋作用"）：
 *    `talents.mjs` 把候选节点交给模型时，**喂的只有位置 + 颜色三档**
 *    （`chooseTalentNode` 里那句「候选i: 位于画面 (x%, y%)」）。
 *    模型于是变成一个**按坐标盲选**的按钮工：它知道"哪个格现在可以按"，
 *    却完全不知道按下去会把**最大生命**+25% 还是把**换弹时间**砍 10%、
 *    还是**多开一个装备槽**。于是"保守求生"和"极限输出"在它眼里长得一模一样，
 *    换任何一句培养目标都换不出不同的选择 —— 那一层其实没在决策，只是换了个皮的 `fresh[0]`。
 *    这一层补的就是：**每个候选是什么天赋、加什么效果**。
 *
 * 数据来源：official-florrio.fandom.com/wiki/Talents（florr.io 官方 wiki，2026-10-01 查）
 *   —— 10 条天赋主线（Loadout / Reload / Rotation / Health / Medic / Summoner /
 *      Sharp Edges / Poison / Antennae / Reach / Duplicator / Magnetism / Second Chance / Craft…），
 *   每条主线按**稀有度**阶梯（Common→Unusual→Rare→Epic→Legendary→Mythic→Ultra→Super→Eternal）
 *   逐级涨价、逐级加强；**稀有度越高，该级的升级成本也越高**（wiki 明确写了
 *   "Talents with costs below are its base"，并给了例算：Super Health 若已有 Legendary，
 *   需 Mythic(17)+Ultra(20)+Super(21)=58 TP）。
 *
 * ⚠️ 这套表是**"作用说明"，不是"布局表"**：florr 天赋树会随版本改版重排（2026-10-01 就刚刷过
 *    一次），所以这里**不**按"第几列 = 哪条主线"做精确映射（那样一改版就全错、还静默）。
 *    用法是两档（见 `laneHint()` 与 `describeNode()`）：
 *      · 给模型的**背景知识**（模型自己看图判断它在哪条支路上，这里只告诉它各支路的用途）；
 *      · 名字/支路**认出来了**时，把这一条的**确切作用**写进候选描述里。
 *    认不出来就老实说"认不出"，绝不瞎编一条作用去误导模型。
 */

/**
 * 天赋主线（florr.io 官方 wiki 的类别顺序）。
 * `tag` 用来跟培养目标对上口径（daemon 里的 goal 说的是"生存 / 输出 / 核心 / 基础"这些词）。
 */
export const TALENT_LANES = [
  {
    key: "loadout", names: ["loadout", "槽位", "卡槽"],
    tag: "功能",
    effect: "解锁更多装备槽（第 6~10 个花瓣位），每级 3 TP 起",
  },
  {
    key: "antennae", names: ["antennae", "antenna", "视野"],
    tag: "功能",
    effect: "增加视野范围（+25% / 累计 +100%），视野大了更早看到怪、少挨背刺",
  },
  {
    key: "reach", names: ["reach", "伸展", "攻击距离"],
    tag: "输出",
    effect: "花瓣攻击/伸展距离 +50（逐级叠加，配 Third Eye 会非常远）",
  },
  {
    key: "duplicator", names: ["duplicator", "复制", "分裂"],
    tag: "输出",
    effect: "给至少有 2 个副本的花瓣多一份副本（高阶会开始影响 Unique/Eternal）",
  },
  {
    key: "magnetism", names: ["magnetism", "magnet", "磁力", "拾取"],
    tag: "功能",
    effect: "拾取范围 +1000（存活时生效）—— 刷怪效率的关键一条，落地即捡",
  },
  {
    key: "reload", names: ["reload", "冷却", "换弹"],
    tag: "输出",
    effect: "花瓣换弹/冷却时间逐级减少（-10%…），并把交换下限从 2.5s 一路压到 0s",
  },
  {
    key: "rotation", names: ["rotation", "旋转", "转速"],
    tag: "输出",
    effect: "花瓣旋转/挥舞速度提升 → 单位时间出手次数变多（覆盖面 DPS）",
  },
  {
    key: "health", names: ["health", "petal health", "血量", "生命"],
    tag: "生存",
    // wiki：Common 100%→115%，每级 +2 TP（2/3/4/5/6/7/8/9…）
    effect: "花瓣/本体最大生命按百分比提升（普通级 100%→115%，逐级 +2 TP）",
  },
  {
    key: "medic", names: ["medic", "治疗", "回血"],
    tag: "生存",
    effect: "治疗量 +10%/级（每级 1 TP 起，影响被你的花瓣治疗的队友）",
  },
  {
    key: "secondchance", names: ["second chance", "复活", "第二条命"],
    tag: "生存",
    effect: "给一次额外存活机会（死亡时保命），是硬生存的核心节点",
  },
  {
    key: "summoner", names: ["summoner", "召唤物", "召唤"],
    tag: "生存",
    effect: "召唤物血量 +10%/级（配召唤类 build 才是正收益）",
  },
  {
    key: "sharpedges", names: ["sharp edges", "sharp edge", "碰撞", "体伤", "撞击"],
    tag: "输出",
    effect: "碰撞（贴脸）伤害提升 —— 近战/贴怪 build 的主要输出",
  },
  {
    key: "poison", names: ["poison", "毒", "毒伤"],
    tag: "输出",
    effect: "毒伤害提升（毒 build 的主要输出，配毒花瓣才吃满）",
  },
  {
    key: "craft", names: ["craft", "合成", "和卡"],
    tag: "经济",
    effect: "和卡相关：失败保底经验 / 合成成功率 / 合成产物最高等级",
  },
];

/** 各 tag 对应的"选它图什么"，写进 prompt 让模型能跟 goal 对上口径。 */
export const TAG_GOALS = {
  生存: "提高活得久的能力（血/治疗/复活/视野）",
  输出: "提高打死怪的速度（伤害/冷却/距离/毒/碰撞）",
  功能: "解锁上限或提效率（槽位/拾取/复制）",
  经济: "让升级和合成更快（经验/成功率/等级上限）",
};

/** 按名字（中/英，大小写不敏感）查到主线。认不出就返回 null —— **绝不猜**。 */
export function laneOf(name) {
  const s = String(name || "").trim().toLowerCase();
  if (!s) return null;
  return TALENT_LANES.find((l) => l.names.some((n) => s === n || s.includes(n))) || null;
}

/**
 * 候选描述：把"这是什么天赋 + 加什么效果"写成一句人话。
 * 认不出名字时返回 `null` —— 调用方就必须老实退回"只报位置"，而不是编一条作用塞给模型。
 *
 * @param {{cx?:number, cy?:number, w?:number, h?:number}} node
 * @param {string} [name]  节点名（未来接 OCR/命名钩子时用；现在多数帧拿不到，传 undefined 很正常）
 * @param {{x?:number,y?:number,w?:number,h?:number}} [prereq]  它左边的**前置**节点（可选）
 */
export function describeNode(node, name, prereq) {
  const lane = laneOf(name);
  if (!lane) return null;                       // 认不出名字 → 老实返回 null，让调用方退回"只报位置"
  // ⚠️ 这里报的是**像素位置**（`chooseTalentNode` 里 cx/cy 就是整图像素，它自己会再换算成百分比），
  //    所以上面那一行用像素；别在这里换算，免得两处口径打架。
  const at = node && node.cx != null
    ? `（画面 ${Math.round((node.cx / Math.max(1, node.width || 1)) * 100)}% 处）` : "";
  const pr = prereq && prereq.cx != null
    ? `；它的前置（左边同一条支路上已点亮的那级）在 (${Math.round(prereq.cx)}, ${Math.round(prereq.cy)})`
    : "";
  return `${lane.names[0]}（${lane.tag}：${lane.effect}）${at}${pr}`;
}

/** 给 prompt 用的"天赋主线速查"：让模型知道各支路分别管什么，好按 goal 对口径。 */
export function laneHint() {
  return "florr.io 天赋树里**各条支路的作用**（点开一个节点会解锁它这一条支路上更靠右/更靠后的下一级）：\n"
    + TALENT_LANES.map((l) => `  · ${l.names[0]}（${l.tag}）：${l.effect}`).join("\n")
    + "\n（各支路会随版本改版重排，以画面里实际图标为准；上面这张表只用来帮你按作用判断。）";
}
