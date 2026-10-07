// ego-game-daemon / zones.mjs —— florr.io「地图 / 区域」目录 + 等级适配 + 锁定判断
//
// 为什么需要这个模块（2026-09-30 玩家要求「完善地图的理解，很多地图还没解锁」）：
//   在此之前**代码里没有任何区域目录** —— zone.mjs 只从屏幕上 OCR 出一个**自由文本**名字用来记账，
//   既不知道"一共有哪些区域"、也不知道"这片区域几级适合去"、更不知道"等级太高会被锁掉攻击"。
//   后果：① 同一个区域被读成各种变体就各记一条（实测 ledger 里 Jardim / Jardin / Jardi / Jardn /
//   Jardii / Jardoo / Jardio / Jardinière / Jarti 全是同一个**花园**，被拆成 10+ 条）；
//   ② 决策模型（122B）想"往沙漠推"时，代码无从校验、也帮不上任何忙。
//   本模块给出一张**结构化目录** + **等级适配判定**，并生成注入提示词的文本块。
//
// 数据来源（都是官方/社区攻略，不是本仓库臆造）：
//   · florr.io 官方 Wiki「Zones」——难度递增分区 + **等级过高会锁掉攻击**
//     （原文 "for every 15 levels the player gains, they will lose the ability to attack in the
//      zone before"，即 Easy 15 级锁 / Medium 30 级锁 / Hard 45 级锁）→ 本站的 `attackMax`。
//   · 本地攻略 `guides/202609142235-florr.io_地图区域与刷怪路线.md` 与 acgo.cn 花园分区表
//     （C1 1~10 级 / C2-4 10~25 / C5-7 20~40 / C8-9 35+）→ `recMin`（建议进入等级）。
//   · 本地攻略 `guides/1790602490389-强势卡组与区域配装meta.md` → 各区域必攒花瓣 `drops`。
//
// ⚠️ `recMin` 是**建议值**（社区经验），不保证与游戏当前版本逐字一致 —— 它只是给决策模型的**参考系**，
//    不是硬闸门；真正的硬规则是 `attackMax`（引擎级：超过上限就锁攻击）。数值不合适时，改本文件即可。
//    纯函数、不碰浏览器/网络 —— 判错会把整局带偏，必须能脱离真实环境单测。

/** 难度梯队（用于排序 / 展示；n 越大越难）。 */
export const ZONE_TIER_RANK = {
  starter: 0, easy: 1, medium: 2, dungeon: 2, hard: 3, elite: 4, hell: 5,
};

/**
 * 区域目录（florr.io）。
 *   id       稳定标识（代码用）
 *   name/en  中文名 / 英文名（提示词用）
 *   tier     难度梯队（见 ZONE_TIER_RANK）
 *   recMin   建议进入等级（社区经验，null = 未知）
 *   attackMax 攻击等级上限（**引擎级硬规则**；超过它在此区域打不了怪，null = 未知）
 *   bg       地图底色（官方 Wiki：不同底色区分区域）
 *   drops    该区域值得攒的花瓣（帮模型"先定要攒哪张卡，再决定去哪"）
 *   aliases  能识别的写法（含 OCR 变体）—— 归一化的依据
 */
