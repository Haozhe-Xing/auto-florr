// ego-game-daemon / loadout.mjs —— 选卡组装配。
//
// 职责边界（用户明确划的）：
//   · **合成交给玩家** —— 消耗材料、赌成功率，是玩家的决策，这里一行都不碰。
//   · **选哪 5 张上场，由这里负责** —— 这是可以按规则+经验判断的事，而且判断错了当场就能改回来。
//
// 为什么"选卡"值得自动化：实测配卡对存活时长的影响比走位还大 ——
// 全输出配置遇到高爆发怪/玩家会瞬间被秒（攻略共识：至少留 1~2 个治疗或高耐久防御）。
// 但是"哪张更强"不能只看稀有度：5 张同阶输出卡打不过"4 输出 + 1 回血"。
//
// 这个文件分两层：
//   纯函数（rarityRank / roleOf / chooseLoadout）—— 可以被单测钉死，不碰浏览器
//   带 IO 的（identifyPetals / readLoadout / assignLoadout）—— 截图 + 拖拽
//
// 坐标从哪来？**不再要求注册表预先量好**：格子位置由 ego-ui-locate 现找
// （模型说"底部那一排卡组槽位"，像素给出每一格的精确位置），注册表里的
// 实测值只当提示。所以换一个新游戏也能直接换装，不必先量一遍。

// hover 读卡要读**当帧**那张截图的字节，但 `fsp` 在 autoEquip 里是局部量（模块作用域够不着），
// 所以这里顶层再引一份（autoEquip 内部的那个是同名局部，会正常遮蔽，不用改它）。
import fsp from "node:fs/promises";
import { cropToBase64, decodePng, countColor } from "../../ego-browser-core/scripts/pixels.mjs";
import { makeContext } from "../../ego-ui-locate/scripts/targets.mjs";
import { askCrop } from "./review.mjs";
// 真实强度分：让配装在同稀有度内按"战斗数值"排，而不只是看稀有度（玩家 2026-09-22 要求）。
// 只在 chooseLoadout 里作为排序依据，绝不改变"上场哪 N 张"的硬规则（保命卡保底等）。
import { lookupPetalPower, loadPetalStats } from "./petalstats.mjs";