export const ZONE_CATALOG = [
  { id: "training", name: "训练场", en: "Training Grounds", tier: "starter",
    recMin: 1, attackMax: 1, bg: null, drops: [],
    aliases: ["训练场", "练习场", "training", "training grounds"],
    note: "开局新手引导区，只能进一次；之后无法再进。" },

  { id: "garden", name: "花园", en: "Garden", tier: "easy",
    recMin: 1, attackMax: 14, bg: "绿色", drops: ["叶子", "玫瑰", "土", "玉米", "轻"],
    aliases: ["花园", "garden", "jardim", "jardin", "jardi", "jardn", "jardii", "jardoo",
      "jardio", "jardinière", "jarti", "jardin."],
    note: "出生地图 / 新手老家；C1~C9 分区，越外圈怪越强。**等级 15 起会锁掉攻击**。" },

  { id: "anthell", name: "蚂蚁地狱", en: "Ant Hell", tier: "dungeon",
    recMin: 10, attackMax: null, bg: null, drops: ["Wing", "青卡"],
    aliases: ["蚂蚁地狱", "蚂蚁", "ant hell", "anthell", "anthill", "蚁地狱"],
    note: "副本；刷 Wing 与青卡的早期富矿。" },

  { id: "sewers", name: "下水道", en: "Sewers", tier: "dungeon",
    recMin: 10, attackMax: null, bg: null, drops: ["翅", "灰尘"],
    aliases: ["下水道", "sewer", "sewers"],
    note: "从花园 C2 进入；中后期冲级路线（攻略：下水道冲 100 级）。" },

  { id: "pyramid", name: "金字塔", en: "Pyramid", tier: "dungeon",
    recMin: 20, attackMax: null, bg: null, drops: [],
    aliases: ["金字塔", "pyramid"],
    note: "副本。" },

  { id: "desert", name: "沙漠", en: "Desert", tier: "medium",
    recMin: 15, attackMax: 29, bg: "黄色", drops: ["稀有花瓣", "Pincer", "Iris", "闪亮瓢虫(Yggdrasil)"],
    aliases: ["沙漠", "desert", "deserto", "无边沙漠"],
    note: "中等区（黄底）。稀有花瓣多；Shiny Ladybug 在此刷新（Yggdrasil 来源）。**等级 30 起锁攻击**。" },

  { id: "ocean", name: "海洋", en: "Ocean", tier: "medium",
    recMin: 20, attackMax: null, bg: null, drops: ["闪电", "泡泡", "Coral"],
    aliases: ["海洋", "ocean", "oceano", "浅海"],
    note: "中期赶路可取；掉闪电/泡泡。" },

  { id: "factory", name: "工厂", en: "Factory", tier: "medium",
    recMin: 20, attackMax: null, bg: null, drops: ["机械导弹", "阴阳"],
    aliases: ["工厂", "factory", "废弃工厂"],
    note: "弹幕多；攒机械导弹。" },

  { id: "jungle", name: "丛林", en: "Jungle", tier: "hard",
    recMin: 25, attackMax: null, bg: null, drops: ["金叶"],
    aliases: ["丛林", "jungle", "潮汐丛林"],
    note: "螳螂/胡蜂都不好惹；顶级配装的金叶出处。" },

  { id: "fireanthell", name: "火蚁地狱", en: "Fire Ant Hell", tier: "hard",
    recMin: 25, attackMax: null, bg: null, drops: ["丝兰(Yucca)", "骨头"],
    aliases: ["火蚁地狱", "火蚁", "fire ant hell"],
    note: "丝兰 / 骨头出处。" },

  { id: "termitehell", name: "白蚁地狱", en: "Termite Hell", tier: "elite",
    recMin: 35, attackMax: null, bg: null, drops: ["Triangle"],
    aliases: ["白蚁地狱", "白蚁", "termite hell"],
    note: "刷 Triangle 到 Ultra。" },

  { id: "blackanthell", name: "黑蚁地狱", en: "Black Ant Hell", tier: "elite",
    recMin: 35, attackMax: null, bg: null, drops: ["蚁卵", "玻璃"],
    aliases: ["黑蚁地狱", "黑蚁", "black ant hell"],
    note: "蚁卵 / 玻璃出处。" },

  { id: "hel", name: "冥界", en: "Hel", tier: "hell",
    recMin: 40, attackMax: null, bg: "灰色", drops: [],
    aliases: ["冥界", "地狱", "hel", "hell", "冥界地狱"],
    note: "高危：精英 + S 级生物，暴毙风险大。" },
];

const CJK = /[\u4e00-\u9fff]/;

// ⚠️ `Number(null) === 0`、`Number("") === 0` —— 直接 Number() 会把"等级未知"当成 0 级，
// 于是把花园判成"未解锁"（0 < 1）、把 nextUnlock 判成"该解锁 10 级区域"。等级就是等级，
// 未知必须是 null（→ unknown），不能悄悄变成 0。
const num = (v) => {
  if (v == null || v === "" || typeof v === "boolean") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export const ZONE_BY_ID = new Map(ZONE_CATALOG.map((z) => [z.id, z]));

// 别名 → id 的精确索引（小写化）。同一别名被两个区域占用时**先到先得**（目录顺序即优先级）。
const ZONE_ALIAS_INDEX = (() => {
  const m = new Map();
  for (const z of ZONE_CATALOG) {
    for (const a of z.aliases) {
      const k = String(a).trim().toLowerCase();
      if (k && !m.has(k)) m.set(k, z.id);
    }
  }
  return m;
})();

export function zoneById(id) {
  return ZONE_BY_ID.get(String(id)) || null;
}

/**
 * 把一个**自由文本**区域名（OCR / 模型读到的）归一成目录里的 id。
 * 认不出来 → null（绝不硬塞一个"最像的"）。
 *
 * 三段判定，从严到宽：
 *   ① 精确命中别名索引；
 *   ② 拉丁文家族前缀（>=4 字符）：OCR 常把同一区域写成 jardim/jardin/jardi/jardn… → 花园；
 *   ③ 中文前缀（>=2 字）：处理「练习场 001」这类带尾巴的读法。
 * 匿名记账名（`区域#3`）、空、`null`/`未知` 一律 → null。
 */
export function normalizeZoneName(raw) {
  let s = String(raw ?? "").trim().toLowerCase();
  s = s.replace(/[.\s·、]+$/g, "");
  if (!s || s === "null" || s === "undefined" || s === "none" || s === "未知" || s === "无") return null;
  if (/^区域#?\d+$/.test(s)) return null;      // 匿名记账名，不是真区域
  if (ZONE_ALIAS_INDEX.has(s)) return ZONE_ALIAS_INDEX.get(s);
  for (const z of ZONE_CATALOG) {
    for (const a of z.aliases) {
      const k = String(a).trim().toLowerCase();
      if (k.length >= 4 && (s.startsWith(k) || k.startsWith(s))) return z.id;
      if (CJK.test(k) && k.length >= 2 && s.startsWith(k)) return z.id;
    }
  }
  return null;
}

/**
 * 区域对当前等级的适配状态：
 *   "overleveled" —— 等级**超过攻击上限**（引擎级：在这里打不了怪，画面变暗、花瓣消失，要往更难一侧走）
 *   "locked"      —— 还没到**建议进入等级**（怪明显强于你，进去多半是送）
 *   "fit"         —— 适配
 *   "unknown"     —— 认不出区域 / 等级缺失
 */
export function zoneStatus(level, id) {
  const z = zoneById(id);
  if (!z) return "unknown";
  const lv = num(level);
  if (lv == null) return "unknown";
  if (z.attackMax != null && lv > z.attackMax) return "overleveled";
  if (z.recMin != null && lv < z.recMin) return "locked";
  return "fit";
}

/**
 * 2026-10-04：betterflorr 数据闸门用的纯函数。给定 betterflorr 直读等级 + 当前区域原始名，
 * 判定 bot 在该区是否「等级过高（overleveled）」。overleveled 时该区怪是平凡怪，VLM 报的高
 * danger 必为误读（把弱怪当威胁）→ 应被压制（不触发强制后撤）。
 * 等级或区域缺失 → false（不抑制，保持原行为；宁可多撤一次，也不在识别不到时乱压）。
 */
export function isOverleveledForZone(level, zoneRaw) {
  const lv = num(level);
  if (lv == null) return false;
  const id = normalizeZoneName(zoneRaw);
  if (!id) return false;
  return zoneStatus(lv, id) === "overleveled";
}

/**
 * 2026-10-04：一个区域名是否「具体」（应推进 zoneCurrent）。
 * 匿名记账名（区域#1 / 区域#N，OCR/VLM 失败的兜底）normalize 后返回 null → 不算具体区域，
 * 绝不能拿它覆盖 zoneCurrent —— 否则 overleveled 危险闸门会因 zoneCurrent 抖到区域#N 而失效。
 * null / 空串 / 区域#N → false；花园 / 沙漠 / 任何真区域别名 → true。
 */
export function isConcreteZone(raw) {
  if (raw == null) return false;
  return normalizeZoneName(raw) != null;
}

/** 按当前等级把目录分三堆。 */
export function zonesForLevel(level) {
  const fit = [], overleveled = [], locked = [], unknown = [];
  for (const z of ZONE_CATALOG) {
    const st = zoneStatus(level, z.id);
    if (st === "fit") fit.push(z);
    else if (st === "overleveled") overleveled.push(z);
    else if (st === "locked") locked.push(z);
    else unknown.push(z);
  }
  return { fit, overleveled, locked, unknown };
}

/**
 * 「下一片可以解锁的新地图」= 建议等级最低的那片**当前还进不去**的区域。
 * 返回 { id, name, en, recMin, gap }；没有可解锁的（全解锁了）→ null。
 * 这是「优先升级」最有说服力的理由之一（再升 N 级就能开新图）。
 */
export function nextUnlock(level) {
  const lv = num(level);
  if (lv == null) return null;
  const locked = ZONE_CATALOG.filter((z) => z.recMin != null && lv < z.recMin);
  if (!locked.length) return null;
  // 只按建议等级排序；**同分保持目录顺序**（Array.prototype.sort 稳定）——
  // 让结果确定、可复现（白蚁地狱与黑蚁地狱都是 35 级时，取目录里靠前的那个）。
  locked.sort((a, b) => a.recMin - b.recMin);
  const z = locked[0];
  return { id: z.id, name: z.name, en: z.en, recMin: z.recMin, gap: z.recMin - lv };
}

/** 便利：把目录里的一个区域渲染成「名字(建议N级+)」。 */
const tag = (z) => (z.recMin != null ? `${z.name}(${z.recMin}+)` : z.name);

/**
 * 2026-10-04：「优先刷级」的核心推荐——给定等级，返回**最适合去冲级**的那片 fit 区。
 *
 * 为什么需要：原来 buildZoneBlock 把"适合去"的区**平铺**列出（花园/沙漠之外所有 fit 区并列），
 * 决策模型看到一长串就"就近乱逛"，结果长期蹲在等级过高的花园/沙漠磨平凡怪、升级极慢。
 * 这里把它压缩成一个**具体地名**：fit 区里 recMin 最高的那片（recMin 越高 = 该区怪等级越高 =
 * 单只经验越多），就是当前等级**经验效率最高**的刷级点；同 recMin 保持目录顺序（稳定、可复现）。
 *
 * 返回 { id, name, en, recMin, ... }；没有 fit 区（全 locked / 全 overleveled / 全 unknown）→ null。
 */
export function bestFitZone(level) {
  const lv = num(level);
  if (lv == null) return null;
  const fit = zonesForLevel(lv).fit;
  if (!fit.length) return null;
  // recMin 降序（经验多→前）；同分保目录顺序（Array.sort 稳定）。
  const sorted = [...fit].sort((a, b) => (Number(b.recMin) || 0) - (Number(a.recMin) || 0));
  return sorted[0];
}

/**
 * 2026-10-04（三）：区域可达性（传送门图）的**近似**表。
 *
 * 为什么需要：bot 只能从「当前区域一步能走到的传送门」离开，不能凭空跳到高阶区。
 * 上一版 bestFitZone 返回**全局** recMin 最高的 fit 区（如 29 级在花园 → 丛林/火蚁地狱，
 * recMin 25），但花园一步只连下水道/蚂蚁地狱/沙漠 —— 3B 朝一个根本没门的屏幕坐标走、
 * 撞墙后永远出不去，现场就是 garden 里 xpPct 纹丝不动、zone_enter 只有花园。
 * 所以"优先刷级"推荐必须优先给**当前区一步可达**的 fit 区，让 3B 朝一扇真门走。
 *
 * 来源：florr.io 传送门常识（花园是枢纽）。⚠️ 近似、未穷尽；某区不在表里 / 邻居无 fit 区时，
 *   nearestFitZone 退化为 bestFitZone（全局最高），不报错。
 */
export const ZONE_ADJACENCY = {
  training: ["garden"],
  garden: ["desert", "sewers", "anthell"],
  desert: ["garden", "ocean", "factory"],
  sewers: ["garden", "anthell"],
  anthell: ["garden", "sewers"],
  ocean: ["desert", "factory", "jungle"],
  factory: ["desert", "ocean", "jungle"],
  jungle: ["ocean", "factory", "fireanthell"],
  fireanthell: ["jungle", "termitehell"],
  termitehell: ["fireanthell", "blackanthell"],
  blackanthell: ["termitehell"],
  pyramid: ["desert"],
  hel: ["jungle"],
};

/**
 * 2026-10-04（三）：当前等级下、**从 currentId 一步可达**的 fit 区里 recMin 最高的那片
 * （= 现在就能走过去刷级的最佳去向）。currentId 缺失 / 不在邻接表 / 邻居里没有 fit 区 →
 * 退化为 bestFitZone(level)（全局最高 recMin 的 fit 区）。纯函数。
 */
export function nearestFitZone(level, currentId) {
  const lv = num(level);
  if (lv == null) return bestFitZone(level);
  const id = normalizeZoneName(currentId);
  if (!id) return bestFitZone(level);
  const adj = ZONE_ADJACENCY[id];
  if (!adj || !adj.length) return bestFitZone(level);
  const fitAdj = adj
    .map((zid) => zoneById(zid))
    .filter((z) => z && zoneStatus(lv, z.id) === "fit");
  if (!fitAdj.length) return bestFitZone(level);
  const sorted = [...fitAdj].sort((a, b) => (Number(b.recMin) || 0) - (Number(a.recMin) || 0));
  return sorted[0];
}

/**
 * 生成注入**决策模型**（planner，122B）的「地图 / 区域」块。
 * 信息量给足（当前位置 / 可去 / 锁死 / 未解锁 / 下一片新图 / 各区域掉落），但控制在 ~8 行内。
 * 等级缺失 → 返回空串（调用方按"没有这块"处理，绝不编造）。
 */
export function buildZoneBlock({ level, currentRaw = null, maxLines = 12 } = {}) {
  const lv = num(level);
  if (lv == null) return "";
  const curId = normalizeZoneName(currentRaw);
  const cur = curId ? zoneById(curId) : null;
  const { fit, overleveled, locked } = zonesForLevel(lv);
  const nu = nextUnlock(lv);
  // ★ 2026-10-04：当前等级经验效率最高的刷级点（fit 区里 recMin 最高的那片）。
  //   ★ 2026-10-04（三）：若当前区已 overleveled，**优先给一步可达的 fit 区**（nearestFitZone）
  //     —— 否则推荐一个花园一步到不了的区（丛林/火蚁地狱），3B 朝没门的墙走、永远出不去。
  const best = (cur && zoneStatus(lv, cur.id) === "overleveled")
    ? nearestFitZone(lv, cur.id)
    : bestFitZone(lv);
  const L = [];
  L.push("【地图 / 区域】");

  if (cur) {
    const st = zoneStatus(lv, cur.id);
    const tail = st === "overleveled"
      ? `⚠️ **等级过高、在这里打不了怪**（你 ${lv} 级 > 上限 ${cur.attackMax}；画面变暗/花瓣消失就是这个原因，不是死亡）—— 该往**更难的一侧**移动`
      : st === "locked"
        ? `⚠️ 还没到建议等级（建议 ${cur.recMin} 级起），以保命为先`
        : "（等级适配）";
    L.push(`- 你当前在：${cur.name}${cur.en && cur.en !== cur.name ? `（${cur.en}）` : ""} —— ${tail}。`);
  } else if (currentRaw) {
    L.push(`- 你当前在：${String(currentRaw).slice(0, 20)}（不在已知目录里，按画面自行判断危险度）。`);
  }

  // ★ 2026-10-04：等级过高时**立刻离开**——明确点名"该去哪片"，别只说"往更难走"。
  //   经验效率最高的 fit 区（best）直接写进指令，把"别磨蹭"从口号变成可执行的去向。
  if (cur && zoneStatus(lv, cur.id) === "overleveled") {
    L.push(`- 🔴 **你已等级过高、在这片几乎刷不到经验** —— 立刻走到**地图边缘、继续往外走**进入`
      + `相连的下一区域（花园连沙漠/下水道/蚂蚁地狱）离开，去经验最多的「${best ? best.name : "适配区"}」`
      + `${best ? `（${best.recMin}+ 级怪，经验远高于此区）` : ""}刷级，别在等级过高的区磨蹭。`);
  }

  if (fit.length) {
    // fit 区按 recMin 降序（经验多→前），把「经验效率最高」的那片加粗标成首选。
    const ordered = [...fit].sort((a, b) => (Number(b.recMin) || 0) - (Number(a.recMin) || 0));
    const fitList = ordered
      .map((z) => (z === best ? `**${z.name}(${z.recMin}+)**` : `${z.name}(${z.recMin}+)`))
      .join("、");
    L.push(`- 当前等级 ${lv} **适合去（按经验从多到少，加粗=首选冲级区）**：${fitList}。`);
  }
  if (overleveled.length) L.push(`- **等级过高、打不了怪**（别回去浪费时间）：${overleveled.map((z) => z.name).join("、")}。`);
  if (locked.length) L.push(`- **还没解锁 / 等级不够**（别硬闯）：${locked.map((z) => `${z.name}(需${z.recMin})`).join("、")}。`);
  if (nu) L.push(`- 下一片可解锁的新地图：**${nu.name}** —— 再升 ${nu.gap} 级（到 ${nu.recMin} 级）即可解锁。`);

  const withDrops = fit.filter((z) => z.drops && z.drops.length);
  if (withDrops.length) {
    L.push(`- 各区域必攒花瓣（先定要攒哪张卡再决定去哪）：${withDrops.map((z) => `${z.name}→${z.drops.slice(0, 3).join("/")}`).join("；")}。`);
  }
  L.push("- 选图原则：去**当前等级适配、且能掉你要攒的卡**的区域；等级过高的区域是浪费时间，锁定的区域进去就是送死。");

  return L.slice(0, Math.max(1, Number(maxLines) || 12)).join("\n");
}

/**
 * 生成注入**操控模型**（decide，每步那个 3B）的**短**区域提示。
 * 只讲一件事：当前这片区域对你是"适配 / 打不了怪 / 太危险"——避免 3B 把"等级过高导致画面变暗"误判成
 * 死亡或加载。认不出区域 → 空串。
 */
export function buildZoneHint({ level, currentRaw = null } = {}) {
  const id = normalizeZoneName(currentRaw);
  if (!id) return "";
  const z = zoneById(id);
  const st = zoneStatus(level, z.id);
  if (st === "overleveled") {
    // ★ 2026-10-04：每步都点名"该去哪片"，给 3B 一个具体可寻路的目标（沿当前区域边缘找传送门离开），
    //   而不是模糊的"往更难走"——模糊指令让 3B 在花园里来回蹭、永远出不去。
    //   ★ 2026-10-04（二）：明确"传送门 = 地图边缘发光的小门、走上去即切换区域"——
    //     3B 原来只会朝一个屏幕坐标走、撞到花园边界就停，永远出不去。把"找传送门"这件事说清楚，
    //     它才知道该往边缘探、看到发光门就穿过去。
    const b = nearestFitZone(level, currentRaw);
    return `【区域】当前在「${z.name}」：你等级已超过该区域上限（${z.attackMax}），**在这里打不了怪、几乎没经验**`
      + `（画面变暗、花瓣消失是这个原因，不是死亡也不是加载）—— 立刻走到**地图边缘、继续往外走**进入`
      + `相连的下一区域，去经验更多的「${b ? b.name : "适配区"}」刷级；别在原地打平凡怪。`;
  }
  if (st === "locked") {
    return `【区域】当前在「${z.name}」：这里怪明显强于你的等级，**以保命为先**，别恋战。`;
  }
  return `【区域】当前在「${z.name}」（等级适配）。`;
}