const hex = (c) => (c ? "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("") : "-");

// ---------------------------------------------------------------- 稀有度

/** florr.io 的稀有度阶梯（从低到高）。Squares 是特殊卡，单独当作最高优先。 */
export const RARITIES = ["common", "unusual", "rare", "epic", "legendary", "mythic", "ultra", "super", "eternal", "unique"];

const RARITY_ALIAS = {
  common: "common", 普通: "common", 绿: "common", 绿色: "common",
  unusual: "unusual", 罕见: "unusual", 黄: "unusual", 黄色: "unusual",
  rare: "rare", 稀有: "rare", 蓝: "rare", 蓝色: "rare",
  epic: "epic", 史诗: "epic", 紫: "epic", 紫色: "epic",
  legendary: "legendary", 传奇: "legendary", 红: "legendary", 红色: "legendary",
  mythic: "mythic", 神话: "mythic", 青: "mythic", 青色: "mythic",
  ultra: "ultra", 究极: "ultra", 粉: "ultra", 粉色: "ultra",
  super: "super", 超级: "super", 超级的: "super",
  eternal: "eternal", 永恒: "eternal",
  unique: "unique", 唯一: "unique",
};

/**
 * 稀有度阶梯 / 别名 / 底色 / 角色词表 —— **全部可被注册表覆写**。
 *
 * 这些表原本是 florr.io 专属（稀有度叫 common→unique、花瓣名是玫瑰/仙人掌…）。
 * 换一个应用时，只要在 `def.loadout` 里给同名的一张表，整套"自动装配"的决策逻辑
 * 就能照搬过去，不必改一行代码；不给就用 florr 的默认值（行为完全不变）。
 *
 * 可覆写的键：`rarities` / `rarityAlias` / `rarityColors` / `uiSurface` / `roleWords`。
 */
export function loadoutRules(opts = {}, def = null) {
  const L = (def && def.loadout) || {};
  const pick = (k, fb) => opts[k] ?? L[k] ?? fb;
  return {
    rarities: pick("rarities", RARITIES),
    rarityAlias: pick("rarityAlias", RARITY_ALIAS),
    rarityColors: pick("rarityColors", RARITY_COLORS),
    uiSurface: pick("uiSurface", UI_SURFACE),
    roleWords: pick("roleWords", ROLE_WORDS),
    minHeal: pick("minHeal", 1),
    maxUtility: pick("maxUtility", 1),
    // 主槽数量：下标 `0..primary-1` 是会参战的那一排，之后的是"备用栏"。
    // florr.io 是两排共 10 格、上排 5 个大槽参战，所以默认 5。
    // 没有主/副之分的游戏把它设成与 slots 相等（≥ slots 时这套逻辑整体不生效）。
    primary: pick("primary", 5),
  };
}

export function rarityRank(r, rules = null) {
  const rarities = rules?.rarities ?? RARITIES;
  const alias = rules?.rarityAlias ?? RARITY_ALIAS;
  const k = alias[String(r || "").trim().toLowerCase()];
  const i = rarities.indexOf(k);
  return i < 0 ? -1 : i;   // -1 = 认不出来，排最后（不能默认成 common 之外的东西）
}

// ---------------------------------------------------------------- 稀有度：靠「格子底色」读
//
// 为什么不能只信模型：真机实测 —— 把每个花瓣格子裁出来问模型，它**名字认得很准**，
// 但**稀有度每一格都回 "common"**（包括明明摆在「稀有」分组里的刺）。稀有度全一样，
// rarityRank 就排不了序，chooseLoadout 只能把同阶的卡来回换 —— 表现为
// 「明明背包里有更高阶的卡，配装却一直不换上」。这就是玩家报的那个 bug 的根因。
//
// 确定性信号在哪：florr.io 用**格子底色**编码稀有度（格子中间的**图标**是花瓣自己的颜色，
// 玫瑰图标永远是粉的、刺永远是黑三角 —— 所以**绝不能采样格子中心**，那是图标不是稀有度）。
// 底色来自官方配色，并已在真机截图上用颜色连通块验证过（罕见=黄、稀有=靛蓝 都能整块命中）。
//
// 永恒/唯一 的底色没有可靠来源，**故意不填**：宁可读不出（→ 不动），也不瞎猜（→ 误换）。
export const RARITY_COLORS = {
  common: [0x7e, 0xef, 0x6d],     // 绿
  unusual: [0xff, 0xe6, 0x5d],    // 黄
  rare: [0x4d, 0x52, 0xe3],       // 靛蓝
  epic: [0x86, 0x1f, 0xde],       // 紫
  legendary: [0xde, 0x1f, 0x1f],  // 红
  mythic: [0x1f, 0xdb, 0xde],     // 青
  ultra: [0xff, 0x2b, 0x75],      // 粉
  super: [0x2b, 0xff, 0xa3],      // 薄荷
};

// 面板/背景自身的底色。采到它们说明这一格没采到花瓣砖，必须排除 ——
// 否则**空槽位**会被当成「稀有」：面板蓝 (#6090d0) 离 rare 锚点最近（实测）。
const UI_SURFACE = [
  [0x60, 0x90, 0xd0],   // 背包面板底色
  [0x40, 0x70, 0xa0],   // 面板边框/更深一档
  [0x80, 0x80, 0x80],   // 面板灰
];
const _d2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

/**
 * 采样一个格子的**底色**（稀有度信号），返回 `{ rgb, share }` 或 null。
 *
 * 关键取舍：
 *   · 只取格子**正中**那一小块（默认 46px，见 opts.inner）—— 真机格子约 50x50，
 *     boxSize 却是 64，取整块会把四角的面板蓝卷进来；取正中就全是格子砖。
 *   · 跳过 近白(文字高光) / 近黑(图标) / 近中性灰(灰底)，剩下的取**出现最多**的颜色。
 *     格子砖面积(~1800px²) > 图标面积(~700px²)，所以取众数天然选到砖色而不是图标色
 *     —— 这一点很重要：叶子/玉米/仙人掌的图标本身就是绿/黄，靠"众数"才能不被带偏。
 */
export function tileFillColor(img, box, opts = {}) {
  if (!img?.data || !box || !img.width) return null;
  const inner = opts.inner ?? 46;
  const [x0, y0, x1, y1] = box;
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  const h = inner / 2;
  const bx0 = Math.max(0, Math.round(cx - h)), bx1 = Math.min(img.width, Math.round(cx + h));
  const by0 = Math.max(0, Math.round(cy - h)), by1 = Math.min(img.height, Math.round(cy + h));
  const cnt = new Map();
  let tot = 0;
  for (let y = by0; y < by1; y++) {
    for (let x = bx0; x < bx1; x++) {
      const o = (y * img.width + x) * img.bpp;
      const r = img.data[o], g = img.data[o + 1], b = img.data[o + 2];
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      if (mx > 225 && mn > 195) continue;   // 近白：文字/高光
      if (mx < 70) continue;                // 近黑：花瓣图标
      if (mx - mn < 45) continue;           // 近中性灰：面板灰底
      const k = `${r >> 3 << 3},${g >> 3 << 3},${b >> 3 << 3}`;
      cnt.set(k, (cnt.get(k) || 0) + 1); tot++;
    }
  }
  if (!tot) return null;
  const [k, n] = [...cnt.entries()].sort((a, b) => b[1] - a[1])[0];
  return { rgb: k.split(",").map(Number), share: n / tot };
}

/**
 * 底色 → 稀有度。离所有锚点都太远、或本身就是面板底色 → null（**宁缺勿错**）。
 *
 * maxDist 默认 60：格子砖的量化误差 ≤ 每通道 7（`>>3<<3`）→ 到锚点距离 ≤ ~12，
 * 所以 60 对真砖绰绰有余；而面板蓝到最近的 rare 锚点是 67 > 60，正好被挡在外面。
 */
export function rarityFromColor(rgb, opts = {}) {
  if (!rgb) return null;
  const maxDist = opts.maxDist ?? 60;
  // 色板和"面板底色"都可被注册表覆写：换一个应用只要量一遍它的格子底色就能复用这套读法。
  const colors = opts.rarityColors ?? RARITY_COLORS;
  const surface = opts.uiSurface ?? UI_SURFACE;
  for (const ui of surface) if (_d2(rgb, ui) <= 40 * 40) return null;
  let best = null, bestD = Infinity;
  for (const [name, col] of Object.entries(colors)) {
    const d = _d2(rgb, col);
    if (d < bestD) { bestD = d; best = name; }
  }
  return bestD <= maxDist * maxDist ? best : null;
}

// ---------------------------------------------------------------- 角色分类

/**
 * 花瓣按作用分类。名称表来自**游戏内实测的中文名**（截图里认出来的）+ 中文攻略里的别名：
 *   实测：基本 / 玫瑰 / 刺 / 米 / 轻 / 石头 / 豌豆 / 玉米
 *   攻略：基本 Basic、轻 Light、尖刺 Stinger、豌豆 Peas、大米 Rice、沙子 Sand、爪子 Claw（输出）；
 *        玫瑰 Rose、叶子 Leaf、仙人掌 Cactus、岩石 Rock、玉米 Corn、大丽花 Dahlia、丝兰 Yucca、
 *        海星 Starfish、罗勒 Basil、棉花 Cotton、海绵 Sponge（生存/治疗）；
 *        泡泡 Bubble、触角 Antennae、更快 Faster、重 Heavy、盐 Salt、磁铁 Magnet、幸运草 Clover、空气 Air（功能）。
 * 分类只需要**够用**，不追求穷尽：认不出来的按 offense 处理（绝大多数花瓣确实是输出），
 * 但"回血/防御"这两类必须认准 —— 因为"至少留一个保命卡"是唯一硬规则。
 *
 * ⚠️⚠️ **这张表只认中文 + 英文，它对"游戏界面语言"是硬依赖**（2026-09-23 实测翻过车）：
 * florr.io 的语言存在 **localStorage `florrio_lang`** 里（当前实测值形如 `pt_BR`），
 * 与 `navigator.language` **无关**；一旦它被改成第三种语言，`roleOf` 对**整副卡组**都会退化成
 * `offense`（因为葡语名和这里的英文/中文词**没有任何公共子串**：Rosa/Folha/Pedra/Milho/
 * Ferrão/Trevo/Pólen… 一个都不匹配），于是 `minHeal` 这条**唯一硬约束被静默架空** ——
 * 不报错、不进告警，只是保命卡不再被选进来。
 * 实测对照（同一份 roleOf）：中文 14 个名 → 4 种角色 ✅ / 英文同义名 → 4 种 ✅ /
 * **葡语名 → 1 种（全 offense）❌**。同期死亡率 **0.64/h → 3.05/h（4.8×）**。
 * 唯一"救回来"的路径是 VLM 自己把葡语名翻成英文（日志里 `plan` 出现过 `rose/leaf/cactus/corn`），
 * 所以坏起来是**时好时坏**（有时保命卡在、有时全是输出），比彻底坏更难发现。
 * **防复发**：① 别让界面语言漂（可加 `ensureStorage florrio_lang` 钉死，见 games.json entry）；
 * ② 想彻底语言无关就得让这层改成"按像素/图标"或补多语言词表。改语言后**必须**重跑本文件的角色断言。
 *
 * `heal` 和 `defense` 在决策里是同一类（保命卡）：回血的目的是活着，高耐久/加血上限/护盾也是。
 */
const ROLE_WORDS = {
  heal: [
    "rose", "leaf", "yucca", "starfish", "dahlia", "basil", "coral", "cotton",
    "玫瑰", "叶子", "叶", "丝兰", "海星", "大丽花", "罗勒", "珊瑚", "回血", "治疗",
  ],
  defense: [
    "cactus", "rock", "heavy", "soil", "shell", "sponge", "corn", "plank",
    "仙人掌", "石头", "岩石", "重", "土", "贝壳", "海绵", "玉米", "木板", "护盾", "防御", "血量",
  ],
  utility: [
    "faster", "magnet", "web", "pincer", "clover", "air", "antennae", "yin", "jelly", "poo", "honey",
    "dandelion", "compass", "bulb", "powder", "bubble", "salt",
    "更快", "加速", "磁铁", "蛛网", "蜘蛛网", "螫针", "幸运草", "空气", "触角", "阴阳", "果冻", "便便",
    "蜂蜜", "蒲公英", "指南针", "灯泡", "粉末", "泡泡", "盐", "转速", "拾取", "减速",
  ],
};

export function roleOf(name, rules = null) {
  const n = String(name || "").toLowerCase();
  if (!n) return "offense";
  const words = rules?.roleWords ?? ROLE_WORDS;
  for (const [role, list] of Object.entries(words)) {
    if (list.some((w) => n.includes(w))) return role;
  }
  return "offense";
}

// ---------------------------------------------------------------- 主槽 / 副槽
//
// florr.io 底部卡组栏是**两排共 10 格**：
//   · 上排 5 个大格子 = **主槽**（primary）—— 花瓣绕着角色转，**会攻击、会回血**；
//   · 下排 5 个小格子 = **副槽**（secondary / 备用栏）—— **完全不参战**，
//     只有按数字键把它跟正上方的主槽交换时才生效。
// （Wiki 口径："a petal in a secondary slot can be switched with the petal in the primary
//   slot directly above"；中文攻略："只有拖到上方装备槽的花瓣才会参与战斗"。）
//
// 所以"最强的卡落在副槽"等于这一张白带 —— 玩家报的就是这个：最高等级的卡被放进了副槽。
//
// 槽位下标的口径：`ui.loadoutSlots` 是 row-major，**上排在前**（y 更小），
// 所以主槽就是下标 `0..primary-1`（`[18] 注册表不变量` 这条单测钉住了这个顺序）。
// 换一个应用只要在 `def.loadout.primary` 里给出主槽个数即可；≥ 槽位数 = 不分主副（行为不变）。

const ROLE_CN = { heal: "回血", defense: "防御", offense: "输出", utility: "功能" };

/** 归一化"身上这张卡"的三种状态：看不见的空位 / 有卡但认不出 / 认出来了 */
const norm = (c) => {
  if (!c) return null;
  if (c.empty === true) return null;              // 明确是空槽位 → 当空位处理
  if (!c.name) return { unreadable: true };       // 有卡但认不出 → 什么都不做
  return { name: c.name, rarity: c.rarity ?? null };
};

/**
 * 校验模型给的「哪几张进主槽」。
 *
 * 模型返回的东西**一律当不可信输入**处理：编号越界、重复、个数不对、给了没见过的名字，
 * 全部返回 null（= 没答），调用方退回纯代码排序。**绝不部分采纳** ——
 * 半套方案比没有方案危险（会把"主槽第 5 格该放谁"变成随机）。
 *
 * 元素可以是**编号**（推荐）也可以是**花瓣名**（模型有时会写名字）；名字按
 * `name(rarity)` 里的 name 匹配，同名多张时按出现顺序依次占用。
 *
 * @returns {number[]|null} 长度正好 primary 的下标数组；不合格 → null
 */
export function normalizePriority(order, plan = [], { primary = 5 } = {}) {
  if (!Array.isArray(order) || !plan.length || primary <= 0) return null;
  const usedIdx = new Set();
  const nameCursor = new Map();
  const out = [];
  for (const v of order) {
    let i = -1;
    const n = Number(v);
    if (Number.isInteger(n) && String(v).trim() !== "") {
      if (n >= 0 && n < plan.length) i = n;
    } else if (v != null) {
      // 按名字匹配：同名可能有好几张（玩家确实会带重复的花瓣），用游标依次占用
      const want = String(v).trim().toLowerCase();
      const seen = nameCursor.get(want) ?? 0;
      for (let k = seen; k < plan.length; k++) {
        if (String(plan[k]?.name || "").toLowerCase() === want) { i = k; nameCursor.set(want, k + 1); break; }
      }
    }
    if (i < 0 || usedIdx.has(i)) return null;
    usedIdx.add(i);
    out.push(i);
  }
  return out.length === primary ? out : null;
}

/**
 * 按优先级顺序重排 plan：order 里点名的排到最前（= 该进主槽），其余保持原顺序跟在后面。
 * order 非法就原样返回（调用方已经用 normalizePriority 先验过了，这里是双保险）。
 */
export function orderPicks(plan = [], order = null) {
  if (!Array.isArray(order) || !order.length) return plan.slice();
  const head = order.filter((i) => Number.isInteger(i) && i >= 0 && i < plan.length);
  const tail = plan.map((_, i) => i).filter((i) => !head.includes(i));
  return [...head.map((i) => plan[i]), ...tail.map((i) => plan[i])];
}

/**
 * 硬规则兜底：**主槽里必须至少有一张回血/防御**。
 *
 * 为什么模型说了还敢改：副槽里的回血**不生效**（见上面主/副槽的说明），
 * 所以"模型把唯一的治疗卡放到副槽"不是风格差异，是**把唯一的硬规则关掉**。
 * 触发时只换掉模型主槽名单里的最后一名（改动最小），并把 forced=true 交给调用方记账。
 */
export function enforceGuardInPrimary(plan = [], { primary = 5 } = {}) {
  const isGuard = (p) => p?.role === "heal" || p?.role === "defense";
  if (primary <= 0 || primary > plan.length) return { plan: plan.slice(), forced: false };
  if (plan.slice(0, primary).some(isGuard)) return { plan: plan.slice(), forced: false };
  const gi = plan.findIndex(isGuard);
  if (gi < 0) return { plan: plan.slice(), forced: false };   // 压根没有保命卡，无从强制
  const out = plan.slice();
  const last = primary - 1;
  const tmp = out[gi]; out[gi] = out[last]; out[last] = tmp;
  return { plan: out, forced: true };
}

/**
 * 硬规则兜底：**主槽里不许留着比副槽更弱的卡**（稀有度单调）。
 *
 * 为什么必须加这一闸（2026-09-23 实测，玩家报的"卡组不是最优"就是这个）：
 *   主槽才参战、副槽不参战（见上面"主槽 / 副槽"）。而 3b 模型**根本不看稀有度** ——
 *   它给的名单两次都把史诗挤到副槽、让稀有卡占着主槽：
 *     · 一轮：order=[6,9,10,11,1,2] → 主槽 4 张 rare + 2 张 epic，4 张 epic 窝在副槽；
 *     · 另一轮：order=[0,1,5,9,10,11] → leaf/mystery/pearl 三张 epic 全在副槽（不参战），
 *       主槽却是 corn/bee/light/basic 四张 rare。
 *   这不是风格差异，是**白白少掉几份史诗输出**，而且日志里一切正常、不报错。
 *
 * 为什么只做"最小对调"而不是整个退回代码排序：模型在**同稀有度内**的判断是有价值的
 * （它认得出卡名和角色），全盘推翻等于把它那点价值也扔了。所以只把"主槽最弱的那张"
 * 和"副槽最强的那张"反复对调，直到单调成立 —— 跨稀有度的错被纠掉，同阶顺序保留。
 *
 * 三条不换的保险（每条都对应一个踩过的坑）：
 *   · 稀有度读不出来（rank=-1）**不换** —— "任何卡都比它强"是最危险的误换；
 *   · 主槽里**最后一张保命卡**不换走 —— 否则把唯一的硬约束（副槽不回血）关掉了；
 *   · 副槽里没有更强的卡就**什么都不做**。
 *
 * @returns { plan, forced, why }  forced=true 表示确实推翻了模型的排序（要记账）
 */
export function enforceRarityMonotonic(plan = [], { primary = 5, rules = null } = {}) {
  const out = plan.slice();
  if (primary <= 0 || primary >= out.length) return { plan: out, forced: false, why: "" };
  const isGuard = (p) => p?.role === "heal" || p?.role === "defense";
  const rk = (p) => rarityRank(p?.rarity, rules);
  const swaps = [];
  for (;;) {
    const guardN = out.slice(0, primary).filter(isGuard).length;
    // 主槽里最该让位的那一张（稀有度最低）。最后一张保命卡不许动。
    let hi = -1;
    let hiR = Infinity;
    for (let i = 0; i < primary; i++) {
      if (isGuard(out[i]) && guardN <= 1) continue;
      const r = rk(out[i]);
      if (r < hiR) { hiR = r; hi = i; }
    }
    // 副槽里最该上来的那一张（稀有度最高）
    let lo = -1;
    let loR = -Infinity;
    for (let j = primary; j < out.length; j++) {
      const r = rk(out[j]);
      if (r > loR) { loR = r; lo = j; }
    }
    // 认不出稀有度就别动（-1 不是"最弱"，是"不知道"）
    if (hi < 0 || lo < 0 || hiR < 0 || loR < 0 || hiR >= loR) break;
    const weak = out[hi];
    const strong = out[lo];
    out[hi] = strong;
    out[lo] = weak;
    swaps.push(`「${strong?.name}」(${strong?.rarity ?? "?"}) 提到主槽，「${weak?.name}」(${weak?.rarity ?? "?"}) 让到副槽`);
  }
  return { plan: out, forced: swaps.length > 0, why: swaps.join("；") };
}

/**
 * 让模型决定「哪几张进主槽」—— **主槽/副槽这一层决策交给大模型**。
 *
 * 为什么这一层值得问模型：纯代码只会按稀有度排队，但"该不该参战"不只看稀有度 ——
 * 转速/磁铁这类功能卡放副槽也不亏，而回血/防御**必须**留在主槽（副槽不回血），
 * 这些是语义判断，模型比"稀有度降序"可靠。
 *
 * 分工（与整条链一致：**像素/代码提议，模型复核，纯函数把关**）：
 *   · 上场哪 10 张 = chooseLoadout（纯代码，硬规则在这：保命卡保底、功能卡限流）
 *   · **这 10 张谁进主槽 = 模型**（这里）
 *   · 模型给的名单必须过 normalizePriority + enforceGuardInPrimary 才生效
 *
 * ⚠️ 答不出来（超时 / JSON 坏 / 编号不合法）一律返回 `order: null`，
 *    调用方退回纯代码排序。**不把"没答"当成"模型反对"**。
 *
 * @returns {{order:number[]|null, source:string, why:string, raw:any, forced:boolean}}
 */
export async function reviewSlotPriority(vlm, provider, img, box, plan = [], opts = {}) {
  const n = plan.length;
  const primary = Math.max(0, Math.min(opts.primary ?? 5, n));
  if (!vlm?.call || !provider || !img?.width || !n) return { order: null, source: "code", why: "没有可用的 VLM 或没有方案", raw: null, forced: false };
  if (primary <= 0 || primary >= n) return { order: null, source: "code", why: "没有主/副槽之分，不需要模型决策", raw: null, forced: false };
  if (!box) return { order: null, source: "code", why: "没有卡组栏的裁剪范围", raw: null, forced: false };

  const list = plan.map((p, i) => `${i}=${p.name}${p.rarity ? `(${p.rarity})` : ""}${ROLE_CN[p.role] ? `／${ROLE_CN[p.role]}` : ""}`).join("、");
  const prompt = (opts.slotPriorityPrompt ?? DEFAULT_SLOT_PRIORITY_PROMPT)
    .replaceAll("{n}", String(n))
    .replaceAll("{primary}", String(primary))
    .replaceAll("{list}", list);
  const o = await askCrop(vlm, provider, img, box, prompt, { scale: opts.scale ?? 2 });
  const raw = Array.isArray(o?.primary) ? o.primary : null;
  if (!raw) return { order: null, source: "code", why: "模型没给出主槽名单（答 null / 超时 / JSON 坏）", raw: o, forced: false };
  const order = normalizePriority(raw, plan, { primary });
  if (!order) return { order: null, source: "code", why: `模型给的名单不合格（要 ${primary} 个互不相同的编号）：${JSON.stringify(raw)}`, raw, forced: false };
  return { order, source: "model", why: "", raw, forced: false };
}

const DEFAULT_SLOT_PRIORITY_PROMPT =
  '这是游戏《florr.io》底部卡组栏的截图（已放大）。它有两排格子：'
  + '**上面一排 5 个大格子 = 主槽**（里面的花瓣会绕着角色转，会攻击、会回血）；'
  + '**下面一排 5 个带数字的小格子 = 副槽／备用栏**（里面的花瓣**不攻击也不回血**，'
  + '只有按数字键把它换到主槽才生效）。所以把最强的花瓣放进副槽 = 这一张白带了。\n'
  + '我准备上场这 {n} 张花瓣（编号从 0 开始）：{list}\n'
  + '请决定**哪 {primary} 张应该放进主槽**（直接参战），其余的进副槽。'
  + '考虑：稀有度/伤害越高的越该参战；**治疗和防御类必须至少留 1 张在主槽**（副槽里的回血不生效）；'
  + '转速、磁铁这类功能卡放副槽也不亏。\n'
  + '只输出 JSON，不要解释：{"primary": [<编号>, ...]}。'
  + '要求：正好 {primary} 个编号，互不相同，都在 0..{n} 之间；不确定就输出 {"primary": null}。';

// ---------------------------------------------------------------- 纯决策

/**
 * 把"已选好的 N 张"落到 N 个槽位上，并算出"需要改哪几格"。
 *
 * 单独抽出来（而不是埋在 chooseLoadout 里）是因为**这一步要能重跑**：
 * 主槽/副槽的顺序由模型定（reviewSlotPriority），模型给完名单之后要用**新的顺序**
 * 再算一遍落位和改动，而"上场哪 N 张"不用重算。所以落位必须是一个纯函数、可重复调用。
 *
 * 落位规则：
 *   ① **按「同名同稀有度」对齐**（不是按下标）—— 玩家槽位顺序和我们 plan 的顺序不一定一样，
 *      按下标比会把"位置不同"误报成"卡变了"，于是每轮都拖动一遍。对齐后是幂等的：跑第二遍零改动。
 *   ② **主槽优先**（见上面"主槽 / 副槽"）：下标 0..primary-1 那几格必须站最强的卡。
 *      对齐会把"已经在位的卡"留在原格，于是典型事故是——主槽 5 格被旧卡占住、
 *      副槽空着，结果背包里最强的卡全被填进副槽。所以对调一轮修回来。
 *   ③ **只放行"确实变好"的改动**（升级 / 补保命卡）。
 *
 * @param picked  plan（已按优先级排好：前 primary 张 = 想放进主槽的）
 * @param current 槽位上现役的识别结果（identifyPetals 的输出，长度 ≥ picked.length）
 * @param opts { primary, rules }
 */
export function assignSlots(picked = [], current = [], opts = {}) {
  const slotN = picked.length;
  const rules = opts.rules || null;
  // 主槽数量。≥ 槽位数 = 不分主副 → 下面那段对调整体不生效，行为与老代码完全一致。
  const primaryN = Math.max(0, Math.min(opts.primary ?? 5, slotN));
  const keyOf = (p) => `${String(p?.name || "").toLowerCase()}|${String(p?.rarity || "").toLowerCase()}`;
  const curSlots = (current || []).slice(0, slotN).map(norm);   // 只看我们计划用到的槽位数

  const placed = new Array(slotN).fill(null);    // placed[i] = 该槽位最终应该是什么
  const taken = new Set();                       // 已被用掉的 picked 下标
  const spare = [];                              // 玩家槽位上"用不上"的位置，留给剩下的卡
  for (let i = 0; i < slotN; i++) {
    const have = curSlots[i];
    if (!have || have.unreadable) { spare.push(i); continue; }
    const j = picked.findIndex((p, k) => !taken.has(k) && keyOf(p) === keyOf(have));
    if (j >= 0) { placed[i] = picked[j]; taken.add(j); } else { spare.push(i); }
  }
  const leftover = picked.map((_, k) => k).filter((k) => !taken.has(k));
  spare.forEach((slot, k) => { if (leftover[k] !== undefined) placed[slot] = picked[leftover[k]]; });

  // ② 主槽优先：把"落在副槽的高优先级卡"和"占着主槽的低优先级卡"对调。
  //
  // ⚠️ 对调只是**意图**，不是"把卡搬下来"：下面的 changes 仍然只放行"确实变好"的那一条
  // （升级 / 补保命卡），所以实际效果是**最强的卡被提到主槽**，而"降级"那一半会被安全闸
  // 静默挡下（原格那张好卡留在副槽）。这是刻意的：主槽多一份输出是净收益，
  // 而"把好卡换下去"是我们绝不会做的事。于是这一轮之后卡组里可能出现同一张卡的副本 ——
  // 在 florr 里完全正常（背包本来就允许重复花瓣），而且副槽留副本本来就是它的用途。
  let primarySwaps = 0;
  if (primaryN > 0 && primaryN < slotN) {
    for (let guard = 0; guard < slotN * 2; guard++) {
      // 副槽里"最该进主槽"的那一张（优先级数字最小 = 最重要）
      let secSlot = -1, secPri = Infinity;
      for (let i = primaryN; i < slotN; i++) {
        const p = placed[i];
        if (!p) continue;
        const pri = picked.indexOf(p);
        if (pri >= 0 && pri < primaryN && pri < secPri) { secPri = pri; secSlot = i; }
      }
      if (secSlot < 0) break;
      // 主槽里"最该让位"的那一张（优先级数字最大 = 最不重要，且它本该待在副槽）
      let priSlot = -1, priPri = -1;
      for (let i = 0; i < primaryN; i++) {
        const p = placed[i];
        if (!p) continue;
        const pri = picked.indexOf(p);
        if (pri >= primaryN && pri > priPri) { priPri = pri; priSlot = i; }
      }
      if (priSlot < 0) break;
      const a = placed[secSlot]; placed[secSlot] = placed[priSlot]; placed[priSlot] = a;
      primarySwaps += 1;
    }
  }

  // ③ 只保留"确实变好"的改动
  const changes = [];
  const blocked = [];   // 本来可以改、但因为"认不出/缺稀有度"而不敢动的槽位
  for (let i = 0; i < slotN; i++) {
    const want = placed[i];
    if (!want) continue;
    const have = curSlots[i] || null;
    if (!have) { changes.push({ slot: i, from: null, to: want, reason: "空位" }); continue; }
    if (have.unreadable) { blocked.push({ slot: i, reason: "槽位上的卡认不出来，不动" }); continue; }
    if (keyOf(have) === keyOf(want)) continue;   // 就是同一张卡，别动
    // 只把 heal/defense 算"补保命卡"。原来写成 `want.role !== "offense"`，
    // 于是功能卡（utility，比如蒲公英）也会被打上"补保命卡"的标签 —— 误导玩家也误导日志；
    // 而它本来就是稀有度提升，走下面那条理由更准确。
    // 「补保命卡」只在**主槽**成立（2026-09-23 实测修的）。
    //   副槽不参战 —— 那里的回血/防御**根本不生效**，所以"为了一张副槽保命卡把史诗换成稀有"
    //   是纯粹的净损失：线上真出现过 `slot6 bee(epic) → 叶子(rare)，理由=补保命卡`。
    //   而 `roleFix` 的优先级又高于下面的"稀有度提升"，于是这类降级会被**放行**。
    //   primary 不生效时（primary<=0 或 >=槽位数 = 不分主副）保持老行为，避免改变语义。
    const inSecondary = primaryN > 0 && primaryN < slotN && i >= primaryN;
    const roleFix = !inSecondary
      && (want.role === "heal" || want.role === "defense") && roleOf(have.name, rules) === "offense";
    // 稀有度读不出来就当成"任何卡都比它强"是**最危险的误换**，所以必须有稀有度才算升级
    const better = have.rarity != null && have.rarity !== "" && rarityRank(have.rarity, rules) < want.rank;
    // 主槽优先的**例外通道**：这一格在主槽、而它现在装着的那张卡已经被安排到副槽了
    // （= 上面那次对调刚把它换下去）。这是一次"把好卡提上来"，不是降级。
    // 没有这条，"高优先级卡被提到主槽"这件事永远发不出去 —— 对主槽来说 want 未必比 have
    // 稀有度高，对副槽来说 want 比 have 低又会被当成降级挡掉，主槽优先就成了空话。
    const downSlot = primaryN > 0 && i < primaryN
      ? placed.findIndex((p, k) => k >= primaryN && p && keyOf(p) === keyOf(have))
      : -1;
    if (roleFix) {
      // 保命卡优先于"稀有度提升"当理由 —— 对玩家（和日志）来说这才是真正的原因
      changes.push({ slot: i, from: have, to: want, reason: "补保命卡" });
    } else if (better) {
      changes.push({ slot: i, from: have, to: want, reason: `稀有度提升 ${have.rarity} → ${want.rarity}` });
    } else if (downSlot >= 0) {
      changes.push({
        slot: i, from: have, to: want,
        reason: `主槽优先：把「${want.name}」提到主槽（「${have.name}」让到副槽#${downSlot + 1}）`,
      });
    } else if (have.rarity == null || have.rarity === "") {
      blocked.push({ slot: i, reason: `读不出「${have.name}」的稀有度，不敢换` });
    }
    // 既不是补保命卡、稀有度也没提升 → 不值得动玩家的搭配，跳过
  }

  const reason = changes.length
    ? `计划上场 ${slotN} 张（治疗/防御 ${picked.filter((p) => p.role === "heal" || p.role === "defense").length} 张），需改动 ${changes.length} 个槽位`
    : blocked.length
      ? `有 ${blocked.length} 个槽位认不出来（没动它们），其余无需改动`
      : "当前搭配已经是最优，无需改动";

  return { placed, changes, blocked, reason, primary: primaryN, primarySwaps };
}

/**
 * 从"背包里可用的花瓣 + 身上已经装着的花瓣"里选出该上场的 N 张。
 *
 * 规则（按优先级）：
 *   ① **至少留 minHeal 个治疗/防御** —— 唯一的硬约束。全输出会被瞬间秒杀，这是攻略和实测的共识。
 *   ② 其余空位按稀有度从高到低填（同阶时优先输出，输出才是升级速度来源）。
 *   ③ utility 最多 maxUtility 个 —— 转速/磁铁有用，但堆多了就是白占格子。
 *   ④ **只有严格更优才换**：避免每一步都在改玩家的搭配。同稀有度不换，除非是为了补硬约束。
 *
 * ⚠️ `current`（身上已装备的）**必须参与候选池**。踩过的坑：
 *   只看背包时，如果背包里没有更好的回血卡，保命卡的坑就没人填，于是
 *   "把 1 号槽的稀有回血换成传奇输出"会被算成一次升级 —— 等于亲手拆掉自己的保命卡。
 *   实测就是这么发生的（端到端测试里红色的那条）。身上那张卡永远是一个合法选项。
 *
 * @param candidates [{ id, name, rarity, slot }]  背包里可用的花瓣（id 用背包槽位号即可）
 * @param current    [{ name, rarity }]            当前已装备的（identifyPetals 的输出也行）
 * @param opts { slots, minHeal, maxUtility }
 */
export function chooseLoadout(candidates = [], current = [], opts = {}) {
  const slots = opts.slots ?? 5;
  const minHeal = opts.minHeal ?? 1;
  const maxUtility = opts.maxUtility ?? 1;
  // 稀有度阶梯 / 角色词表可被覆写（换应用时不必改代码）。opts.rules 一般是 loadoutRules() 的产物。
  const rules = opts.rules || null;

  // 真实强度分（花瓣战斗数值）：键为 `名字|稀有度` → { stats, ... } 的表，来自 petals.json。
  // 没有表（或这张卡没记录）→ power 一律 0，退化为"只看稀有度"；这层**永远是增强、不削弱**。
  // 排序口径（刻意保守，避免误把低稀有度强卡顶掉高稀有度卡）：
  //   ① 跨稀有度：只看稀有度（rank）；
  //   ② 同稀有度内：用真实强度分破平（数值更强的排前面）。
  // 这正是玩家要的"按真实强度排"的安全落点——解决的是"同阶卡谁更强"那一层，
  // 而不是推翻稀有度阶梯。
  const pStats = opts.petalStats || null;
  const powerOf = (p) =>
    pStats ? (lookupPetalPower(pStats, p.name, p.rarity, p.role || roleOf(p.name, rules)) ?? 0) : 0;

  // 归一化"身上这张卡"的三种状态：看不见的空位 / 有卡但认不出 / 认出来了（norm 见"主槽/副槽"一节）
  const equipped = (current || [])
    .map((c, i) => ({ i, c: norm(c) }))
    .filter(({ c }) => c && !c.unreadable)
    .map(({ i, c }) => ({ id: `slot:${i}`, slot: i, name: c.name, rarity: c.rarity, equipped: true }));

  // 候选池 = 背包 + 身上。但**同名同阶只算一次**，否则"身上那张"和"背包里那张"
  // 会各占一个名额、把别的卡挤出局（实测：light/sand 被挤掉，于是每轮都白改两个槽位）。
  // 重复时保留**背包那份**：这样 diff 阶段仍然能把它认成"已经在位"，
  // 同时玩家真的拥有两张同名卡时（背包里两个格子）仍然可以两张都上。
  const k = (p) => `${String(p?.name || "").toLowerCase()}|${String(p?.rarity || "").toLowerCase()}`;
  const bagKeys = new Set((candidates || []).filter((p) => p && p.name).map(k));
  const equippedKept = equipped.filter((p) => !bagKeys.has(k(p)));
  const raw = [...(candidates || []), ...equippedKept];
  const roleOrder = { heal: 0, defense: 0, offense: 1, utility: 2 };
  // ⚠️ 必须给**每张**候选卡一个唯一 id。踩过的坑（而且很致命）：
  //   `used` 是按 `p.id` 去重的，但调用方（autoEquip）构造背包候选时只给了 `index`、**没有 id**；
  //   于是 id 全是 undefined。一旦"保命卡"是从背包里挑的，第一轮就把 `undefined` 塞进 used，
  //   后面**每一张卡都会命中 used.has(undefined)** 被当成"已用过"跳过 ——
  //   5 个槽位只填了 1 张，背包里的 mythic/legendary 一张都上不了，
  //   而日志还一本正经地报"计划上场 1 张"，没有任何异常。
  //   老数据之所以没炸，是因为那时保命卡来自身上（id="slot:i"），used 里装的是真字符串。
  const pool = raw
    .filter((p) => p && p.name)
    .map((p, n) => ({ ...p, id: p.id ?? `bag:${p.index ?? n}`, role: p.role || roleOf(p.name, rules), rank: rarityRank(p.rarity, rules), power: powerOf(p) }))
    .sort((a, b) => {
      // ① 跨稀有度：只看稀有度（rank 高的在前）
      if (a.rank !== b.rank) return b.rank - a.rank;
      // ② 同稀有度内：真实强度分破平（数值更强的排前面）
      if (a.power !== b.power) return b.power - a.power;
      return (roleOrder[a.role] ?? 1) - (roleOrder[b.role] ?? 1);
    });

  const bagUsable = (candidates || []).filter((p) => p && p.name).length;
  if (!bagUsable) {
    // 背包什么都认不出来 —— 唯一安全的结论是"保持现状"，绝不能返回空计划
    return {
      plan: equipped.sort((a, b) => a.slot - b.slot),
      changes: [], blocked: [],
      reason: pool.length ? "背包里没有可识别的花瓣，保持现有搭配" : "背包里没有可识别的花瓣",
    };
  }
  if (!pool.length) return { plan: [], reason: "背包里没有可识别的花瓣", changes: [], blocked: [] };

  const picked = [];
  const used = new Set();

  // ① 保命卡：先占坑。治疗优先、其次防御；同一档里按稀有度从高到低（pool 已排好）。
  //
  // ⚠️ 老写法是 `for (i < minHeal) { if (!used.has(guardPick.id)) push(guardPick); }` ——
  //    **第一次 push 之后 used 里就有它了，第二次及以后恒被跳过**，于是 `minHeal=2`
  //    实际只放了 1 张保命卡（`minHeal` 是唯一硬约束，这条静默失效了很久）。
  //    正解：依次取**不同的**保命卡，直到凑够 minHeal 张（不够就用防御补）。
  const guardPool = [...pool.filter((p) => p.role === "heal"), ...pool.filter((p) => p.role === "defense")];
  for (const p of guardPool) {
    if (picked.length >= minHeal || picked.length >= slots) break;
    if (used.has(p.id)) continue;
    picked.push(p);
    used.add(p.id);
  }

  // ② 输出优先填满，utility 限流
  let utilityCount = 0;
  for (const p of pool) {
    if (picked.length >= slots) break;
    if (used.has(p.id)) continue;
    if (p.role === "utility") {
      if (utilityCount >= maxUtility) continue;
      utilityCount += 1;
    }
    picked.push(p);
    used.add(p.id);
  }

  // ②b 还是没填满（背包里可用的花瓣本来就不够 5 张）→ 用剩下的补空位。
  //     宁可多带一张功能卡，也不要让格子空着 —— 空格子等于白少一份输出。
  for (const p of pool) {
    if (picked.length >= slots) break;
    if (used.has(p.id)) continue;
    picked.push(p);
    used.add(p.id);
  }

  // ③ 落位 + 只保留"确实变好"的改动（含**主槽优先**，见 assignSlots）。
  //    抽成独立纯函数是为了让"模型定完主槽顺序"之后能只重跑这一步。
  const a = assignSlots(picked, current, { primary: opts.primary ?? rules?.primary ?? 5, rules });
  return { plan: picked, changes: a.changes, blocked: a.blocked, reason: a.reason, primary: a.primary, primarySwaps: a.primarySwaps };
}

// ---------------------------------------------------------------- 带 IO

/**
 * 识别若干格子里的花瓣。
 *
 * 分工：**模型认「名字」和「是不是空」，底色认「稀有度」**。
 * 实测模型稀有度每格都回 common（没法排序，正是"换不上最高阶"的根因），所以稀有度一律走像素底色。
 *
 * 为什么必须裁小放大再问：整屏丢过去，那个花瓣只有几十像素，模型会说"看不清"或瞎猜（实测）。
 * 一格一张图，问回来结构化结果，认不出来就返回 null —— **宁缺勿错**。
 *
 * 返回的每一项有三种可能，调用方**必须分别处理**，混在一起就会误判：
 *   { empty: true }                  格子是空的（可以往里放东西）
 *   { empty: false, name: null }     有花瓣但认不出来（**绝对不能动**，否则等于随机换卡）
 *   { empty: false, name: "rose", rarity: "rare", raritySrc: "color" }
 * 整次调用失败（抛异常）才返回 null。
 */
/**
 * 认花瓣的默认提示词（florr.io 专用措辞）。换应用时在 `def.loadout.identifyPrompt` 里
 * 整段替换即可；`{rarityList}` 会被换成本应用支持的稀有度列表。
 */
// ⚠️ 关于 rarity 那一问的实测结论（2026-09-18，30 格真帧测量）：
//   名字那条路是完美的（30/30 认出），稀有度 90% 由**底色**给出（确定性信号），
//   剩下 10% 掉进"模型兜底" —— 而**模型一律回 "common"**。
//   这不是无害的：兜底拿到 common 后，`chooseLoadout` 会把它当成 rank 0，
//   于是**任何罕见以上的卡都被算成升级** —— 若那一格其实是稀有卡，这次"升级"就是**实际降级**。
//   根因是旧提示词**没告诉模型怎么判断稀有度**，它只能猜。
//   对策两件事：① 把"底色 → 稀有度"的对照表写进提示词，让它有据可依；
//   ② 明确要求"底色看不清就返回 null，绝对不要猜" —— 留空会触发 planToPicks 的安全闸
//   （"看不懂就不动"），而猜一个 common 会**打开**误换的通道。猜错比留空危险得多。
/**
 * 「中文规范名 → `identifyPetals` 那套英文名小写」的反查表。
 *
 * 为什么必须有：HUD 侧认出来的是**中文**（豌豆/玫瑰/石头），换装侧模型回报的是**英文**
 * （peas/rose/rock）。决策层靠 `name|rarity` 当 key 匹配"这张卡是不是已经在槽位上"，
 * 两边词不一样就永远匹配不上 —— 表现是**每轮都以为要换、每轮换一个**（抖动）。
 * 所以回填时中文必须换回英文再塞进 `current[i].name`。
 * 这里只收 florr 真出现过的名字（与 petalnames.mjs 的 CANON 一一对应，缺的一条都会让
 * 那一格永远填不回来，所以加新花瓣时要**两边同时加**）。
 */
export const CN2EN = {
  基本: "basic", 玫瑰: "rose", 刺: "stinger", 轻: "light", 米: "rice",
  石头: "rock", 豌豆: "peas", 玉米: "corn", 花粉: "pollen", 蜜蜂: "bee",
  仙人掌: "cactus", 丝兰: "yucca", 海星: "starfish", 大丽花: "dahlia",
  更快: "faster", 磁铁: "magnet", 蛛网: "web", 沙: "sand", 叶子: "leaf",
};

const DEFAULT_IDENTIFY_PROMPT =
  '这是游戏《florr.io》里一个花瓣格子的放大截图（已放大）。花瓣格子的样子是：'
  + '圆角方块（**方块本身有颜色**）+ 中间一个图标 + 底下写着花瓣的中文名，右上角可能有「xN」数量角标。'
  + '常见中文名对照：基本=basic、玫瑰=rose、刺/尖刺=stinger、轻=light、米/大米=rice、'
  + '豌豆=peas、玉米=corn、石头/岩石=rock、沙子=sand、仙人掌=cactus、海星=starfish、'
  + '丝兰=yucca、叶子=leaf、大丽花=dahlia、更快=faster、磁铁=magnet、蛛网=web、'
  + '花粉=pollen、蜜蜂/蜂=bee。'
  + '**注意：「基本」(basic) 是最常见的花瓣，它是一个真花瓣，绝对不是空格子。**'
  + '只要看到方块和名字，就一定有花瓣。'
  + '\n稀有度看**方块底色**（不是图标颜色、不是文字），对照表：'
  + '亮绿=common、黄=unusual、靛蓝/蓝紫=rare、紫=epic、红=legendary、青=mythic、粉=ultra、薄荷绿=super。'
  + '**底色被遮住/压暗/看不清，就返回 null，绝对不要猜** —— 猜错会让高阶花瓣被当成普通花瓣换掉。'
  + '\n只输出 JSON，不要解释：'
  + '{"empty": <true 仅当格子里完全没有方块/图标/名字>, '
  + '"name": "<花瓣英文名小写；看不清就 null>", '
  + '"rarity": "<{rarityList} 之一；底色看不清就 null，不要猜>"}';

export async function identifyPetals(vlm, provider, img, boxes, opts = {}) {
  if (!vlm?.call || !provider || !boxes?.length) return boxes.map(() => null);
  const scale = opts.scale ?? 4;
  const out = [];
  for (const box of boxes) {
    // 底色先算：它不依赖模型，是**确定性**信号（见上面 RARITY_COLORS 的说明）。
    const rules = opts.rules || null;
    const colorRarity = rarityFromColor(tileFillColor(img, box, { inner: opts.fillInner })?.rgb, {
      ...(opts.color || {}),
      rarityColors: opts.color?.rarityColors ?? rules?.rarityColors ?? RARITY_COLORS,
      uiSurface: opts.color?.uiSurface ?? rules?.uiSurface ?? UI_SURFACE,
    });
    try {
      const b64 = cropToBase64(img, box, scale);
      // 提示词里必须点明「基本」不是空格子。真机实测：不点明时模型把 4 个「基本」
      // 全当成空格子（它不认识自己看到的这个形状，又看到「基本」二字以为是占位说明），
      // 于是计划变成"往空格子里放玫瑰" —— 这是最坏方向：它以为自己看到的是空位。
      // 顺带把实测认到的中文名 → 英文名对照表给它，避免它因为不认字而放弃。
      //
      // 换应用时整段提示词可以用 `def.loadout.identifyPrompt` 覆写（里面用 {rarityList}
      // 占位符会被替换成本应用支持的稀有度列表）。
      const prompt = (opts.identifyPrompt ?? DEFAULT_IDENTIFY_PROMPT)
        .replaceAll("{rarityList}", (rules?.rarities ?? RARITIES).join("|"));
      const text = await vlm.call(provider, b64, prompt);
      const raw = vlm.extractJson(text);
      const o = typeof raw === "string" ? JSON.parse(raw) : raw;
      const s = (v) => (v && String(v).trim().toLowerCase() !== "null" ? String(v).trim().toLowerCase() : null);
      const name = s(o?.name);
      const vlmRarity = s(o?.rarity);
      // 稀有度**以底色为准**：真机实测模型对每一格都回 "common"，完全没法用来排序。
      // 底色认得出就用底色；认不出（格子太花/是空位/新配色）才退回模型的说法。
      // 记下来源，排障时一眼能看出这一格的稀有度到底是哪儿来的。
      const rarity = name ? (colorRarity || vlmRarity) : null;
      const raritySrc = colorRarity ? "color" : (rarity ? "vlm" : null);
      // **只有模型明确说"空"、且底色也认为没砖，才算空**。
      // 反过来（把"读不出名字"当成空位）会造成最坏的结果：以为格子空着，就往里拖一张
      // 普通卡，把玩家原来的传说卡顶掉了。底色能否决模型的"空"误判（真机实测它会说 basic 是空）。
      const empty = !name && o?.empty === true && !colorRarity;
      out.push({ empty, name, rarity, raritySrc, role: name ? roleOf(name, rules) : null });
    } catch {
      out.push(null);
    }
  }
  return out;
}

/**
 * 用 HUD 侧认出的名字，补上 `identifyPetals` 认不出来的槽位（原地改 `current`）。
 *
 * 见 autoEquip 那段长注释（2026-09-24「主槽一号位装的还是黄色石头」的直接修复）。
 *
 * @param current    identifyPetals 的输出（会被就地修改）
 * @param hudSlots   `gameStats.petals.slots`（`[{row, i, name, rarity, stable}]`）
 * @param opts.primaryCount 像素现算到的**上排格数 = 每行槽位数**（主键换算要它）
 * @param opts.slots 像素现算到的总槽位数；为 0 表示**没走像素现算 → 一律不回填**
 * @returns { filled, names }   names 是补进去的英文名（写日志用）
 */
export async function fillFromHudNames(current = [], hudSlots, opts = {}) {
  const empty = { filled: 0, names: [] };
  // ⚠️ ① 没有像素现算就**绝不回填**：注册表坐标量旧了（下排右移一格），
  //    拿它换算 HUD 的 (row,i) 会把名字填到隔壁格 —— 那比不填危险得多。
  if (!opts?.slots || !opts?.primaryCount || !Array.isArray(hudSlots) || !hudSlots.length) return empty;
  let pn = null;
  try { pn = await import("./petalnames.mjs"); } catch { return empty; }
  const bySlot = new Map();
  for (const s of hudSlots) {
    if (!s || !s.name) continue;
    const cn = pn.canonName(s.name);
    const en = cn && CN2EN[cn];
    if (!en) continue;                        // ③ 反查不到英文 → 这一格不填（fail-soft）
    const key = s.row * opts.primaryCount + s.i;
    // `stable` 的票更可信：同一格出现两种读法时优先用它（stable = 跨帧攒够了）。
    const prior = bySlot.get(key) ? 2 : 0;
    if ((s.stable === true ? 2 : 1) >= prior) bySlot.set(key, en);
  }
  if (!bySlot.size) return empty;
  const names = [];
  current.forEach((c, i) => {
    if (!c || c.name || c.empty === true) return;   // ② 不覆盖模型已经认出来的
    const en = bySlot.get(i);
    if (!en) return;
    // rules 只影响"这个角色词表分不认识这张卡"；HUD 认出来的名字都是 florr 原生中文，
    // 默认词表就认得，传 null 走默认表即可（调用方传 opts.rules 也一并吃）。
    current[i] = { ...c, name: en, role: roleOf(en, opts.rules || null), fromHud: true };
    names.push(en);
  });
  return { filled: names.length, names };
}

// ================================================================ hover 读卡
//
// 「模型认不出这一格」三层补救的**第三层**，也是信息量最大的一层（2026-09-25 用户点题：
// 「可以让模型将鼠标移到卡槽上方详细查看卡牌信息，避免幻觉」）。
//
// 前两层（`identifyPetals` 再问一次 / `fillFromHudNames` 用 HUD 认名回填）都还是"猜"：
// 前者换取景问同一个小图标，后者借的是另一条链路的读数。icon 本身就不够 —— 很多花瓣的
// 图标长得几乎一样，模型只能靠名字那几个字蒙。
// 而 florr 在**鼠标悬停**时会弹出一张详情浮层：中文花名、稀有度、**伤害/间隔数值**全都在
// 上面，且是游戏自己渲染的、不是模型从像素里认出来的。真机实测（见下面 hoverWindow）：
//   · 主槽（上排）hover → 浮层弹出，读得「玻璃 / 史诗 / 594」；
//   · 下排副槽不弹浮层（实测 #7 返回 null）；
//   · **负样本**（鼠标放在画布中央、画面里根本没有浮层）模型老实返回 null，**零幻觉**。
// 最后这点正是这次要改的东西：以前"认不出"时模型有编的动机（任务要求它给名字），
// 有了浮层它读的是**确定存在的东西**，读不到就是 null —— 幻觉沿着任务结构被消掉了。

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * hover 详情浮层的取景窗口（**纯函数**，只做几何，不碰浏览器）。
 *
 * 单位跟随 `bounds`（CSS 像素或图像像素都行，只要同单位一致）。
 *
 * 为什么窗口是「鼠标正上方一整条」而不是"tooltip 会在的那个矩形"：
 * 真机实测浮层的位置**每次都不一样**（两帧之间差 ~100px）—— 它跟着卡槽往上顶、
 * 超出屏幕时会往左/右让位。所以**不能写死偏移去猜它的位置**，只能给它一块足够大的
 * 区域让它自己找。实测窗口 560×460（水平 ±280、垂直 -500..-40）足够框住整张浮层
 * （真帧上文字全部可读）。
 */
export function hoverWindow(mx, my, bounds, opts = {}) {
  const dx = opts.dx ?? 280;
  const dyDown = opts.dyDown ?? 40;
  const h = opts.h ?? 460;
  if (!bounds?.w || !bounds?.h) return null;
  const x0 = Math.max(0, Math.round(mx - dx));
  const x1 = Math.min(bounds.w, Math.round(mx + dx));
  const y1 = Math.max(0, Math.round(my - dyDown));
  const y0 = Math.max(0, Math.round(y1 - h));
  if (x1 - x0 < 80 || y1 - y0 < 40) return null;
  return [x0, y0, x1, y1];
}

export const DEFAULT_HOVER_PROMPT = [
  "这是一张游戏截图的局部。画面里可能有一个**深色半透明信息浮层**（深灰底、白色文字），",
  "那是鼠标悬停在下方卡槽上弹出的花瓣详情。如果有，请读出内容；如果**没有这样的深色浮层**，name 必须是 null。",
  '只输出 JSON：{"name":"浮层里最大的那个中文字（花瓣名）或 null","rarity":"稀有度词或 null","damage":数字或null}',
  "**不许猜**：没看到浮层就给 name:null。草地、泥土、石头上的灰块都**不算**浮层。",
].join("\n");

/**
 * 把 hover 浮层里读到的名字归一到 `identifyPetals` 用的**英文小写**命名空间。
 *
 * 走 `petalnames.canonName`（它同时认中文和英文别名），再过 `CN2EN`。
 * 归不出英文（表里没有的中文明名）返回 null —— 这一格**不填**，
 * 宁可继续"认不出"，也不能塞一个决策层不认识的词进去（那会让这一格永远匹配不上候选人，
 * 比现在安静地跳过更难查）。
 */
export async function hoverNameToEn(raw) {
  const s = raw && String(raw).trim();
  if (!s) return null;
  try {
    const pn = await import("./petalnames.mjs");
    const canon = pn.canonName(s);
    if (!canon) return null;
    if (CN2EN[canon]) return CN2EN[canon];
    return /[\u4e00-\u9fff]/.test(canon) ? null : canon.toLowerCase();
  } catch {
    return s.toLowerCase() === s ? s : null;
  }
}

/**
 * 读一次 hover 详情（**不碰鼠标**，纯模型调用）。
 *
 * @param img   任意一张截图（用来裁窗口，用**自己的**像素尺寸裁剪）
 * @param win   已经在 `img` 坐标系里的窗口 `[x0,y0,x1,y1]`
 * @returns { name, nameEn, rarity, damage, win, raw, why }
 */
export async function readHoverTooltip(vlm, provider, img, win, opts = {}) {
  const empty = { name: null, nameEn: null, rarity: null, damage: null, win: null, raw: null, why: null };
  if (!vlm?.call || !provider || !img?.width || !win) return { ...empty, why: "前置条件不足" };
  try {
    const b64 = cropToBase64(img, win, opts.scale ?? 2);
    const text = await vlm.call(provider, b64, opts.hoverPrompt ?? DEFAULT_HOVER_PROMPT);
    const parsed = vlm.extractJson(text);
    const o = typeof parsed === "string" ? JSON.parse(parsed) : parsed;
    const name = o?.name != null ? String(o.name).trim() : null;
    if (!name || ["null", "none", "无", "none"].includes(name.toLowerCase())) {
      return { ...empty, raw: o ?? null, why: "模型没读到浮层（负样本应如此）" };
    }
    const rarity = o?.rarity != null ? String(o.rarity).trim() : null;
    const damage = Number.isFinite(Number(o?.damage)) ? Number(o.damage) : null;
    const nameEn = await hoverNameToEn(name);
    return { ...empty, name, nameEn, rarity, damage, win, raw: o ?? null };
  } catch (e) {
    return { ...empty, why: `读浮层失败：${e?.message || e}` };
  }
}

/** 把把「卡槽图像素坐标」换算成「CSS 坐标」的倍率，并处理边界。 */
const cssPoint = (cx, cy, k) => [cx / (k || 1), cy / (k || 1)];

/**
 * 驱动一次「移动鼠标 → 等浮层 → 截图 → 读」的完整流程。
 *
 * @param page      playwright page
 * @param core      ego-browser-core 的 core
 * @param img       **几何依据图**（槽位坐标来自它），用来求 CSS 倍率
 * @param centers   `[[cx, cy]...]`，图像素
 * @param idx       要 hover 的槽位下标
 * @returns `Map<slotIdx, readHoverTooltip 的结果>`（读不出也占一条，why 里说明）
 */
export async function hoverReadSlots(page, core, vlm, provider, img, centers, idx, opts = {}) {
  const out = new Map();
  const list = (Array.isArray(idx) ? idx : []).filter((i) => Array.isArray(centers[i]));
  if (!list.length || !page?.mouse) return out;
  let vp = null;
  try { vp = await core.viewport(page); } catch { /* 取不到视口就算了 */ }
  if (!vp?.w) return out;
  // 🔴 每帧现算倍率：同一页面连续截图会在 1×/2× 之间漂（真机实测 3820x1684 ↔ 1910x842），
  // 拿上一帧的倍率去裁这一帧会让窗口整体错位、文字糊掉 —— 表现是"hover 全读不出但不报错"。
  const kGeom = img?.width ? img.width / vp.w : 1;
  const settle = opts.settle ?? 1000;
  const scale = opts.scale ?? 2;
  for (const i of list) {
    const [cx, cy] = centers[i];
    const [mx, my] = cssPoint(cx, cy, kGeom);
    try {
      await page.mouse.move(mx, my);
      await sleep(settle);
      const shot = await core.shot(page, opts.key || "game", "loadout-hover");
      const simg = decodePng(await fsp.readFile(shot.screenshot));
      const win = hoverWindow(mx, my, vp);
      if (!win) { out.set(i, { name: null, nameEn: null, why: "取景窗口太小" }); continue; }
      const kk = simg.width / vp.w;
      // ⚠️ 两个轴要各夹各的：x 夹 `width`、y 夹 `height`。写成四个都夹 `min(w,h)` 的话
      //    在 1910x842 这种宽屏上 x1 会被 height 截到 842 —— 窗口缩成一半，模型什么都读不出，
      //    而且**不报错**（这条是 test-loadout 的「1× 时取景窗口不缩放」把它顶出来的）。
      const cl = (v, hi) => Math.max(0, Math.min(hi, Math.round(v)));
      const box = [cl(win[0] * kk, simg.width), cl(win[1] * kk, simg.height),
        cl(win[2] * kk, simg.width), cl(win[3] * kk, simg.height)];
      const r = await readHoverTooltip(vlm, provider, simg, box, { scale });
      out.set(i, r);
    } catch (e) {
      out.set(i, { name: null, nameEn: null, why: `hover 失败：${e?.message || e}` });
    }
  }
  return out;
}

/** 把装备槽位坐标变成用于识别的像素框（吃 def.ui.loadoutSlots 的 0..1 坐标）。 */
export function slotsToBoxes(slots, img, size = 64) {
  return (slots || []).map(([fx, fy]) => {
    const cx = fx * img.width;
    const cy = fy * img.height;
    return [
      Math.max(0, Math.round(cx - size / 2)),
      Math.max(0, Math.round(cy - size / 2)),
      Math.round(cx + size / 2),
      Math.round(cy + size / 2),
    ];
  });
}

/**
 * 把若干槽位坐标并成一个外接框 —— 给模型看"整个卡组栏"时用。
 *
 * 为什么不能只裁一格：主/副槽的差别**只能靠两排的相对位置看出来**
 * （上排大 = 主槽、下排小 = 副槽），只给一格模型根本无从判断。
 */
export function slotsBBox(slots, img, padX = 80, padY = 48) {
  if (!img?.width || !img?.height || !slots?.length) return null;
  const xs = slots.map((s) => s[0] * img.width);
  const ys = slots.map((s) => s[1] * img.height);
  return [
    Math.max(0, Math.round(Math.min(...xs) - padX)),
    Math.max(0, Math.round(Math.min(...ys) - padY)),
    Math.min(img.width, Math.round(Math.max(...xs) + padX)),
    Math.min(img.height, Math.round(Math.max(...ys) + padY)),
  ];
}

const idKey = (p) => `${String(p?.name || "").toLowerCase()}|${String(p?.rarity || "").toLowerCase()}`;

/**
 * 按「像素底色的稀有度」给背包候选格子排序（高的在前），并列时保持原检测顺序。
 *
 * 纯像素、**不调模型**，所以可以免费地对**全部**检测到的格子跑一遍。
 * 用途：认名字是"一格一次模型调用"，必须限量；限量时必须先按这张表排序，
 * 否则就会按"检测顺序"截断 —— 而检测顺序来自连通块尺寸/密度启发式，与稀有度无关，
 * 真机上会把最高的那张卡截在门外（正是"装备并没有换上最高等级的"的一种成因）。
 * 读不出底色的格子 rarityRank 得 -1，排到最后。
 */
export function rankBagTiles(img, tiles, opts = {}) {
  const boxSize = opts.boxSize ?? 64;
  return (tiles || [])
    .map((t, i) => ({
      t, i,
      r: rarityRank(rarityFromColor(tileFillColor(img, slotsToBoxes([t.rel], img, boxSize)[0], { inner: opts.fillInner })?.rgb, opts.color)),
    }))
    .sort((a, b) => b.r - a.r || a.i - b.i)
    .map((x) => x.t);
}

/**
 * 把「决策」翻译成「拖哪一格到哪个槽」。
 *
 * 这是**最后一道安全闸**，所以它独立成纯函数、可以单测。原因：
 * 识别结果是 VLM 给的，会出错；而"拖错"的代价是**永久顶掉玩家的一张好卡**（不可回滚）。
 * 所以这里不信任 chooseLoadout 给的 changes，逐条重新审一遍：
 *
 *   ① 要换下去的那张卡读不出名字 → 跳过（看不懂就不动）；
 *   ② 要换下去的那张卡读到名字但读不出稀有度，且理由不是"补保命卡" → 跳过
 *      （稀有度未知会被 rarityRank 算成 -1，于是"任何卡都比它强"，这是最容易误换的一种）；
 *   ③ 要换上来的那张卡在背包里找不到同一张（同名同阶）→ 跳过；
 *   ④ 同一格背包 / 同一个槽位在一次里只用一次，防止两次拖动互相抵消。
 *
 * @param changes    chooseLoadout 的 changes
 * @param candidates 背包候选 [{ index, name, rarity }]（index = 背包第几格）
 * @param current    槽位上现役的识别结果（identifyPetals 的输出）
 */
export function planToPicks(changes = [], candidates = [], current = []) {
  const picks = [];
  const skipped = [];
  const usedSrc = new Set();
  const usedDst = new Set();

  for (const ch of changes) {
    const to = ch?.to;
    const slot = ch?.slot;
    if (!to || slot == null) continue;
    const have = current[slot] || null;

    // ① 看不懂原来那张 → 不动
    if (have && !have.empty && !have.name) {
      skipped.push({ slot, reason: "槽位上的卡认不出来，不动" });
      continue;
    }
    // ② 稀有度读不出来就换 = 拿"未知"当"很差"，最危险
    const isGuardFix = /保命卡/.test(String(ch.reason || ""));
    if (have && have.name && !have.rarity && !isGuardFix) {
      skipped.push({ slot, reason: `读不出「${have.name}」的稀有度，不动` });
      continue;
    }
    // ③ 背包里找同一张（优先同名同阶；稀有度读不出来时允许只按名字匹配）
    const exact = candidates.filter((c) => idKey(c) === idKey(to));
    let pool = exact.length
      ? exact
      : candidates.filter(
        (c) => c.name && c.name.toLowerCase() === String(to.name || "").toLowerCase()
          && (!c.rarity || !to.rarity),
      );
    if (!pool.length) {
      skipped.push({ slot, reason: `背包里没找到「${to.name || "?"}」（${to.rarity || "?"}）` });
      continue;
    }
    // ④ 去重：同一格背包 / 同一个槽位在一轮里只用一次（两次拖动会互相抵消）
    if (usedDst.has(slot)) {
      skipped.push({ slot, reason: "这个槽位本轮已经改过了" });
      continue;
    }
    const cand = pool.find((c) => !usedSrc.has(c.index));
    if (!cand) {
      skipped.push({ slot, reason: `「${to.name}」那一格背包本轮已经用掉了` });
      continue;
    }
    usedSrc.add(cand.index);
    usedDst.add(slot);
    picks.push({ from: cand.index, to: slot, name: to.name, rarity: to.rarity, reason: ch.reason, replaced: have?.name || null });
  }
  return { picks, skipped };
}

// ---------------------------------------------------------------- 自动换装（带 IO）

/**
 * 打开背包 → 认卡 → 算方案 → 拖拽 → 关背包。
 *
 * **合成完全不在这里**（消耗材料 + 赌成功率是玩家的决策）。这里只做"把已经有的好卡换上"。
 * 默认不会重排全部槽位：chooseLoadout 只会给出"确实更好"的改动，planToPicks 还会再筛一遍。
 *
 * @param opts.vlm/provider  VLM（用来认卡）
 * @param opts.slots         槽位数（默认 def.loadout.slots 或 loadoutSlots.length）
 */
export async function autoEquip(page, def, core, opts = {}) {
  const out = {
    attempted: false, scanned: false, applied: 0, issued: 0, unverified: [],
    plan: [], changes: [], picks: [], skipped: [], reason: "skipped", log: [],
    openSource: null, slotSource: null,
    // 「像素提议 + 模型复核」的账（见 review.mjs）：复核几次、推翻像素结论几次。
    modelReviews: 0, modelOverruled: 0,
  };
  const { vlm, provider } = opts;
  if (!vlm?.call || !provider) { out.reason = "没有可用的 VLM，认不出卡就不动（避免随机换卡）"; return out; }

  const L = def.loadout || {};
  const measured = def?.ui?.loadoutSlots;
  const slotN = Math.max(1, opts.slots ?? L.slots ?? measured?.length ?? 5);
  const maxScan = opts.maxScan ?? L.maxScan ?? 12;
  const boxSize = opts.boxSize ?? L.boxSize ?? 64;
  // 稀有度阶梯/角色词表/色板：注册表里给了就用它的，没给就用 florr 的（行为不变）。
  // 这条线打通之后，换一个应用只要填 def.loadout 就能复用整套"自动装配"决策。
  const rules = loadoutRules(opts, def);
  // 底色判据统一带上"本应用的色板/面板色"，让后面每处 rarityFromColor 都吃到覆写。
  const colorOpts = {
    ...(opts.color || {}),
    rarityColors: opts.color?.rarityColors ?? rules.rarityColors,
    uiSurface: opts.color?.uiSurface ?? rules.uiSurface,
  };

  const tales = await import("./talents.mjs");
  const fsp = await import("node:fs/promises");
  const ctx = opts.ctx || makeContext({ def, key: opts.key, vlm, provider, cachePath: opts.cachePath });

  out.attempted = true;
  let opened = false;
  try {
    // 检测阶段**不按 maxScan 截断**（检测是纯像素、免费），把看到的格子都拿回来，
    // 好在下面按底色稀有度排序后再决定"认哪 maxScan 个"。截断只发生在认名字那一步。
    const bp = await tales.readBackpack(page, def, core, { ...opts, ctx, maxScan: Math.max(maxScan, opts.detectMax ?? 48) });   // 会点开背包并截图
    opened = bp.opened;
    // 把 readBackpack 里那次「面板判据 vs 模型复核」的账带出来 —— 模型到底被用起来没有、
    // 有没有推翻像素结论，必须落在日志里（见 review.mjs 的文件头）。
    if (bp.reviewLog?.length) out.log.push(...bp.reviewLog);
    out.modelReviews = (out.modelReviews || 0) + (bp.modelReviews || 0);
    out.modelOverruled = (out.modelOverruled || 0) + (bp.modelOverruled || 0);
    if (bp.modelReviews) out.log.push(`面板判据的模型复核 ${bp.modelReviews} 次（推翻像素结论 ${bp.modelOverruled || 0} 次）`);
    if (!bp.opened || !bp.slots.length) {
      out.reason = bp.reason || "背包没打开或没识别到花瓣格子";
      return out;
    }
    out.openSource = bp.openSource;
    const buf = await fsp.readFile(bp.shot);
    const img = tales.decodePng(buf);
    out.scanned = true;

    // 分辨率一致性自查。
    // 为什么必须有：检测这一步里的判据**全是绝对像素**（花瓣块 38~95px、连通块面积 500~9000、
    // 邻近 UI 的排除半径 88px、背包面板 minPx 3 万），都按 1910x842 这一档标定。
    // 历史上截图出现过 955x421 / 1910x842 两种尺寸，换算档位一变这些阈值就整体失效 ——
    // 表现是"背包明明开了却一格都认不出"或"槽位全认错"，而日志里看不到任何异常。
    // 这里**只显式报警，不猜着自动缩放**：猜错档位比报错危险得多（会往错格子拖卡，不可回滚）。
    try {
      const vpNow = await core.viewport(page);
      if (vpNow && Math.abs(vpNow.w - img.width) > 2) {
        out.log.push(`⚠️ 分辨率不一致：截图 ${img.width}x${img.height} vs 视口 ${vpNow.w}x${vpNow.h}`
          + ` —— 绝对像素阈值（花瓣块尺寸/面积/UI 排除半径/面板 minPx）可能整体失效，坐标换算也可能偏移`);
        out.resolutionMismatch = { shot: [img.width, img.height], viewport: [vpNow.w, vpNow.h] };
      }
    } catch { /* 取不到视口就算了，不能因为这个打断配装 */ }

    /**
     * 回读一个卡组槽位的**底色稀有度** —— 用来验证拖拽到底有没有落地。
     *
     * 为什么必须回读：真机上"拖了但没换"是**静默**的 —— 鼠标事件照发、游戏没反应、
     * 而检测代码只看"我发了几次拖动"，于是 applied 报 3、实际 0.
     * 判据仍走底色（确定性信号）：想换上 unusual，槽位就该读成 unusual。
     * 读出 null（冷却暗罩把底色压暗/认不出）时不当作"落地"，只当作"验证不了"。
     */
    const readSlotRarity = async (rel) => {
      try {
        const s = await core.shot(page, opts.key || "game", "loadout-verify");
        const vimg = decodePng(await fsp.readFile(s.screenshot));
        const tf = tileFillColor(vimg, slotsToBoxes([rel], vimg, boxSize)[0], { inner: opts.fillInner });
        return { rarity: rarityFromColor(tf?.rgb, colorOpts), rgb: tf?.rgb || null, shot: s.screenshot };
      } catch {
        return { rarity: null, rgb: null, shot: null };
      }
    };

    // 【拿起验证】曾经用它判断"到底抓起花瓣没有"（按下 260ms 后面板应收起、蓝色像素骤降），
    // 但拖拽主流程**不再调用**它：每次调用都要在拿起的中途截图，一是拖慢节奏，
    // 二是它的 false-negative 会让 dragEquipFast 进入"松开→换个偏移再按"的多余回合，
    // 实测反而把成功率从 8/8 打到 0/9。拿起与否统一由下面"槽位回读有没有变化"来判定。
    // 保留实现是为了排查时还能手动验一次（面板到底收没收起）。
    const PB = def.backpack?.panel;
    const panelPx = (img) => (PB ? countColor(img, PB.color, PB.tol, PB.box) : 0);
    const pickupVerify = async () => {
      if (!PB) return true; // 没配置面板判据就跳过验证，直接信拖动
      const s = await core.shot(page, opts.key || "game", "pickup-check");
      const vimg = decodePng(await fsp.readFile(s.screenshot));
      return panelPx(vimg) < 5000;
    };
    // 槽位"落地"判据：拖前/拖后该槽位底色是否变化。florr.io 槽位显示的是花瓣**本体色**、
    // 不是稀有度色板，所以光看稀有度会误判"没落地"（成功换上后读出来常是 null）。
    // 改成"槽位到底变没变"，再结合稀有度（对得上/认不出都算过），才是可信的落地信号。
    const sameRgb = (a, b, tol = 28) => !a || !b ? false : Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol && Math.abs(a[2] - b[2]) <= tol;

    // 底部卡组槽位：**像素现算优先，量不到才回落注册表坐标**（原来只走注册表）。
    //
    // 为什么必须优先用像素（2026-09-24 修「主槽一号位认不出 / 装的还是老卡」）：
    //   注册表里 `def.loadout.slots = 12`、`primary = 6`、`ui.loadoutSlots` 是**旧的**量法
    //   （下排整体右移一格：0.4403 → 841px，而真实 row1/i0 在 784px）。真机卡组是
    //   **上排 7 + 下排 7 = 14 格**，于是：
    //     ① `slotN=12` 把 row0/i6 这格**当成了副槽**（其实它是主槽）；
    //     ② `primary=6` 让模型永远看不到第 7 个主槽位，那一格只能靠副槽逻辑被动补；
    //     ③ 认名字的框整体错位一格 —— 第 7 格被裁掉、另一格被切一半，模型对不上数。
    //   这些都不会报错：`out.slotSource` 只会写 "registry"，日志里的识别率是 `x/12` 而
    //   真实格子是 14，问题被 12 这个数字**遮住**了。
    // 实测（#86）：背包面板不覆盖底部那排，**开背包**的截图和局内截图用 `deckGeometry`
    //   探出的是同一套 14 格坐标（row0 完全一致；row1 的 y 取整差 1px；deckBox 差 1px），
    //   所以换装侧拿到的这张图可以直接现算，不用回局内再去量一次。
    let lo = null;
    // 🔴 上排格数（= 主槽数）要**在两条路径上都算出来**，不能只在像素现算成功时才有。
    //    回填 HUD 认名只需要"行布局"（谁在上排、上排几格），**不需要精确坐标**。而
    //    `deckGeometry` 探测失败时返回的兜底 rows 本身就是真帧逐格量出来的 7+7，
    //    行布局照样可信。老代码把"探测成功"当成回填前提，结果探测失败的那几轮回填被
    //    整个关掉，那格又回到"认不出 → 永久跳过"（2026-09-25 用户报的主槽一号位就是它）。
    let geoPrimary = null;
    try {
      const mon = await import("./monitor.mjs");
      const geo = mon.deckGeometry(img);
      // 上排格数 = 真正参战的槽位数（primary）；必须在构造 lo 之前就算出来。
      if (geo.rows && geo.rows.length >= 2) geoPrimary = geo.rows[0].count ?? null;
      const pxPrimary = geoPrimary;
      if (geo.probed && geo.rows.length >= 2) {
        const boxes = mon.slotBoxes(img, { rows: geo.rows });
        if (boxes.length >= 4) {
          lo = {
            ok: true,
            source: "pixel",
            why: null,
            primary: pxPrimary,
            // 往下这些代码按 `[fx, fy]`（归一化中心）喂 slotsToBoxes，这里换算回去。
            slots: boxes.map((b) => [((b.x0 + b.x1) / 2) / img.width, ((b.y0 + b.y1) / 2) / img.height]),
          };
        }
      }
    } catch { /* 探测失败就走注册表，别让异常打断配装 */ }
    if (!lo || !lo.ok) {
      lo = await tales.resolveLoadoutSlots(page, def, core, { key: opts.key, ctx, slots: slotN, vlm, provider, cachePath: opts.cachePath });
    }
    if (!lo.ok) { out.reason = `没找到底部卡组槽位（${lo.why}）`; return out; }
    // ⚠️ 像素现算时**不要**再按旧 slotN 截断：14 格就让它有 14 格，
    //    截到 12 等于把第 13、14 格悄悄丢掉（那正是这次事故的第二个现场）。
    const pxSlots = lo.source === "pixel" ? lo.slots.length : 0;
    const slotUsed = pxSlots || slotN;
    const loSlots = (pxSlots ? lo.slots : lo.slots.slice(0, slotN)).map(([fx, fy]) => [fx, fy]);
    out.slotSource = lo.source;
    if (pxSlots && pxSlots !== slotN) out.log.push(`⚠️ 注册表写 ${slotN} 个槽位，像素现算到 ${pxSlots} 个 —— 以像素为准（注册表量过时了）`);

    const boxLoadout = slotsToBoxes(loSlots, img, boxSize);
    // 背包格子**先按"像素底色稀有度"排序**，再只把前 maxScan 个交给模型认名字。
    // 为什么必须排：见 rankBagTiles 的注释 —— 不排就会把高阶卡截在门外。
    const candTiles = rankBagTiles(img, bp.slots, { boxSize, fillInner: opts.fillInner, color: colorOpts }).slice(0, maxScan);
    const boxBag = slotsToBoxes(candTiles.map((s) => s.rel), img, boxSize);

    const idOpts = { scale: 4, rules, identifyPrompt: opts.identifyPrompt ?? L.identifyPrompt };
    const current = await identifyPetals(vlm, provider, img, boxLoadout, idOpts);
    // ⚠️ **认不出的槽位再给模型一次机会**（"增加模型使用率提高鲁棒性"的第二处，见 review.mjs）。
    // 理由：认不出的槽位会被一律当成"不动"（见上面 allowFill 的说明，那是**故意**的安全方向），
    // 但这个"不动"是**永久**的 —— 下一轮还是同一个格子、还是认不出，于是那个槽位永远不参与决策，
    // 表现就是"装备一直不是最优解"（而日志里只写一句"槽位识别 3/5"，看不出问题）。
    // 做法：只对"有卡但认不出名字"的格子补一次，**换更大的框 + 更高放大倍数**再问一遍
    // （第一次失败常是"图标偏在格子一角/格子被冷却暗罩压暗"这类局部问题，换个取景就可能认出来）。
    // 预算：每次配装最多 `idRetryCap`（默认 3）次调用，且只针对当前卡组、不动背包。
    const idRetryCap = opts.idRetryCap ?? L.idRetryCap ?? 3;
    const unidIdx = current.map((c, i) => (c && !c.name && c.empty !== true ? i : -1)).filter((i) => i >= 0);
    if (unidIdx.length && idRetryCap > 0) {
      const retryIdx = unidIdx.slice(0, idRetryCap);
      const bigBoxes = slotsToBoxes(retryIdx.map((i) => loSlots[i]), img, Math.round(boxSize * 1.35));
      const retry = await identifyPetals(vlm, provider, img, bigBoxes, { ...idOpts, scale: 5 });
      let fixed = 0;
      retry.forEach((r2, k) => {
        const i = retryIdx[k];
        if (r2?.name) { current[i] = r2; fixed += 1; }
      });
      out.modelReviews = (out.modelReviews || 0) + retryIdx.length;
      out.log.push(`槽位 ${retryIdx.map((i) => i + 1).join("、")} 第一次认不出 → 换大框高倍**再让模型认一次**：`
        + `${fixed}/${retryIdx.length} 个认出来了${fixed ? `（${retryIdx.filter((i, k) => retry[k]?.name).map((i) => `#${i + 1}=${current[i].name}`).join(" ")}）` : ""}`
        + (unidIdx.length > idRetryCap ? `；另有 ${unidIdx.length - idRetryCap} 个超出预算没补（下一轮再说）` : ""));
    }
    // ⚠️ 第三层：**把鼠标移到那一格上，让游戏自己把详情浮层弹出来，再让模型读浮层**
    // （2026-09-25 用户点题：「可以让模型将鼠标移到卡槽上方详细查看卡牌信息，避免幻觉」）。
    //   前两层都还在"猜"（同一个小图标换个取景 / 借 HUD 另一条链表的读数），而这次浮层是
    //   游戏**自己渲染**的：中文花名、稀有度、伤害数值全在上面，模型读的是确定存在的东西。
    //   真机实测（3 正样本 + 1 负样本，见 loadout.mjs 的 hoverWindow 注释）：
    //     主槽 #0 → 「玻璃 / 史诗 / 594」；主槽 #3 → 「刺 / 史诗 / 2700」；
    //     副槽 #7 不弹浮层 → null；**鼠标放在没浮层的地方 → 模型老实给 null，零幻觉**。
    //   "零幻觉"是这条路的全部价值：以前认不出时模型有编的动机（任务要求它给名字），
    //   有了浮层它读不到就是 null，`planToPicks` 把那格安全跳过（"看不懂就不动"）。
    //
    // 🔴 硬门槛：**只有槽位坐标是"本帧像素现算"出来的才敢 hover**。
    //   hover 成立的前提是"鼠标底下那一格 = 我们以为的那一格"。坐标若来自注册表
    //   （历史上量错过位，见上面 lo 那段），鼠标会停在隔壁格上，弹出来的浮层属于**另一张卡**
    //   —— 那不是"少认一格"，而是**凭空给这一格安一个别人的名字**，比认不出危险得多。
    //   认不出 → 跳过该格（安全）；认错了 → 换装备（不可回滚）。方向不能反。
    const hoverCap = opts.hoverCap ?? L.hoverCap ?? 3;
    if (lo.source === "pixel" && hoverCap > 0) {
      const centers = boxLoadout.map((b) => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]);
      const stillUnid = current
        .map((c, i) => (c && !c.name && c.empty !== true ? i : -1))
        .filter((i) => i >= 0);
      const tryIdx = stillUnid.slice(0, hoverCap);
      if (tryIdx.length) {
        const reads = await hoverReadSlots(page, core, vlm, provider, img, centers, tryIdx, {
          key: opts.key || "game",
          scale: 2,
          settle: opts.hoverSettle,
        });
        out.modelReviews = (out.modelReviews || 0) + tryIdx.length;
        const canonRarity = (w) => {
          const k = (rules?.rarityAlias ?? RARITY_ALIAS)[String(w || "").trim().toLowerCase()];
          return k && (rules?.rarities ?? RARITIES).includes(k) ? k : null;
        };
        let fixed = 0, noTip = 0, failed = 0;
        tryIdx.forEach((i) => {
          const r = reads.get(i);
          if (!r) return;
          if (!r.nameEn) {
            // 副槽不弹浮层、页面没响应、模型读不出 → 都只算"这一格没拿到"，不写 current。
            if (r.why === "模型没读到浮层（负样本应如此）") noTip += 1; else failed += 1;
            return;
          }
          const rr = canonRarity(r.rarity);
          current[i] = {
            ...current[i],
            name: r.nameEn,
            role: roleOf(r.nameEn, rules),
            rarity: rr || current[i]?.rarity || null,
            raritySrc: rr ? "hover" : (current[i]?.raritySrc || null),
            hoverDamage: r.damage,
            fromHover: true,
          };
          fixed += 1;
        });
        out.log.push(`槽位 ${tryIdx.map((i) => i + 1).join("、")} 悬停让游戏弹出详情再读：`
          + `${fixed}/${tryIdx.length} 读出名字${fixed ? `（${tryIdx.filter((i) => reads.get(i)?.nameEn).map((i) => `#${i + 1}=${reads.get(i).name}/${reads.get(i).rarity || "?"}`).join(" ")}）` : ""}`
          + (noTip ? `；${noTip} 个没弹出浮层（副槽就不弹，属正常）` : "")
          + (failed ? `；${failed} 个读失败` : "")
          + (stillUnid.length > hoverCap ? `；另有 ${stillUnid.length - hoverCap} 个超出预算没读` : ""));
        // 线上判定这条路径有没有跑起来：日志里 grep「悬停让游戏弹出详情再读」。
        out.hoverTried = tryIdx.length;
      }
    }
    // hover 会把鼠标留在卡片上，浮层留着会污染后面"拖完回读槽位底色"那几次截图
    // （浮层在槽位**上方**，但取景不保证它不压到别的 HUD）。读完把鼠标挪回画面中央取消悬停。
    try {
      const vp0 = await core.viewport(page);
      if (vp0?.w) { await page.mouse.move(Math.round(vp0.w / 2), Math.round(vp0.h / 2)); }
    } catch { /* 挪不动就算了，不影响主流程 */ }

    const bagRaw = await identifyPetals(vlm, provider, img, boxBag, idOpts);

    // 【认不出名字的槽位 → 用 HUD 那边的认名结果回填】（实现见 `fillFromHudNames`）。
    try {
      // ⚠️ `primaryCount` 用 `geoPrimary`（几何算出的上排格数）而不是 `pxSlots`：
      //    探测失败走注册表那条路时 `pxSlots=0`，但行布局依然是 7 —— 拿 0 去当门槛会把
      //    回填整个关掉（详见上面 geoPrimary 的注释）。
      const r = fillFromHudNames(current, opts.petalNames || opts.gameStats?.petals?.slots, {
        primaryCount: geoPrimary ?? 0,
        slots: slotUsed,
        rules,
      });
      if (r.filled) {
        out.hudFilled = r.filled;
        out.log.push(`槽位认名补了 ${r.filled} 个（HUD 已经认出来、模型这轮没认出的：${r.names.join("、")}）`);
      }
    } catch { /* 回填失败就当没有这份数据，不影响主流程 */ }

    /**
     * 【认不出名字的槽位 → 用 HUD 那边的认名结果回填】。
     *
     * 这条是 2026-09-24「主槽一号位装的还是黄色石头」的直接修复。
     * 两处认名链路是**互不通气**的两条：
     *   · HUD 侧（`monitor.nameDeck` + `petalnames` 指纹投票）走的是**整块一次问**、
     *     再按「像素指纹」投票累计好几轮才 stable；
     *   · 换装侧（`identifyPetals`）是**逐格单独问一次**，认不出就 `name:null`。
     * 换装侧一旦认不出，planToPicks 的安全闸会把这格**永久跳过**（"槽位上的卡认不出来，
     * 不动"）—— 下一轮还是同一个格子、还是认不出，于是那格永远不参与决策，卡也就永远不换。
     * 而 HUD 侧对同一格早就 stable 地读出来了（实测 row0/i0 有 25 票）。
     *
     * 三条硬约束：
 *   ① **只在"行布局可信"时回填**。这里填的名字来源是 HUD 的 (row,i)，落到 `current[]`
 *      下标只取决于一排几格，**与格子坐标无关** —— 所以像素探测失败也没关系，只要行
 *      布局没错位。行布局由几何给出（`geoPrimary`），探测失败时用的就是真帧逐格量过的
 *      7+7 兜底；而注册表那套坐标**已同步改成 14/7**（见 games.json 的 loadoutSlotsComment）。
 *      ⚠️ 老版本这里写的是"只在像素现算时回填"，于是探测失败的那几轮回填被整个关掉、
 *         那格又退回"认不出 → 永久跳过"。闸门要卡的是**错位**，不是**探测是否成功**。
     *   ② 只填**模型确实没认出名字**的格子（`c.name` 为空），不覆盖已有的。
     *   ③ 名字必须换回 `identifyPetals` 用的**英文小写**命名空间 —— 背包那是英文名、
     *      这里是英文名，两边必须是同一个词，否则"这张卡已在槽位上"永远匹配不上，
     *      会每轮都以为要换、然后每轮换一个（抖动）。反查不到就**不填**（fail-soft）。
     */
    // 默认**不接受"这个格子是空的"这个判断**（allowFill=false）。
    // 真机实测：模型把 4 个「基本」全看成空格子。而两种认错的代价极不对称 ——
    //   少填一个空位 = 少放一张卡，下一轮还能补；
    //   把有卡的格子当空的 = 拿一张随便什么卡把玩家的卡顶掉，方向完全相反。
    // 所以默认只信两种状态："看到名字了"（照常参与决策）和"认不出"（一律不动）。
    const allowFill = opts.allowFill ?? L.allowFill === true;
    const claimedEmpty = [];
    const decisionCurrent = current.map((c, i) => {
      if (!c) return { empty: false, name: null, rarity: null };   // 识别直接失败 → 不动
      if (c.empty === true && !allowFill) {
        claimedEmpty.push(i);
        return { empty: false, name: null, rarity: null };         // 当成"认不出" → 不动
      }
      return c;
    });
    if (claimedEmpty.length) {
      out.log.push(`槽位 ${claimedEmpty.map((i) => i + 1).join("、")} 模型说是空的，没敢当真（实测它会把「基本」看成空位）`);
    }

    const candidates = [];
    bagRaw.forEach((p, i) => {
      // id 必须给：决策层按 id 去重，缺 id 会让"保命卡来自背包"时整轮只剩 1 张（见 chooseLoadout 的注释）
      if (p && p.name) candidates.push({ id: `bag:${i}`, index: i, name: p.name, rarity: p.rarity, role: roleOf(p.name, rules) });
    });
    // ⚠️ 主槽数优先信**像素现算的上排格数**（这次事故里注册表 primary=6、真机上排是 7，
    //    于是第 7 个主槽位永远不参与「谁进主槽」的比较）。注册表 primary 只在像素没量到时兜底。
    //    （必须在这条日志**之前**算好，下面那句要把它带出来。）
    const primaryN = Math.max(0, Math.min(
      opts.primary ?? lo.primary ?? L.primary ?? rules.primary ?? 5,
      pxSlots || slotN,
    ));
    // ⚠️ 分母用**实际参与决策的槽位数**，不能用注册表那个写死的 12 —— 分母对不上，
    //    "6/12" 会被当成"识别率不错"，其实是 14 格里只认出 6 格（这次事故的遮羞布）。
    out.log.push(`槽位识别 ${current.filter((c) => c && c.name).length}/${slotUsed}，背包可用花瓣 ${candidates.length}/${candTiles.length}`
      + `（槽位来源 ${lo.source}，主槽 ${primaryN}）`);

    // 直接把 identifyPetals 的输出交给决策层：它自带"空位 / 有卡但认不出 / 认出来了"三种状态，
    // 塌成一个 {name,rarity} 会把"认不出"错当成"空位"（= 敢往里拖卡，最危险的方向）。
    // 主槽/副槽：**只有上排 primary 格会参战**，下排是备用栏（见文件头"主槽 / 副槽"一节）。
    // 上场哪 N 张由纯代码定（硬规则在这），**这 N 张里谁进主槽由模型定**。
    // 真实强度分：把 petals.json 里读到的战斗数值喂给 chooseLoadout，让它按"同稀有度内的真实强度"排序。
    // 没开过 --petal-stats、或这张卡还没被扫到 → 表是空的/查不到 → power=0 → 退化为纯稀有度排序。
    // 这一行只读不写（loadPetalStats 不落盘），不会干扰扫描流程。
    let petalStatsMap = opts.petalStats;
    if (!petalStatsMap) {
      try { petalStatsMap = await loadPetalStats(opts.key || def?.game || ""); } catch { petalStatsMap = null; }
    }
    let res = chooseLoadout(candidates, decisionCurrent, {
      // ⚠️ 传**实际格数**而不是注册表那个 12：传 12 会让 chooseLoadout 以为只有 12 个槽，
      //    于是真实第 13、14 格（下排最后两格）在计划里根本不存在，也就永远不会被换。
      slots: slotUsed,
      minHeal: rules.minHeal,
      maxUtility: rules.maxUtility,
      primary: primaryN,
      rules,
      petalStats: petalStatsMap,
    });
    out.slotPriority = { primary: primaryN, source: res.primarySwaps ? "code+主槽优先" : "code", order: null, why: "" };
    if (primaryN > 0 && primaryN < res.plan.length) {
      // 裁"卡组栏"那一块给模型看（两排格子都必须在画面里，否则它分不出哪排是主槽）
      const deckBox = slotsBBox(loSlots, img, 80, 48);
      const sp = await reviewSlotPriority(vlm, provider, img, deckBox, res.plan, {
        primary: primaryN,
        rules,
        slotPriorityPrompt: opts.slotPriorityPrompt ?? L.slotPriorityPrompt,
        scale: opts.slotPriorityScale ?? L.slotPriorityScale ?? 2,
      });
      out.modelReviews = (out.modelReviews || 0) + 1;
      if (sp.order) {
        const ordered = orderPicks(res.plan, sp.order);
        // 顺序：**先**保证主槽有一张保命卡（副槽不回血，这条是硬约束），
        // **再**保证主槽不比副槽弱（3b 模型实测会把史诗挤到副槽，见 enforceRarityMonotonic）。
        // 两道闸都只做最小改动，模型在**同稀有度内**的排序原样保留。
        const g = enforceGuardInPrimary(ordered, { primary: primaryN });
        const mono = enforceRarityMonotonic(g.plan, { primary: primaryN, rules });
        // 模型定完顺序后**重跑落位**：这一步必须复用同一个纯函数，否则"主槽优先"
        // 的对调和改动计算会跟上一轮不一致（表现为同一套卡来回搬）。
        const re = assignSlots(mono.plan, decisionCurrent, { primary: primaryN, rules });
        res = { ...res, plan: mono.plan, changes: re.changes, blocked: re.blocked, reason: re.reason, primarySwaps: re.primarySwaps };
        const overruled = g.forced || mono.forced;
        if (overruled) out.modelOverruled = (out.modelOverruled || 0) + 1;
        out.slotPriority = {
          primary: primaryN,
          source: overruled ? "model(被代码纠正)" : "model",
          order: sp.order,
          why: sp.why,
          corrected: mono.forced ? mono.why : "",
        };
        out.log.push(`主槽归属由模型定：${sp.order.join("、")} → `
          + `${mono.plan.slice(0, primaryN).map((p) => `${p.name}${p.rarity ? `(${p.rarity})` : ""}`).join("、")}`
          + `${g.forced ? "（模型把唯一保命卡放到了副槽 → 已强制留一张在主槽）" : ""}`
          + `${mono.forced ? `（模型把更强的卡留在副槽 → 已对调：${mono.why}）` : ""}`);
      } else {
        out.slotPriority = { primary: primaryN, source: "code", order: null, why: sp.why };
        out.log.push(`主槽归属没问到模型（${sp.why}）→ 退回纯代码排序（保命卡优先，其余按稀有度）`);
      }
    }
    out.plan = res.plan.map((p) => `${p.name}${p.rarity ? `(${p.rarity})` : ""}`);
    out.changes = res.changes;
    out.reason = res.reason;

    const { picks, skipped } = planToPicks(res.changes, candidates, current);
    out.picks = picks;
    // 决策层挡下的（认不出/缺稀有度）和翻译层挡下的（找不到那张卡）都放在一起，
    // 这样"为什么啥都没换"永远能在一处看到答案。
    out.skipped = [...(res.blocked || []), ...skipped];

    const cap = opts.maxChanges ?? L.maxChanges ?? 3;
    const dry = opts.dryRun === true;
    if (dry) {
      // 预演：把方案算出来给人看，一格都不动。玩家想放权之前先看几轮，心里有底。
      out.log.push("dryRun：只算不改");
    } else {
      for (const p of picks.slice(0, cap)) {
        const src = candTiles[p.from];
        const dst = loSlots[p.to];
        const want = p.rarity || null;
        const was = current[p.to]?.rarity || null;
        let landed = false, chk = null, pressAt = null, beforeRgb = null;
        // 单步快拖（见 core.dragEquipFast 注释）—— 拖拽超时是静默的，所以最多重试 3 次，
        // 每次都回读验证，避免"发了拖动但没落地"被当成成功。
        // 重试之间**加退避**：原来三次几乎连着做（每次 ~1.5s，中间不留空隙），
        // 而失败常常是"这一刻游戏正忙/这一帧被卡住"，紧跟着再拖一次等于重复同一个失败条件。
        // 实测生产里同一槽位会"三连败、过一会儿又成功"，说明等一会儿是有用的。
        const retryBackoffMs = opts.retryBackoffMs ?? L.retryBackoffMs ?? [0, 400, 1200];
        for (let attempt = 1; attempt <= 3 && !landed; attempt++) {
          if (attempt > 1) await page.waitForTimeout(retryBackoffMs[attempt - 1] ?? 400);
          beforeRgb = (await readSlotRarity(dst)).rgb; // 拖前槽位底色
          // pump：拿起后推两帧 —— 缺了它整次拖拽会被游戏无视（实测 8/8 落地 vs 0/9）。
          // ⚠️ **别用整页截图当 pump**：它的成本是无界的（空闲 84ms，满载可能几百毫秒），
          // 两次就能把"按下→松开"顶过游戏拿起超时的 ~1.5s，于是出现**间歇性**的没落地
          // （09-18 生产实测 23 次只落地 11 次、且同槽位成败交替 —— 就是这个）。
          // 所以默认走 `pumpFrame`（等一次 rAF，~16ms，不受磁盘/负载影响）；
          // 只有在 rAF 没回调（页面被节流）时才退回截图强制合成，保证最坏情况下不比原来差。
          let pumpedByFrame = 0, pumpedByShot = 0;
          const dragPump = async () => {
            try {
              const fired = await core.pumpFrame(page, {
                onStalled: async () => { pumpedByShot += 1; await core.shot(page, opts.key || "game", "drag-pump"); },
              });
              if (fired) pumpedByFrame += 1;
            } catch { /* 推不动就算了 */ }
          };
          // 拖拽时序（holdMs/postMs/pumps…）从注册表取，别写死在代码里 ——
          // 这几个数是 florr 实测出来的，换游戏/换机器都要重新调（见 def.backpack.drag）。
          const dragCfg = def?.backpack?.drag || def?.loadout?.drag || {};
          // ⚠️ 返回值**只是按下点坐标**，不是"拿起来了"的判据：dragEquipFast 无论
          // 成功失败都无条件返回它。曾经写成 `landed = !!held && ...`，于是
          // `!held` 那条"源拿不起"分支成了**死代码**、永不触发，
          // 把"没拿起"和"拿起了但没落下"两种完全不同的故障混成一句"没落地"，
          // 真因就被埋掉了（这是"查不出为什么换不上"的一层）。
          pressAt = await core.dragEquipFast(page, src.rel, dst, { pump: dragPump, ...dragCfg });
          // 松手后等游戏画完再回读（实测 320ms 偶尔读到"还没重绘"的中间态，450ms 稳）
          await page.waitForTimeout(450);
          out.issued += 1;
          // ⚠️ **拖拽会静默失败** —— 这是"装备并没有换上最高等级的"最难查的一层：
          // 真机上拖了 3 次，卡组一个像素都没变，而日志照样写"拖动 …->槽位#1"、
          // applied 照样算 3，上层于是以为换好了。所以拖完必须**回读验证**。
          chk = await readSlotRarity(dst);
          // 落地判据：**只看目标格底色变没变**（确定性像素信号）。
          // 为什么不能再用"回读稀有度对不对得上"当判据：卡组槽位显示的是花瓣**本体色**
          // （玫瑰=红、基本=绿、豌豆=绿），**不是**稀有度色板；拿它去比 want，
          // 会把一次**真落地**判成失败（换上玫瑰后读出红→被当成 legendary≠unusual 而否决）。
          // 所以稀有度只写进日志供人看，**不参与裁决**。
          const changed = !!(beforeRgb && chk.rgb && !sameRgb(beforeRgb, chk.rgb));
          landed = changed;
          if (landed) {
            out.applied += 1;
            out.log.push(`拖动 背包#${p.from}「${p.name}」-> 槽位#${p.to + 1}（${p.reason}${p.replaced ? `，换下 ${p.replaced}` : ""}）✓ 槽位底色变了 ${hex(beforeRgb)}→${hex(chk.rgb)}${attempt > 1 ? `（第${attempt}次拖拽）` : ""}`);
          } else {
            // 这里**刻意不下"是没拿起还是没落下"的结论** —— 只看像素分不出来，
            // 硬猜会把排查引向错的方向（历史上就是这么把真因埋掉的）。
            // 按下点记进 unverified，配合 shot 可以离线复盘。
            out.unverified.push({ from: p.from, to: p.to, name: p.name, want, got: chk.rarity, pressAt, shot: chk.shot, attempt });
            out.log.push(`拖动 背包#${p.from}「${p.name}」-> 槽位#${p.to + 1}：第${attempt}次「没落地」（目标格底色 ${hex(beforeRgb)}→${hex(chk.rgb)} 未变；回读稀有度 ${chk.rarity || "读不出"}，仅参考）`);
          }
        }
        if (!landed) out.log.push(`  ↳ 槽位#${p.to + 1} 连续 3 次拖拽仍未落地`);
      }
      if (picks.length > cap) out.log.push(`本轮只做前 ${cap} 个改动，剩下的下一轮再说`);
    }
    out.dryRun = dry;
  } finally {
    if (opened) {
      // 关闭按钮同样走"模型找 / 注册表当提示"这条路
      await tales.closeBackpack(page, def, core, { ...opts, ctx }).catch(() => {});
    }
    await page.waitForTimeout(600);
  }
  if (out.applied === 0) {
    if (out.issued > 0) {
      // 拖了但一次都没落地 —— 这是真机上实际发生过的形态，必须显式报出来，
      // 而不是像以前那样安静地"applied=0 或 applied=N"让人以为换成功了。
      out.reason = `${out.reason}；拖拽 ${out.issued} 次全部**没落地**（回读目标槽位底色没变）——`
        + `多半是"拖动装备"这条交互在这台机器/这个分辨率下没被游戏接受，需要重新确认为什么`;
    } else if (out.dryRun && out.picks.length) {
      out.reason = `${out.reason}（预演：算出 ${out.picks.length} 个改动，一格都没动）`;
    } else if (out.skipped.length) {
      out.reason = `${out.reason}；但安全闸挡下 ${out.skipped.length} 项（${out.skipped[0].reason}）`;
    } else if (!out.picks.length) {
      out.reason = "无需改动";
    }
  }
  // 模型复核的参与度 —— 这一层唯一该看的 KPI（见 review.mjs 的文件头）。
  // 复核次数衡量"模型被用起来没有"，推翻次数衡量"它到底有没有用"。
  if (out.modelReviews > 0) {
    out.reason += ` ｜模型复核 ${out.modelReviews} 次（推翻像素 ${out.modelOverruled || 0} 次）`;
  }
  return out;
}

