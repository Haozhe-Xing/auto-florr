// ego-game-daemon / petalstats.mjs —— 读花瓣的**战斗数值**，落盘到知识库，喂给配装决策。
//
// 背景（玩家 2026-09-22 要求「让大模型看一下具体卡牌的数值」）
// ----------------------------------------------------------------
// 原来的配装只按**稀有度**排序（稀有度本身靠格子底色读，确定性信号）。但同稀有度的花瓣
// 战斗数值差很多：一张「伤害 25、血量 45」的普通玫瑰，比「伤害 8、血量 12」的普通叶子
// 强得多；而 rarityRank 完全看不出这个区别，于是经常把"数值更高的低稀有度卡"排在后面、
// 或者同稀有度里挑了数值更差的那张。玩家要的是**按真实强度**配装，而不只是看稀有度。
//
// florr.io 里每张花瓣的战斗数值（伤害/生命/本体伤害/减伤…）只在**点开那张花瓣的详情面板**
// 时才显示（背包格子本身只画图标+名字，没有数字 —— 见 loadout.mjs 的调研结论）。
// 所以这条链的做法是：
//   ① 打开背包 → 逐张点开花瓣 → 详情面板弹出；
//   ② 裁详情那一小块、放大、问 VLM 读出数值（JSON）；
//   ③ 落盘到 petals.json（按 `名字|稀有度` 去重，跨轮累积）；
//   ④ chooseLoadout 把"真实强度分"作为同稀有度内的排序依据（默认只破平，可选跨稀有度加权）。
//
// 设计原则（和项目里「像素提议 + 模型复核」一致）：
//   · **确定性信号能拿的（稀有度、名字）不重复问模型**；这里只让模型读"别无他法的数值"。
//   · 模型答不出/JSON 坏/数字离谱 → 一律当"没读到"，不伪造、不猜（见 normalizePetalStats）。
//   · 整个扫描**只在显式开启时跑**（`--petal-stats on`），且只读、不动卡组 —— 它绝不碰拖拽，
//     不会把玩家的搭配改坏。验证前默认关着，避免在生产上引入未经验证的点击序列。
//   · 详情面板的位置由 `def.loadout.petalStatsBox`（相对坐标）给出，只是提示；
//     真值要在真帧上裁一次确认（项目里所有坐标都这待遇）。

import os from "node:os";
import fsp from "node:fs/promises";
import path from "node:path";
import { askCrop } from "./review.mjs";
import { efficiencyOf } from "./rl.mjs";           // 卡牌收集效率（强化学习奖励信号，单一真源）
import { canonName } from "./petalnames.mjs";     // 名字归一唯一入口（cleanPetalName 已在它内部）
import { decodePng, cropToBase64, rgbAt } from "../../ego-browser-core/scripts/pixels.mjs";
import { makeContext } from "../../ego-ui-locate/scripts/targets.mjs";

const RUNS = process.env.EGO_RUNS_DIR || path.join(os.homedir(), ".ego-game", "runs");

// ---------------------------------------------------------------- 数据模型

/**
 * 花瓣的战斗数值字段。florr.io 详情面板里出现的几项。
 * 字段名用**英文小写下划线**（和 VLM 提示词里给的键一致），解析时大小写/连字符都兼容。
 */
export const STAT_FIELDS = ["damage", "health", "bodyDamage", "bodyResist", "speed"];

/** 各字段的合理取值范围（解析时超出就当脏数据丢弃，绝不把"看错的数"当真）。 */
const STAT_BOUNDS = {
  damage: [0, 9999],
  health: [0, 9999],
  bodyDamage: [0, 9999],
  bodyResist: [0, 100],     // 减伤是百分比
  speed: [-80, 200],        // 速度加成，可为负（减速）
};

/**
 * 把 VLM 给的任意对象**安全地**规整成数值记录。
 *
 * 为什么这么啰嗦：模型可能返回
 *   · 字符串 "25" / "25%" / "伤害 25" / "1,200"
 *   · 把键写成中文（"伤害"）或带连字符（"body-damage"）
 *   · 给出明显离谱的数（读数抖动 / 把别处数字读串了）
 * 这些都要在**这里**兜掉，上层才能放心用返回的字段当真值。
 *
 * 任何一项读不出来 / 解析失败 / 越界 → 这一项直接不出现在结果里（undefined），
 * 而不是塞个 0（Number(null)===0，会把"没读到"悄悄变成"数值为 0"，见 review.mjs 的教训）。
 *
 * @returns {{damage?:number, health?:number, bodyDamage?:number, bodyResist?:number, speed?:number}}
 */
export function normalizePetalStats(o) {
  const out = {};
  if (!o || typeof o !== "object") return out;
  const pick = (...keys) => {
    for (const k of keys) {
      const v = o[k];
      if (v != null && v !== "") return v;
    }
    return undefined;
  };
  // 键名兼容表：中英文、连字符、大小写都尽量兜住
  const src = {
    damage: pick("damage", "Damage", "伤害", "dmg", "atk", "攻击"),
    health: pick("health", "Health", "生命", "hp", "生命值"),
    bodyDamage: pick("bodyDamage", "body_damage", "body-damage", "BodyDamage", "本体伤害", "bodyDmg"),
    bodyResist: pick("bodyResist", "body_resist", "body-resist", "BodyResist", "减伤", "resist", "Resist"),
    speed: pick("speed", "Speed", "速度", "spd", "moveSpeed"),
  };
  for (const f of STAT_FIELDS) {
    const raw = src[f];
    if (raw == null) continue;
    const n = parseStatNumber(raw);
    const [lo, hi] = STAT_BOUNDS[f];
    if (n == null || n < lo || n > hi) continue;   // 越界/解析不出 → 丢弃，不塞 0
    out[f] = n;
  }
  return out;
}

/** 把"可能带 %/逗号/单位/量词"的字符串解析成有限数；解析不出返回 null。 */
function parseStatNumber(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  // 只保留数字、小数点、负号；把 % 和千分位逗号、以及"伤害/生命"之类的量词都剥掉
  const m = v.replace(/,/g, "").match(/-?\d+(\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

/** 去重键：同名同稀有度 = 同一类花瓣 = 同一套数值。 */
export function petalKey(name, rarity) {
  return `${String(name || "").toLowerCase()}|${String(rarity || "").toLowerCase()}`;
}

/**
 * 把"战斗数值"折算成一个标量"强度分"，让不同花瓣能直接比大小。
 *
 * 思路（和 chooseLoadout 的角色分工一致）：
 *   · 输出型（offense）：伤害是命根子，权重最高；
 *   · 生存型（heal/defense）：血量和减伤才是它的贡献；
 *   · 功能型（utility）：数值面板通常就一两样，给个保底分即可，别让它靠"速度 +5"压过真输出。
 * 这里只做**同角色内部**的相对排序，所以绝对刻度不重要，只要"更强→分更高"即可。
 */
export function petalPower(stats, role = "offense") {
  if (!stats || typeof stats !== "object") return 0;
  const dmg = stats.damage || 0;
  const hp = stats.health || 0;
  const bd = stats.bodyDamage || 0;
  const br = stats.bodyResist || 0;
  const sp = stats.speed || 0;
  switch (role) {
    case "heal":
    case "defense":
      // 血量和减伤是生存卡的硬贡献；也捎带一点伤害/本体伤害（回血卡偶尔也打）
      return Math.round(hp * 2 + br * 6 + dmg * 0.5 + bd * 0.5);
    case "utility":
      // 功能卡按"减伤/血量/速度"给点保底，但不让它的数值喧宾夺主
      return Math.round(br * 2 + hp + Math.abs(sp) * 0.5);
    default: // offense
      // 伤害为主，本体碰撞伤害也计入（贴脸怪时本体伤害很疼）
      return Math.round(dmg * 2 + bd * 1.5 + hp * 0.3);
  }
}

/**
 * 合并两次读数（纯函数）。同一 `名字|稀有度` 的数值应当稳定，但 VLM 会抖，
 * 所以合并策略：
 *   · 字段层面取**并集**——谁有这个字段就留谁（补全读漏的项）；
 *   · 同字段冲突时，取"非 null 且更完整"的那次（两次都有就取较大的，读数偏小更常见：
 *     模型把"25"读成"2"或漏读一位；取大更贴近真值，且不影响排序方向）。
 * @returns 合并后的数值对象（只含定义过的字段）
 */
export function mergePetalStats(a, b) {
  const out = {};
  for (const f of STAT_FIELDS) {
    const va = a?.[f], vb = b?.[f];
    if (va == null && vb == null) continue;
    if (va == null) out[f] = vb;
    else if (vb == null) out[f] = va;
    else out[f] = Math.max(va, vb);   // 取较大：抗读数偏小
  }
  return out;
}

/** 已有的记录里"字段数"——用来在合并时偏向更完整的那次。 */
function completeness(s) {
  if (!s) return 0;
  return STAT_FIELDS.reduce((n, f) => n + (s[f] != null ? 1 : 0), 0);
}

// ---------------------------------------------------------------- 知识库（落盘）

export const petalsPath = (game) => path.join(RUNS, String(game), "petals.json");

/** 读整张表（name|rarity → { stats, role, at, reads }）。文件不存在/损坏 → {}。 */
export async function loadPetalStats(game) {
  try {
    const txt = await fsp.readFile(petalsPath(game), "utf8");
    const o = JSON.parse(txt);
    return o && typeof o === "object" ? o : {};
  } catch {
    return {};
  }
}

/** 覆盖写整张表。写失败不能影响主循环（内部吞异常）。 */
export async function savePetalStats(game, map) {
  try {
    await fsp.mkdir(path.join(RUNS, String(game)), { recursive: true });
    await fsp.writeFile(petalsPath(game), JSON.stringify(map, null, 2));
    return true;
  } catch {
    return false;
  }
}

/**
 * 把一次读数合并进表里（纯函数版，便于单测）。
 * @returns 新的完整表（不修改入参）
 */
export function upsertPetalStat(map, { name, rarity, role, stats }) {
  const norm = normalizePetalStats(stats);
  if (!name || !Object.keys(norm).length) return map;   // 没名字或没读到点东西 → 不记
  const k = petalKey(name, rarity);
  const prev = map[k];
  const merged = prev ? mergePetalStats(prev.stats, norm) : norm;
  const better =
    !prev || completeness(merged) >= completeness(prev.stats) ? merged : prev.stats;
  return {
    ...map,
    [k]: {
      name,
      rarity: rarity || null,
      role: prev?.role || role || null,
      stats: better,
      reads: (prev?.reads || 0) + 1,
      at: new Date().toISOString(),
    },
  };
}

/** 从表里查某个花瓣的强度分（没有记录 → null，调用方退化为"只看稀有度"）。 */
export function lookupPetalPower(map, name, rarity, role = "offense") {
  const rec = map?.[petalKey(name, rarity)];
  if (!rec || !rec.stats) return null;
  return petalPower(rec.stats, role);
}

// ---------------------------------------------------------------- 问模型（裁详情小块 → 读数值）

const DEFAULT_PETAL_STATS_PROMPT =
  "这是游戏《florr.io》里一个花瓣的**详情面板**（已放大）。请读出这个花瓣的战斗数值，"
  + "只输出 JSON、不要解释："
  + '{"damage": <每次攻击伤害>, "health": <增加的血量上限>, '
  + '"bodyDamage": <本体碰撞造成的伤害>, "bodyResist": <本体减伤百分比>, "speed": <速度加成>}。'
  + "**只填你在这个面板上真实看到的数字**，看不出/没有这一项就填 null（不要猜、不要编）。"
  + "注意：数字可能带单位（如 伤害 25、减伤 20%），忽略单位只留数字；没有某项就写 null。";

/**
 * 裁详情那一小块、放大、让 VLM 读出数值。任何一步失败 → 返回 null（不抛、不伪造）。
 *
 * @param box  详情面板所在的**相对坐标**框 [x0,y0,x1,y1]（0..1），由 def.loadout.petalStatsBox 给。
 *             不传就回退到整帧（更不可靠，但至少能跑）。
 */
export async function readPetalStatsFromImage(vlm, provider, img, box = null, opts = {}) {
  const prompt = opts.petalStatsPrompt ?? DEFAULT_PETAL_STATS_PROMPT;
  const o = await askCrop(vlm, provider, img, box, prompt, { scale: opts.scale ?? 3 });
  if (!o) return null;
  const norm = normalizePetalStats(o);
  return Object.keys(norm).length ? norm : null;
}

// ---------------------------------------------------------------- 扫描（带 IO：开背包 → 逐张点开 → 读）

/**
 * 打开背包、逐张点开花瓣的详情面板、读出战斗数值、落盘。
 *
 * **只读不改**：它只点击（不拖拽），绝不动玩家的卡组。点完由调用方（autoEquip 的 finally，
 * 或这里的 closeBackpack）统一关背包。
 *
 * 流程：
 *   ① 复用 readBackpack 打开背包并找到花瓣格子（和配装同一套检测，坐标现成）；
 *   ② 对每张格子（最多 maxScan 个，默认 12）做：plain click 选中 → 等详情弹出 →
 *      截图 → 裁详情框 → readPetalStatsFromImage → 合并进表；
 *   ③ 把表写回 petals.json；返回扫了多少、新增/更新了多少。
 *
 * 容错：单张读失败（点击没弹详情 / 模型没读出）只记 skipped，不影响别的张。
 *
 * @returns {{attempted, opened, scanned, saved, updated, skipped:string[], map, reason}}
 */
/**
 * 认出来的名字再洗一遍 —— 只留真可能是花瓣名的。
 *
 * 为什么必须洗（2026-09-24 真帧）：第一版认名接上之后 `petals.json` 立刻有了 5 条，
 *   但里面躺着一条 `s|rare`（dmg=10 hp=250）—— 模型把图标上的某个字母当成了名字。
 *   这种脏键会**永久占住库**（按 `名字|稀有度` 存），配装按 power 排序时也算它一份。
 *   复用 monitor 的 cleanPetalName（滤稀有度词/角标/色号/泛称），再补一条：
 *   **1~2 个 ASCII 字母不是花瓣名**（真名最短 3 个字母：bee/rose/leaf/peas/corn…）。
 */
function tidyName(v) {
  // ⚠️ 先过 canonName 归一再洗：模型每次用词可能不同（真机实测「米/大米」「刺/尖刺」混着来），
  //    `petals.json` 的键是 `名字|稀有度`，不归一就会把一张卡存成两条 —— 抖动的另一种形态，
  //    而且它是**永久**的（库会一直攒着这些碎片键，配装排序也算它们一份）。
  // ⚠️ 只留 `canonName`，**去掉原来的 `|| cleanPetalName(v)` 兜底**（2026-09-24）。
  //    理由一：`canonName` 内部第一句就是 `cleanPetalName`，所以那个兜底**本来就是死的**
  //    （canonName 返回 null ⇔ cleanPetalName 返回 null）。
  //    理由二：`canonName` 现在还多了"多选答案取主选"这一层，于是它可能**主动**否掉一个串
  //    （`普通/罕见` 每段都是稀有度词）。这时候兜底一旦生效，就会把那条本该被否掉的
  //    原始组合串**原样放回 `petals.json`** —— 键是 `名字|稀有度`，一进去就是永久脏键。
  //    即"归一更严"的地方不能留一条绕过它的后门。
  const s = canonName(v);
  if (!s) return null;
  if (/^[a-z]{1,2}$/i.test(s)) return null;
  return s;
}

export async function scanPetalStats(page, def, core, vlm, provider, opts = {}) {
  const out = {
    attempted: false, opened: false, scanned: 0, saved: 0, updated: 0,
    skipped: [], map: {}, reason: "skipped", game: opts.key || def?.game || null,
  };
  if (!vlm?.call || !provider) { out.reason = "没有可用的 VLM，读不出数值就不动"; return out; }
  const key = opts.key || def?.game;
  if (!key) { out.reason = "没有 game key，不知道落盘到哪"; return out; }

  // 依赖可注入：默认用真实现，单测用假的（不必开浏览器/不调模型）。
  // 这样"点开→截图→读数→落盘"这条链的逻辑能被端到端假测钉死（见 test-petalstats.mjs 第 ⑦ 节），
  // 而真正需要真帧的只有"详情面板在哪、点了弹不弹" —— 那条留给将来的 test-petalstats-live.mjs。
  const D = opts.deps || {};
  const readBackpack = D.readBackpack || (await import("./talents.mjs")).readBackpack;
  const closeBackpack = D.closeBackpack || (await import("./talents.mjs")).closeBackpack;
  const decodePngFn = D.decodePng || decodePng;
  const loadMap = D.loadPetalStats || loadPetalStats;
  const saveMap = D.savePetalStats || savePetalStats;
  const readStats = D.readPetalStatsFromImage || readPetalStatsFromImage;
  const ctx = opts.ctx || makeContext({ def, key, vlm, provider, cachePath: opts.cachePath });

  out.attempted = true;
  let bp = null;
  try {
    // ① 打开背包 + 找格子（和 autoEquip 同源，坐标就是 `rel` 相对坐标）
    bp = await readBackpack(page, def, core, { ...opts, ctx, maxScan: Math.max(opts.maxScan ?? 12, 12) });
    if (!bp.opened || !bp.slots.length) {
      out.reason = bp?.reason || "背包没打开或没识别出花瓣格子";
      return out;
    }
    out.opened = true;

    //
    // ── ①b 认名字（2026-09-24 修的是一个**100% 静默失效**）──
    //   `readBackpack` 返回的 slots **只有坐标**（`{cx,cy,rel}`），**不带 name** ——
    //   而下面拿 `slot.name` 当"这张卡叫什么"，它恒为 undefined → 每一张都走到
    //   "读到了数值但认不出名字"被跳过 → `petals.json` **永远是空的**，而且**全程不报错**
    //   （日志只显示 `skipped 12`，看上去像"这次没读到"，实际是结构性失效）。
    //
    //   ⚠️ 为什么单测一直绿：**假件比真实实现慷慨** —— test-petalstats 里的假
    //   `readBackpack` 返回的 slots 是**自带 name** 的，所以这条链在测试里从来没走过
    //   "没名字"的分支。教训：假件要按**真实实现的返回契约**造，别按"我希望它有"造。
    //
    //   → 名字没带就自己认：拿开背包那张截图 + 格子坐标跑 `identifyPetals`（可注入便于单测）。
    const needNames = bp.slots.some((s) => !s.name);
    let slots = bp.slots;
    if (needNames) {
      const half = Math.round((def?.loadout?.boxSize ?? 64) / 2);
      const boxes = bp.slots.map((s) => [
        Math.max(0, Math.round(s.cx - half)), Math.max(0, Math.round(s.cy - half)),
        Math.round(s.cx + half), Math.round(s.cy + half),
      ]);
      let idd = [];
      try {
        if (D.identifyPetals) {
          idd = (await D.identifyPetals(boxes)) || [];
        } else {
          const LO = await import("./loadout.mjs");
          const rules = LO.loadoutRules({}, def);
          const bimg = bp.img || decodePngFn(await fsp.readFile(bp.shot));
          idd = (await LO.identifyPetals(vlm, provider, bimg, boxes, { rules, key })) || [];
        }
      } catch { idd = []; }        // 认不出名字不拖累数值扫描，下面照旧按"没名字"跳过
      // ⚠️ 只填**空位**，绝不覆盖调用方已经给的名字（opts.knownNames 那条路仍然优先）
      slots = bp.slots.map((s, n) => (s.name ? s : {
        ...s,
        name: tidyName(idd[n]?.name),
        rarity: s.rarity || idd[n]?.rarity || null,
        role: s.role || idd[n]?.role || null,
      }));
      // 认出几个名字必须**看得见**：否则下次再出"petals.json 是空的"，还是只能靠猜。
      out.identified = slots.filter((s) => s.name).length;
      out.identifiedOf = slots.length;
    }

    const box = def?.loadout?.petalStatsBox || null;   // 详情框相对坐标（提示）
    let map = await loadMap(key);
    const knownBefore = Object.keys(map).length;

    for (const slot of slots) {
      const [fx, fy] = slot.rel;
      try {
        // ② 点一下选中这张花瓣（plain click，不拖拽）→ 详情面板弹出
        const [ax, ay] = await core.at(page, fx, fy);
        await page.mouse.click(ax, ay);
        await page.waitForTimeout(opts.popupWaitMs ?? 350);   // 等详情渲染

        // ②b 截图 → 裁详情框 → 读数值
        const s = await core.shot(page, key, "petal-stats");
        const img = s?.img || decodePngFn(await fsp.readFile(s.screenshot));
        const stats = await readStats(vlm, provider, img, box, {
          scale: opts.scale ?? 3,
          petalStatsPrompt: opts.petalStatsPrompt,
        });
        if (!stats) { out.skipped.push(`${slot.cx},${slot.cy}:读不出数值`); continue; }

        // 名字从已识别结果里拿（autoEquip 同一步会先 identify；这里没有就只记数值不记名字）
        const name = slot.name || opts.knownNames?.[`${slot.cx},${slot.cy}`] || null;
        const rarity = slot.rarity || opts.knownRarities?.[`${slot.cx},${slot.cy}`] || null;
        if (!name) { out.skipped.push(`${slot.cx},${slot.cy}:读到了数值但认不出名字`); continue; }

        const k = petalKey(name, rarity);
        const wasNew = !map[k];
        map = upsertPetalStat(map, { name, rarity, role: slot.role || null, stats });
        out.scanned += 1;
        if (wasNew) out.saved += 1; else out.updated += 1;
      } catch (err) {
        out.skipped.push(`${slot.cx},${slot.cy}:${String(err.message || err)}`);
        continue;
      }
    }

    await saveMap(key, map);
    out.map = map;
    out.reason = `扫描 ${out.scanned} 张（新增 ${out.saved}、更新 ${out.updated}、跳过 ${out.skipped.length}）；库里共 ${Object.keys(map).length} 条（之前 ${knownBefore}）`;
    // "认出了几个名字"必须进日志：这是"petals.json 为什么是空的"第一个要查的数
    // （认名 0/N → 卡在识别；认名 N/N 却 scanned 0 → 卡在数值框 petalStatsBox）。
    if (out.identified != null) out.reason += `；认名 ${out.identified}/${out.identifiedOf}`;
    if (out.skipped.length) out.reason += `；跳过：${out.skipped.slice(0, 5).join(" | ")}${out.skipped.length > 5 ? " …" : ""}`;
  } finally {
    // ③ 关背包（readBackpack 没负责关；交给调用方语义一致的 closeBackpack）
    if (bp?.opened) {
      await closeBackpack(page, def, core, { ...opts, ctx }).catch(() => {});
    }
    await page.waitForTimeout(300);
  }
  return out;
}

// ---------------------------------------------------------------- 背包卡牌统计（数量 + 稀有度）

// 决策层连续说"本阶段不查看背包"达几次之后，评测读数不再等（见 bagInventoryDue 的 ② 闸）。
// 取 3：plan 每约 3 分钟刷新一次，3 次 ≈ 一个刷新周期内，足够尊重决策层，又不至于饿死扫描。
export const BAG_REFUSAL_CAP = 3;

export const bagInventoryPath = (game) => path.join(RUNS, String(game), "bag-inventory.json");

/** 读最近一次背包快照（落盘用，跨轮保底）。文件不存在/损坏 → {}。 */
export async function loadBagInventory(game) {
  try {
    const txt = await fsp.readFile(bagInventoryPath(game), "utf8");
    const o = JSON.parse(txt);
    return o && typeof o === "object" ? o : {};
  } catch {
    return {};
  }
}

/** 覆盖写背包快照。写失败不能影响主循环（内部吞异常）。 */
export async function saveBagInventory(game, obj) {
  try {
    await fsp.mkdir(path.join(RUNS, String(game)), { recursive: true });
    await fsp.writeFile(bagInventoryPath(game), JSON.stringify(obj, null, 2));
    return true;
  } catch {
    return false;
  }
}

/**
 * 扫描**失败**时只叠加失败元信息，**绝不动上一次成功的数字**。
 *
 * 🔴 真机事故（2026-10-04，RSI 路）：i=6 那次读到 5 张，之后几次「背包没开 / 一张没认
 *    出来」照样走 saveBagInventory 把 total 写成 0 ⇒ 面板从那一刻起永远显示 0。看上去
 *    像"背包统计停了"，其实是**好读数被失败读数冲掉了**。
 *    背包统计是评测读数（用户定调：跟经验等级一类、独立于 RSI），一次扫描失败只能
 *    记「失败」，不能把数字清零 —— 清零比不刷新更糟：不刷新至少还是上一帧的真值。
 *
 * @returns {Promise<object|null>} 合并后的快照（读不到就返回 null）
 */
export async function mergeBagInventoryFail(game, { at, reason, opened, slots } = {}) {
  try {
    const prevObj = await loadBagInventory(game);
    // 🔴 loadBagInventory 读不到时返回的是 **{}（空对象，不是 null）** —— 空对象照样
    //    truthy，直接 `{...prev}` 会让下面那套默认值一个都不生效（首次失败就得到
    //    total=undefined，而不是 0）。判"有没有上次快照"必须看**有没有键**。
    const prev = (prevObj && typeof prevObj === "object" && Object.keys(prevObj).length > 0)
      ? prevObj : null;
    const obj = prev ? { ...prev } : {
      total: 0, stacks: 0, byRarity: {}, byPetal: {}, via: null, model: null,
      views: 0, complete: false, at: null,
    };
    obj.stale = true;                                  // 数字是**上一帧**的，不是本轮的
    obj.failStreak = (Number(obj.failStreak) || 0) + 1;
    obj.lastFailAt = at || new Date().toISOString();
    obj.failOpened = !!opened;
    obj.failSlots = Number(slots) || 0;
    obj.lastFailReason = String(reason || "背包没开 / 一张没认出来").slice(0, 240);
    await saveBagInventory(game, obj);
    return obj;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- 背包面板：整屏阅读（名字 + 数量）
//
// 为什么改成"整屏读"而不是"逐格裁"（2026-09-29 在真帧上定的）：
//   · 格子右上角的数量徽标 xN **会向右上溢出到邻格**（本格 x32 的右边缘压在右邻格上方约 20px）。
//     逐格裁剪时右邻格的徽标会落进本格裁剪图的右缘 → 徽标"归属哪一格"就错了。
//     真机上踩过：把右邻格的 ×4 记到「橙子」头上（橙子其实只有 1 张）。
//     整屏读没有归属歧义 —— 读到的每一行，就是它**下面**那一格。
//   · 整屏 1910×842 里徽标只有约 24×16px，1:1 直接扔给模型读不出来（3B 实测把「xN」读成 x0）。
//     按"格子底色"框出清单区再放大 2.5 倍（徽标 → 约 60×40px）才稳定。
//
// 另一个坑：徽标是**斜体加描边的游戏字体**，macOS Vision OCR 在 1x/4x/6x 上都读不稳
//   （实测 x18 → "178"、x6 → "*6"，conf 0.3）。所以这里不用 OCR，用能读图的 VLM。

/** 整屏阅读背包面板的提示词。 */
export const BAG_PANEL_PROMPT =
  "这是游戏《florr.io》的背包面板截图，按稀有度分区（分区上方有「史诗」「稀有」这类标题，标题本身不是格子）。"
  + "每个格子是一堆同名花瓣：格子里是图标、格子下方印花瓣名、格子右上角有白色数量徽标「xN」；"
  + "**没有徽标的格子就是 1 个**。\n"
  + "请逐格读出，只输出 JSON、不要任何解释：\n"
  + '{"items":[{"rarity":"<该格所在分区的标题>","name":"<花瓣名>","count":<整数>}]}\n'
  + "要求：① 分区标题不要当成格子；② 徽标形如 x2 / x32 / x44；"
  + "③ 按从上到下、从左到右列出**全部**格子，一个都别漏；④ 名字看不清就填 null，不要猜。";

/**
 * 在整屏截图里找出**背包清单区**的包围盒（纯像素判据，不依赖任何模型）。
 *
 * 判据：格子底色是**高蓝 / 低绿**的紫或靛（史诗紫 ≈(120,40,216)、稀有蓝 ≈(72,72,216)），
 * 与面板浅蓝底 (96,144,208)、草地绿、页面灰都能分开。
 * 取"最宽的连续列带"当清单区 —— 避免把右侧合成区等其它蓝色 UI 混进来。
 *
 * @returns {{box:[number,number,number,number], tiles:number}|null} box = [x0,y0,x1,y1]
 */
export function detectBagPanelBox(img) {
  const W = img.width, H = img.height;
  const STEP = 2;

  // ---- 只在**画面左侧**找清单区 ----
  // 背包面板永远贴在屏幕左边（真帧实测 x 90~500）。把搜索限在左边 45% 有三个好处：
  //   ① 屏幕底部的**快捷栏**（实测 x 656~1274）永远进不来 —— 它的格子底色与花瓣砖同色，
  //      一旦参与评选，滚到黄/绿分区那一屏就会被它赢走（2026-09-29 23:25 实测就是这么错的：
  //      后两屏读成了快捷栏，把装备着的花瓣当成背包里的卡）；
  //   ② 右侧合成区、以及大片**水面**同样进不来；
  //   ③ 代价为零：面板不可能跑到右边。
  const LEFT = Math.max(160, Math.floor(W * 0.45));
  const colAll = new Array(W).fill(0);
  for (let y = 0; y < H; y += STEP) {
    for (let x = 0; x < LEFT; x += STEP) if (isRarityTile(rgbAt(img, x, y))) colAll[x] += 1;
  }

  /**
   * 从列投影里挑"清单区"那条横带。
   *
   * 判据是**每列平均被遮住多高**（avg），不是"谁宽" —— 屏幕上不止清单有砖色块：
   * 真帧实测右侧合成区也宽 548（清单区只有 339），但它是小格、avg ≈ 39；而清单区是 60px
   * 大方格，avg ≈ 122。差约 3 倍，分得很开。
   *
   * ⚠️ 另一条同样重要：一列要算"属于这条带"，必须有**足够多**的命中像素，不能只看 col[x] > 0。
   *    游戏画面里零星像素也会命中（水面阴影等，实测 ~4 个/列），那点噪声足以把清单列带和
   *    右侧快捷栏**连成一条**（真帧实测 22:50 帧：x460~660 每列只有 ~4 个命中，却把带子
   *    一路接到 x858 的紫色快捷栏上）。阈值取本区 90 分位的 12% —— 清单列实测 100~140，
   *    噪声列 ~4，差一个数量级，取值不敏感。
   */
  const runsOf = (col, xa, xb) => {
    const srt = col.slice(xa, xb + 1).sort((a, b) => a - b);
    const p90 = srt[Math.floor(srt.length * 0.9)] || 0;
    const THR = Math.max(4, Math.round(p90 * 0.12));
    const runs = [];
    let s = -1, hole = 0;
    for (let x = xa; x <= xb; x++) {
      if (col[x] >= THR) { if (s < 0) s = x; hole = 0; continue; }
      if (s < 0) continue;
      hole += 1;
      // 格缝实测约 12px（且砖块边缘的暗色有时不命中）→ 容 20px，超过才算带子真断开。
      if (hole > 20) { runs.push([s, x - hole]); s = -1; hole = 0; }
    }
    if (s >= 0) runs.push([s, xb]);
    return runs;
  };
  /**
   * @param near 只接受与这条"粗带"重叠 ≥50% 的 run。
   *   为什么需要它：屏幕底部的**快捷栏在 y 上与清单区重叠**（实测 y690~818 vs 清单 y366~812），
   *   按"avg 最大"重算列带时会挑到快捷栏（它格子排得更密）。粗带是拿**整幅高度**算出来的、
   *   已稳定落在清单列上，用重叠度把它钉住即可。
   */
  const pickRun = (col, minW, near) => {
    let best = null;
    for (const [a, b] of runsOf(col, 0, LEFT - 1)) {
      if (b - a < minW) continue;                     // 太窄 → 不是清单区，宁可不读
      if (near) {
        const ov = Math.min(b, near.b) - Math.max(a, near.a) + 1;
        if (ov < (b - a + 1) * 0.5) continue;
      }
      let sum = 0;
      for (let x = a; x <= b; x++) sum += col[x];
      const avg = sum / (b - a + 1);
      if (!best || avg > best.avg) best = { a, b, avg };
    }
    return best;
  };
  const rough = pickRun(colAll, 120, null);
  if (!rough) return null;

  // 行带：在粗略列带里找"够密"的 y 段（一段 ≈ 一行格子）
  const need = ((rough.b - rough.a) / STEP) * 0.25;
  const rowHas = (y) => {
    let c = 0;
    for (let x = rough.a; x <= rough.b; x += STEP) if (isRarityTile(rgbAt(img, x, y))) c += 1;
    return c >= need;
  };
  const bands = [];
  let inB = false;
  for (let y = 0; y < H; y += STEP) {
    if (rowHas(y)) {
      if (!inB) { bands.push([y, y]); inB = true; } else bands[bands.length - 1][1] = y;
    } else inB = false;
  }
  if (!bands.length) return null;

  // 把行带按"间距 ≤ 56px"聚簇，取**行数最多**的那簇。
  //
  // 为什么必须聚簇：屏幕上不止清单有这种色块 —— 左上角"已装备花瓣"那一排也是同色小格
  // （真帧实测），它离面板约 300px，聚簇后被分到另一簇，于是不会把上界一路拉到 y=0、
  // 把画面上半部（HUD + 游戏地面）也圈进裁剪图里。
  //
  // 为什么阈值给到 56（而不是行内间距那种 ~10）：清单里**分区标题会撑开一段空隙**
  // —— 真帧实测「史诗」区末行底部到「稀有」区首行顶部约 36px。取 24 会把两个分区
  // 拆成两簇、只统计其中一个（实测就漏掉了整个稀有区，少算 261 张）。
  const CLUSTER_GAP = 56;
  const clusters = [];
  for (const [a, b] of bands) {
    const last = clusters[clusters.length - 1];
    if (last && a - last.b <= CLUSTER_GAP) { last.b = b; last.n += 1; }
    else clusters.push({ a, b, n: 1 });
  }
  let cl = clusters[0];
  for (const c of clusters) {
    if (c.n > cl.n || (c.n === cl.n && c.b - c.a > cl.b - cl.a)) cl = c;
  }

  // 用选中的 y 范围**重算列带**：把装备栏那种横向伸出去的色块排掉，得到清单区真正的左右界
  const colSel = new Array(W).fill(0);
  for (let y = cl.a; y <= cl.b; y += STEP) {
    for (let x = 0; x < LEFT; x += STEP) if (isRarityTile(rgbAt(img, x, y))) colSel[x] += 1;
  }
  const fine = pickRun(colSel, 120, rough) || rough;

  // 上留 70px：容纳首行徽标（格子上方约 30px）与分区标题（约 35px）；
  // 下到该簇底部 +60px（面板底边），不再一路吃到画面底。
  const box = [
    Math.max(0, fine.a - 26), Math.max(0, cl.a - 70),
    Math.min(W, fine.b + 46), Math.min(H, cl.b + 60),
  ];

  // ---- 合理性门：不像"贴在左边的清单区"就**返回 null**，绝不把别的 UI 当清单读 ----
  // 为什么必须挡：一旦检测跑到快捷栏上，读回来的"卡牌"是**装备栏里的花瓣**，
  // 数字看着完全正常、却全是错的 —— 这正是"14 张 vs 真值 292"那类事故的形状。
  // 宁可这一轮不报数（面板上显示"清单区没定位到"），也不能报一个像模像样的错答案。
  const bw = box[2] - box[0], bh = box[3] - box[1];
  if (box[0] > W * 0.15) return null;      // 面板贴左边（实测 x0=90）
  if (box[2] > W * 0.5) return null;       // 清单不越过画面中线（实测 x1=500）
  if (bw < 150 || bw > 800) return null;   // 太窄/太宽都不是清单列带
  if (bh < 120) return null;               // 太薄采不到可用底色
  return { box, tiles: cl.n };
}

/** 单格是"花瓣砖"的判据：高蓝 / 低绿（紫或靛底）。**只是全色板的一个子集**，见 isRarityTile。 */
export function isPetalTile(rgb) {
  return !!rgb && rgb[2] >= 150 && rgb[1] <= 115 && rgb[0] <= 145;
}

/**
 * 稀有度色板。**必须与 loadout.RARITY_COLORS 一致**（test-baginventory.mjs 里有逐色断言钉住）。
 *
 * 为什么在本文件复制一份：loadout.mjs 会反过来引本文件（静态 import 成环），而本文件的判据
 * 都是**同步**函数，用不了动态 import。复制带来的漂移风险由测试消除。
 */
export const RARITY_PALETTE = {
  common: [0x7e, 0xef, 0x6d],     // 绿
  unusual: [0xff, 0xe6, 0x5d],    // 黄
  rare: [0x4d, 0x52, 0xe3],       // 靛蓝
  epic: [0x86, 0x1f, 0xde],       // 紫
  legendary: [0xde, 0x1f, 0x1f],  // 红
  mythic: [0x1f, 0xdb, 0xde],     // 青
  ultra: [0xff, 0x2b, 0x75],      // 粉
  super: [0x2b, 0xff, 0xa3],      // 薄荷
};
/** 面板/背景自身的底色（与 loadout.UI_SURFACE 同表）：采到它们说明这一格不是花瓣砖。 */
const MID_UI_SURFACE = [[0x60, 0x90, 0xd0], [0x40, 0x70, 0xa0], [0x80, 0x80, 0x80]];
const _pd2 = (a, b) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2;

/**
 * 「这一像素是不是某个稀有度的格子底色」——**全色板**判据（紫/靛/黄/绿/红/青/粉/薄荷）。
 *
 * 为什么不能只有 isPetalTile（紫或靛）：清单是**按稀有度分区**的，往下滚就进「罕见（黄）」
 * 「普通（绿）」两区，整屏都是黄/绿砖 —— 紫靛判据在那一屏**一格都认不出**，列带塌掉，
 * 检测只好去认画面里别的蓝色块：真帧实测（2026-09-29 23:25）首屏 box=[90,396,502,842]（对），
 * 往下滚一屏变成 **box=[656,620,1274,842]** —— 那是屏幕底部的**快捷栏**，
 * 于是把快捷栏上装备着的花瓣当成背包里的卡报了出去。
 *
 * 为什么是"紫靛判据 ∪ 色板判据"而不是只用色板：
 *   · 色板补上了黄/绿两区（必须）；
 *   · 但砖块**边缘的暗色**（实测靛蓝砖边 (59,57,169)）离锚点 65.7 > 45，只有紫靛判据认得，
 *     而砖与砖之间 12px 的空档正是靠这些边缘像素撑住列带 —— 只用色板，列带会在每个格缝断开
 *     （实测粗带从 116-454 碎成 116-310，宽度只剩一半）。
 *
 * 容差为什么取 45（rarityFromColor 默认 60）：
 *   · 真砖离各自锚点都 ≤25（史诗紫 (115,34,209)→23、靛蓝 (74,71,215)→17、黄 (248,228,101)→11、
 *     绿 (142,233,112)→17）；
 *   · 但**水面** (78,131,193) 离 rare 锚点只有 59.6 —— 容差给 60 会把水当靛蓝砖。
 *   45 把两者干净分开；草地 (69,154,92) 离最近的 common 锚点也有 103，永久安全。
 *
 * ⚠️ 本判据只允许在**已定位的左侧面板区内**使用：全画面用会把水面/其它 UI 算进来。
 */
export function isRarityTile(rgb) {
  if (!rgb) return false;
  if (isPetalTile(rgb)) return true;
  for (const ui of MID_UI_SURFACE) if (_pd2(rgb, ui) <= 40 * 40) return false;
  for (const col of Object.values(RARITY_PALETTE)) if (_pd2(rgb, col) <= 45 * 45) return true;
  return false;
}

/**
 * 在清单区里逐格找出**每个花瓣砖**的位置。
 *
 * 为什么要逐格找：整屏阅读时模型会把稀有度**按分区标题**填 —— 真帧实测（2026-09-29 22:50）
 * 底部只放两个格子的那一行「玉米/重」被判成了下一区的「罕见」，而这两格的底色
 * 与上面「稀有」行**逐像素相同**（都是 (74,71,215)）。分区标题的归属错一格，整行的稀有度就错。
 * 底色是确定性信号（loadout.rarityFromColor 那套已在生产验证），所以**逐格采底色**、按序覆盖模型答案。
 *
 * @returns {Array<{x0,y0,x1,y1}>} 按"从上到下、从左到右"排列（与提示词要求模型的输出顺序一致）
 */
export function detectBagTiles(img, box) {
  const W = img.width, H = img.height;
  const bx0 = Math.max(0, Math.round(box[0]));
  const by0 = Math.max(0, Math.round(box[1]));
  const bx1 = Math.min(W - 1, Math.round(box[2]));
  const by1 = Math.min(H - 1, Math.round(box[3]));
  const STEP = 2;
  // ⚠️ 只在该找格子的横向窗口里做投影：面板左缘的描边、右缘的**滚动条滑块**都是深蓝，
  //    历史上（紫靛判据）它们都能命中，会把行的左右边界拉到滑块上（实测某行多算出一格、
  //    x 一直伸到 496）。现在换成全色板判据后滑块已不再命中，但这个窗口仍然保留 ——
  //    它同时排掉了面板描边与右侧空白，代价为零。
  const tx0 = Math.min(bx1, bx0 + 10);
  const tx1 = Math.max(tx0 + 40, bx1 - 40);
  const rowCount = (y) => {
    let c = 0;
    for (let x = tx0; x <= tx1; x += STEP) if (isRarityTile(rgbAt(img, x, y))) c += 1;
    return c;
  };
  // 行阈值取"约 1.4 个格子宽"而不是"整行"：底部只放 2 格的行（玉米/重）也要抓得到，
  // 漏掉它就会把 2 堆的稀有度判错（真帧实测）。
  // 再低一档到 24：那一行的列数在 30~60 之间起伏（格名文字压在底色上），阈值给 40 会
  // 把它断成两截（730..740 + 762..786），两截各自薄于 30px 又都被丢掉 → 整行消失。
  const ROW_MIN = 24;
  const rows = [];
  let s = -1, e = -1;
  for (let y = by0; y <= by1; y += STEP) {
    if (rowCount(y) >= ROW_MIN) {
      if (s < 0) s = y;
      e = y;
    } else if (s >= 0 && y - e > 8) {
      rows.push([s, e]); s = -1;
    }
  }
  if (s >= 0) rows.push([s, e]);

  // ⚠️ 列**不能**靠"找空档"切：花瓣图标本身不是砖底色（玻璃是浅蓝水晶、网是白星），
  //    它在整格投影里留下的空档约 10px，而**格与格之间**的空隙也只有 6~12px —— 两者同宽，
  //    任何"空档阈值"都必然二选一地错（阈值大 → 5 格并成 2 格；阈值小 → 一格被图标切成两段后
  //    被宽度下限滤掉、整格消失）。真帧实测两种错法都出现过（30 格只认出 20~21 格）。
  //
  //    所以改成**按排版网格复原**：格子是按固定步距 PITCH 排的，只要知道这一行的**左右边界**
  //    和**步距**，格子数 = round(宽度 / PITCH)，位置由步距推出来 —— 完全不受图标/名字文字影响。
  //    行同理：行高 > 1.5 倍步距就说明这一带里叠了多行（实测 592..718 其实是两行）。
  const PITCH = 70;                    // 真帧实测：格宽 58px、步距 70px
  const colOk = (x, y0, y1) => {
    let c = 0;
    for (let y = y0; y <= y1; y += STEP) if (isRarityTile(rgbAt(img, x, y))) c += 1;
    return c >= Math.max(2, ((y1 - y0) / STEP) * 0.25);
  };
  const cells = [];
  for (const [by0, by1] of rows) {
    const h = by1 - by0 + 1;
    if (h < 30) continue;              // 太薄：被清单区上/下沿裁掉的行，采不到可用底色
    const nrows = Math.max(1, Math.round(h / PITCH));
    const rh = h / nrows;
    for (let r = 0; r < nrows; r++) {
      const y0 = Math.round(by0 + r * rh);
      const y1 = Math.round(by0 + (r + 1) * rh) - 1;
      // 这一行的左右边界：取"该列有砖底色"的**最左/最右**（不看中间的空档）
      let first = -1, last = -1;
      for (let x = tx0; x <= tx1; x += STEP) {
        if (colOk(x, y0, y1)) { if (first < 0) first = x; last = x; }
      }
      if (first < 0 || last - first < 20) continue;
      const ncols = Math.max(1, Math.round((last - first + 1) / PITCH));
      const pitch = (last - first + 1) / ncols;
      const w = Math.max(20, Math.round(pitch * 0.83));
      for (let c = 0; c < ncols; c++) {
        const x0 = Math.round(first + c * pitch);
        const x1 = Math.min(bx1, x0 + w);
        if (x1 - x0 < 20) continue;
        cells.push({ x0, y0: y0 + 4, x1, y1: Math.max(y0 + 6, y1 - 2) });
      }
    }
  }
  return cells;
}

/**
 * 采一格花瓣砖的**底色**（不是图标色）。
 *
 * ⚠️ 绝不能采格子中心 —— 那是花瓣图标（玫瑰永远粉、刺永远黑三角），和稀有度无关。
 * 采**格子底部左侧**的内部（真帧实测该处一定是纯底色），逐通道取中位数抗噪。
 *
 * @returns {[number,number,number]|null}
 */
export function tileColorAt(img, cell) {
  const x0 = Math.max(0, cell.x0 + 4), x1 = cell.x1 - 4;
  const y0 = Math.max(0, cell.y0 + 4), y1 = cell.y1 - 4;
  if (x1 <= x0 || y1 <= y0) return null;
  // 取格内**众数**而不是某个固定小块的均值：格子里除了底色还有图标、格名文字、
  // 甚至一点邻格的边 —— 固定采一处会正好落在名字上（实测「触角」采到 (196,195,215) 的描边白）。
  // 底色是格内**面积最大**的那一种色，所以"出现最多的砖底色"就是答案。
  const hist = new Map();
  for (let y = y0; y <= y1; y += 2) {
    for (let x = x0; x <= x1; x += 2) {
      const c = rgbAt(img, x, y);
      if (!isRarityTile(c)) continue;                // 提前把图标/文字/面板底排除掉
      const k = (c[0] >> 3) + "," + (c[1] >> 3) + "," + (c[2] >> 3);
      const e = hist.get(k) || { n: 0, s: [0, 0, 0] };
      e.n += 1; e.s[0] += c[0]; e.s[1] += c[1]; e.s[2] += c[2];
      hist.set(k, e);
    }
  }
  let best = null;
  for (const e of hist.values()) if (!best || e.n > best.n) best = e;
  if (!best) return null;
  return [0, 1, 2].map((i) => Math.round(best.s[i] / best.n));
}

/**
 * 找背包清单的**滚动条滑块**（纯像素判据）。
 *
 * 为什么要它：清单是**可滚动的**，一屏只看得见一部分 —— 真帧实测（2026-09-29）
 * 三帧的滑块位置分别是 y381 / y366 / y435，格子行的 y 也随之整体位移；22:14 那帧看得见
 * **3 行史诗**，22:50 只剩 **1 行**（另外两行滚到视口上方去了）。
 * 所以"只读当前画面"得到的永远是**切片**，必须如实报出覆盖范围，不能当全量报。
 *
 * 判据：滑块是比面板底色 (0x6090d0) 明显更深的蓝，且长度远短于面板边框（边框是本帧全高，约 540px）。
 *
 * @returns {{y0:number,y1:number,x:number}|null}
 */
export function measureBagScroll(img, box = null) {
  const W = img.width, H = img.height;
  const SURF = [0x60, 0x90, 0xd0];
  let best = null;
  // 搜索范围要**贴着面板右缘**（清单区的右边界往里 40px ~ 往外 10px）。
  // 不能盲扫画面 21%~29% 宽：真帧实测那段里还有别的深蓝 UI，扫出来一个 y0=0、长 229 的
  // 假滑块，比真滑块（y366..544）还长，于是"最长者胜"的判据把假货选走了。
  let xa, xb;
  if (box) {
    xb = Math.min(W - 1, Math.round(box[2]) + 10);
    xa = Math.max(0, Math.round(box[2]) - 40);
  } else {
    xa = Math.floor(W * 0.21); xb = Math.floor(W * 0.29);
  }
  const ya = box ? Math.max(0, Math.round(box[1]) - 20) : 0;
  for (let x = xb; x >= xa; x--) {
    let y0 = -1, y1 = -1;
    for (let y = ya; y < H; y++) {
      const c = rgbAt(img, x, y);
      if (!c) continue;
      const d = Math.abs(c[0] - SURF[0]) + Math.abs(c[1] - SURF[1]) + Math.abs(c[2] - SURF[2]);
      if (d > 60) {
        if (y0 < 0) y0 = y;
        y1 = y;
      } else if (y0 >= 0 && y - y1 > 4) {
        if (y1 - y0 >= 80 && y1 - y0 <= 300 && (!best || y1 - y0 > best.y1 - best.y0)) {
          best = { x, y0, y1 };
        }
        y0 = -1; y1 = -1;
      }
    }
    if (y0 >= 0 && y1 - y0 >= 80 && y1 - y0 <= 300 && (!best || y1 - y0 > best.y1 - best.y0)) {
      best = { x, y0, y1 };
    }
  }
  return best;
}

/** 抠出模型回答里的第一个 JSON 值（容忍 ```json 围栏、裸数组、前后废话）。 */
export function firstJsonValue(text) {
  const s = String(text ?? "").replace(/```[a-zA-Z]*/g, "");
  const i = s.search(/[[{]/);
  if (i < 0) return null;
  const open = s[i], close = open === "{" ? "}" : "]";
  let depth = 0, inStr = false, esc = false;
  for (let j = i; j < s.length; j++) {
    const ch = s[j];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) { try { return JSON.parse(s.slice(i, j + 1)); } catch { return null; } }
    }
  }
  return null;
}

/**
 * 数量归一：`x32` / `x 32` / `32` / 32 → 32。
 *
 * ⚠️ 读不出数字一律回 **null**（不是 1）：1 是"没有徽标"的合法值，两者必须分得开 ——
 * 把"读不出"当成 1 会把 32 张悄悄记成 1 张，且不报错（正是这次要修的错法）。
 * 拿不到徽标时的兜底（按 1 记）由调用方决定，并在 reason 里如实报条数。
 */
export function normalizeCount(v) {
  if (typeof v === "number" && Number.isFinite(v)) {
    const n = Math.round(v);
    return n > 0 && n <= 9999 ? n : null;
  }
  const m = String(v ?? "").match(/\d+/);
  if (!m) return null;
  const n = parseInt(m[0], 10);
  return n > 0 && n <= 9999 ? n : null;
}

/**
 * 裁背包清单区 → 放大 → 交给**强模型**整屏读 → 解析成 items。
 *
 * @param img  pixels.decodePng 的解码结果
 * @returns {{ok:boolean, items:Array, box?:number[], scale?:number, bytes?:number, tiles?:number, reason?:string}}
 */
export async function readBagPanel(vlm, provider, img, opts = {}) {
  // 给了 box 就直接用，**不再重新检测**（逐屏翻页时必须复用首屏那次检测：面板不会动，
  // 但每屏可见的分区颜色不同 —— 重检测会因"这一屏全是黄/绿叶"而漂到别的 UI 上，
  // 真帧实测就是这样把后两屏读成屏幕底部快捷栏的）。
  const det = opts.box ? { box: opts.box } : (opts.detector || detectBagPanelBox)(img);
  if (!det) return { ok: false, items: [], reason: "在画面上没找到背包清单区（格子底色判据没命中）" };
  const box = opts.box || det.box;
  const cropFn = opts.cropToBase64 || cropToBase64;
  const maxBytes = opts.maxBytes ?? 900000;
  let scale = opts.scale ?? 2.5;
  let b64 = cropFn(img, box, scale);
  let bytes = Math.floor((b64.length * 3) / 4);
  // 网关对超大图会长时间不回（实测 1.4MB 直接挂住、0.4MB 稳定 78s）；超了就退一档重裁。
  while (bytes > maxBytes && scale > 1.25) {
    scale = Math.max(1.25, scale - 0.5);
    b64 = cropFn(img, box, scale);
    bytes = Math.floor((b64.length * 3) / 4);
  }
  // ⚠️ maxTokens：providers.json 里 local-region 只有 512，而 30 格的 JSON 远超 → 会被截成坏 JSON。
  //    这里只**克隆**一份放大，绝不改共享的 provider 对象（它还要服务区域分类/规划）。
  const p = { ...provider, maxTokens: Math.max(provider?.maxTokens || 0, opts.maxTokens ?? 4000) };
  const text = await vlm.call(p, b64, BAG_PANEL_PROMPT, {
    ...(opts.callOpts || {}),
    // 显式指定了 provider 就不走路由（与区域分类同一约定），超时放到 150s（122B 实测约 79s）
    router: opts.router ?? false,
    timeoutMs: opts.timeoutMs ?? 150000,
  });
  const j = firstJsonValue(text);
  const arr = Array.isArray(j) ? j : (j && Array.isArray(j.items) ? j.items : null);
  if (!arr) return { ok: false, items: [], box, scale, bytes, reason: "模型没返回可解析的 JSON" };
  const LO = await import("./loadout.mjs");      // 动态 import：loadout 会反过来引本文件，静态引会成环
  const items = [];
  let noName = 0;
  for (const it of arr) {
    if (!it || typeof it !== "object") continue;
    const name = tidyName(it.name);
    if (!name) { noName += 1; continue; }        // 名字认不出 → 不计入（宁缺毋滥，绝不猜名字）
    const rk = LO.rarityRank(String(it.rarity ?? "").trim());
    const count = normalizeCount(it.count);
    items.push({ name, rarity: rk >= 0 ? LO.RARITIES[rk] : null, count: count ?? 1, countGuessed: count == null });
  }

  // ⭐ 稀有度**不采信模型的分区推断**，改用每格自己的底色（确定性信号；与 loadout 同一套判据）。
  //    模型按"分区标题"填稀有度会在分区边界错一格 —— 真帧实测把底部「稀有」行的玉米/重
  //    判成了下一区的「罕见」。只在"模型给的堆数 == 逐格找到的格子数"时按序覆盖：
  //    数目对不上说明模型可能漏读/合并了格子，此时按序对齐会把整列稀有度错位，宁可退回模型答案。
  const tileCells = (opts.tileDetector || detectBagTiles)(img, box);
  let rarityFromTile = 0;
  if (tileCells.length && tileCells.length === items.length) {
    for (let i = 0; i < items.length; i++) {
      const r = LO.rarityFromColor(tileColorAt(img, tileCells[i]));
      if (r) { items[i].rarity = r; items[i].raritySrc = "tile"; rarityFromTile += 1; }
      else items[i].raritySrc = "model";
    }
  } else {
    for (const it of items) it.raritySrc = "model";
  }
  return {
    ok: true, items, box, scale, bytes, tiles: det.tiles,
    cells: tileCells.length, rarityFromTile,
    alignment: tileCells.length === items.length ? "exact" : "mismatch",
    reason: noName ? `${noName} 格没认出名字（未计入）` : undefined,
  };
}

/**
 * 背包统计的**时机判定**（纯函数，离线可测，不碰浏览器/模型）。
 *
 * ⚠️ 纪律（2026-10-01 改，用户定）：**不追"刚复活"窗口，只保两道闸。**
 *   旧纪律要求"复活后 90 秒内才开背包"，再配 10 分钟一次的重扫节奏 —— 两个窗口撞不上，
 *   真机一轮里 bag_inventory 只 fired 1 次、deferred 41 次，统计等于没跑。
 *   根因是纪律想错了：**florr.io 没有死亡惩罚**（死了不掉卡、不回退进度，原地重开一条命），
 *   所以"死亡后重新统计一次"本身是无效动作 —— 背包内容不会因为死亡而变化，
 *   真正需要的只是**不断刷新**到最新一帧。
 *   于是只剩两道真闸：① 模型说当前安全（开背包要站着不动）；
 *   ② 死亡后宽限 graceMs（死亡页/复活过渡页上根本开不了背包面板，
 *   见 petal-census SKILL.md「点了没开，但那不是点击失效，是不在能开背包的画面上」）。
 *
 * @param {object} o
 * @param {number} o.now             当前毫秒
 * @param {number} o.lastAt          上一次尝试的时刻（0 = 从没试过）
 * @param {number} [o.everyMs=600000] 重扫节奏
 * @param {boolean} [o.panelSafe=true] 模型说当前安全
 * @param {number} [o.deathAt=0]     最近一次死亡的毫秒（0 = 从没死过）
 * @param {number} [o.graceMs=8000]  死亡后宽限
 * @param {boolean|null} [o.bagWant=null] 决策模型对"看不看背包"的表态（false = 本阶段不看）
 * @param {string} [o.bagWhy=""]     决策模型的理由（拼进 planner 那条 reason）
 * @param {number} [o.retryMs=60000] 推迟后的重试间隔
 * @returns {{scan:boolean, kind:string, reason:string, nextAt:number}}
 *   kind ∈ "due" | "not_yet" | "planner" | "danger" | "death_page"
 *   nextAt = 调用方该写回 lastBagInventoryAt 的值（推迟时用短重试档，扫描时用 now）
 */
export function bagInventoryDue(o = {}) {
  const now = o.now ?? 0;
  const everyMs = o.everyMs ?? 600000;
  const retryMs = o.retryMs ?? 60000;
  const graceMs = o.graceMs ?? 8000;
  const retryAt = now - everyMs + retryMs;   // 短重试档：推迟后一小会儿再问一次
  const sinceDeath = o.deathAt ? now - o.deathAt : Infinity;

  // ⚠️ 返回值有两个时间字段，别混：
  //     nextAt = 「下次该问一次」的时刻（推迟/重试用它做退避）；
  //     anchor = 「上次**真的**读到背包」的时刻 —— **调用方写进 lastBagInventoryAt 的是这个**。
  //     只有 scan: true 那条（确实去扫了）的 anchor 才是 now；所有推迟/失败分支的
  //     anchor 都等于入参 lastAt，一个字节都不动。
  //     （2026-10-04 三次改这个函数的教训：把「下次问的时刻」当成「上次扫的时刻」写回，
  //       每次都换一种方式把背包统计锁死 —— 要么锚点每 tick 前跳 10 分钟，要么被
  //       一次失败/一次危险/一次死亡把 10 分钟节奏整体重置掉。）
  // ① 节奏还没到 —— 这条不是"推迟"，是"没到点"，别混成故障
  //
  // 🔴🔴 2026-10-04 修（这个返回值曾经把背包统计**永久锁死**，一轮只可能扫 1 次）：
  //   nextAt 的契约是"调用方该写回 lastBagInventoryAt 的值"，而 lastAt 的语义是
  //   "上次**真的**扫过背包的时刻"。这里返回 `lastAt + everyMs`（一个**未来**时刻），
  //   调用方照契约写回 ⇒ 等于把"上次扫背包"记成了 10 分钟后。于是下一帧：
  //     now - lastAt 是**负的** → 仍然 not_yet → 而这一帧又把锚点往前推 10 分钟 ...
  //   每 tick 推 10 分钟，而 now 每秒只走 1 秒 ⇒ **锚点永远追不上，due 永远不会成立**。
  //   现场症状（2026-10-04，RSI 路）：一整轮只有起轮那 1 次 bag_inventory，剩下几十条
  //   全是 not_yet「还没到重扫节奏（每 10 分钟一次）」，面板 agoSec 上千秒一动不动。
  //   ⇒ 正确做法：not_yet 分支**什么都不改**，返回原锚点，到点自然落进 due。
  //   （修订了 test-petalstats 里那条钉死旧行为的断言，并补了"锚点漂移"回归测试。）
  if (now - (o.lastAt ?? 0) < everyMs) {
    return { scan: false, kind: "not_yet", nextAt: o.lastAt ?? 0, anchor: o.lastAt ?? 0,
      reason: `还没到重扫节奏（每 ${Math.round(everyMs / 60000)} 分钟一次）` };
  }
  // 🔴🔴 ⑤ 上一次**扫了但没读到**（背包没开 / VLM 读不出格子）→ 按 retryMs 退避重扫。
  //    不这么干的话，10 分钟档会留下一个**无声的黑窗**：实测（2026-10-04 RSI 路）
  //    起轮那次扫描 r.attempted=false（背包没开），而 daemon 在 due 分支里无条件把
  //    锚点写成了「刚扫过」⇒ 接下来整整 10 分钟一条 bag 事件都没有，面板上看着
  //    就是「背包统计停了」，而日志一行错误都没有（因为失败路径根本不 emit）。
  //    契约（anchor）：**只有真的读到了才推进锚点**，推迟 / 失败都不动它。
  const lastAt = o.lastAt ?? 0;
  if (o.lastFailAt) {
    if (now - o.lastFailAt < retryMs) {
      return { scan: false, kind: "retry_wait", nextAt: o.lastFailAt + retryMs, anchor: lastAt,
        reason: `上次没读到背包，${Math.max(0, Math.round((o.lastFailAt + retryMs - now) / 1000))}s 后再试` };
    }
  }
  // 🔴🔴 ② 的**升级闸**：规划层可以推迟一次，但不能把它饿死。
  //    （下面 ② 里连续拒绝到上限时只是**不再被这一道闸拦住**，不是直接放行 ——
  //      危险 / 死亡页那两道物理闸照旧先过，见下面的实现。）
  //    现场（2026-10-04 RSI 路）：planner 每 60~70s 回一句「本阶段不查看背包」（同一份 plan
  //    在 3 分钟刷新周期里被反复读到），而推迟档的到点 = 拒绝时刻 + 60s ⇒ 到点一路后移，
  //    50 分钟里一次都没扫成。背包统计是**评测 / 读数体系**（用户定调：跟经验等级一类、
  //    独立于 RSI ⇒ 默认常开），于是：连续拒绝超过 BAG_REFUSAL_CAP 次后不再等，
  //    直接进 ③/④ 那两道真物理闸（危险 / 死亡页）。调用方传 refusals（连续拒绝计数）。
  //    注意：这只抬规划层这一道闸，安全 / 死亡页那两道照旧拦得住。
  // 🔴 推迟档（②/③）共用的"到点时刻"：**只能往前挪，不能无限往后推。**
  //    retryAt 是 now - everyMs + retryMs，本身在锚点之后 ~60s；调用方把它写回锚点，
  //    ⇒ 到点时刻 = 这一次的 retryAt + everyMs ≈ now + 60s。于是**规划层每 60s 拒绝一次，
  //    到点就跟着往后挪 60s** —— 实测（2026-10-04 RSI 路）planner 每 60~70s 说一次
  //    「本阶段不查看背包」，10 分钟档**一次都没扫成**（把上面 not_yet 那个死循环换成了
  //    一个"每 60 秒被推后一点"的饥饿版）。背包统计是**评测 / 读数体系**（用户定调：跟
  //    经验等级一类、独立于 RSI），规划层可以**推迟一次**，但不能把它饿死。
  //    夹到节奏点上：最多推迟一个节奏周期（20 分钟扫一次的下限），再拒绝也不往后推了。
  const capAt = (o.lastAt ?? 0) + everyMs;
  const nextAfter = Math.max(0, Math.min(retryAt, capAt));
  // ② 是否看背包由决策模型表态（读背包要开面板，同 loadout 那套语义）
  let pushedByPlanner = false;
  if (o.bagWant === false) {
    if ((o.refusals ?? 0) >= BAG_REFUSAL_CAP) {
      // 连着拒绝到上限 ⇒ 抬掉规划层这一道，但**不在这儿放行**，继续走 ③/④ 的物理闸。
      pushedByPlanner = true;
    } else {
      return { scan: false, kind: "planner", nextAt: nextAfter, anchor: lastAt,
        reason: "决策模型本阶段不查看背包" + (o.bagWhy ? `：${o.bagWhy}` : "")
          + (nextAfter === capAt ? "（已推迟满一个节奏，再推也不等了）" : "") };
    }
  }
  // ③ 开背包要站着不动 → 模型说危险就别开（缺省按"安全"：不传就别把扫描挡掉）
  if (o.panelSafe === false) {
    return { scan: false, kind: "danger", nextAt: nextAfter, anchor: lastAt,
      reason: "当前不安全，推迟 60 秒（统计要站着不动开背包）" };
  }
  // ④ 死亡页/复活过渡页上开不了背包 → 过了宽限再说
  if (sinceDeath < graceMs) {
    return { scan: false, kind: "death_page", nextAt: (o.deathAt || 0) + graceMs, anchor: lastAt,
      reason: `刚死 ${Math.round(sinceDeath / 1000)}s，等死亡页过去再统计（死亡页上开不了背包）` };
  }
  return { scan: true, kind: "due", nextAt: now, anchor: now,
    forced: pushedByPlanner,
    reason: pushedByPlanner ? "到点了，且决策层已连续拒绝 —— 评测读数不再等（危险/死亡页之外）"
      : "到点了，扫" };
}

/**
 * 统计背包里**所有**花瓣的数量与稀有度（只读、不动卡组）。
 *
 * 与 scanPetalStats 的区别：scanPetalStats 逐张点开详情面板读"战斗数值"；
 * 本函数只认"每格叫什么 + 什么稀有度"（readBackpack 找格子 + identifyPetals 认名字/稀有度），
 * **不点开详情**，所以更轻、更稳，且能数到**重复**的卡（背包里可以有 5 张普通玫瑰）。
 *
 * 用途：面板「背包卡牌统计」卡片 + 决策模型按需参考"我手里攒了哪些料"。
 *
 * 容错：单格认不出名字/稀有度就跳过（不计入总数），不影响别的格；背包打不开就如实报。
 *   空位（identifyPetals 判 empty、name 为空）不计。
 *
 * 两条路径：
 *   ① **整屏阅读**（主路径，via="panel-read"）—— 按格子底色框出清单区、放大 2.5 倍、
 *      交给强模型一次读完"每格名字 + 右上角数量徽标 + 分区稀有度"。**数量是真的数量**（同卡累加）。
 *   ② 逐格识别（兜底，via="identify"）—— 主路径失败时退回，只有名字/稀有度、**没有数量**（每格按 1 计），
 *      并在 reason 里明说不带数量，绝不冒充准确值。
 *
 * @returns {{attempted, opened, slots, stacks, total, byRarity, byPetal, via, reason}}
 */
export async function scanBagInventory(page, def, core, vlm, provider, opts = {}) {
  const out = {
    attempted: false, opened: false, slots: 0, stacks: 0, countGuessed: 0, total: 0,
    byRarity: {}, byPetal: {}, via: null, panel: null,
    views: 0, swept: 0, scrollable: false, complete: false,
    // ⚠️ 初值必须是**空串**不是 "skipped"：下文会拿它拼 reason 前缀，
    //    "skipped" 会让每次成功的统计都带上「skipped；…」这种自相矛盾的抬头（已修）。
    reason: "", game: opts.key || def?.game || null,
  };
  if (!vlm?.call || !(opts.bagProvider || provider)) {
    out.reason = "没有可用的 VLM，读不了清单"; return out;
  }
  const key = opts.key || def?.game;
  if (!key) { out.reason = "没有 game key，不知道落盘到哪"; return out; }

  // 依赖可注入：默认用真实现，单测用假的（不必开浏览器/不调模型）。
  const D = opts.deps || {};
  const readBackpack = D.readBackpack || (await import("./talents.mjs")).readBackpack;
  const closeBackpack = D.closeBackpack || (await import("./talents.mjs")).closeBackpack;
  const decodePngFn = D.decodePng || decodePng;
  const ctx = opts.ctx || makeContext({ def, key, vlm, provider, cachePath: opts.cachePath });

  out.attempted = true;
  let bp = null;
  try {
    // ① 打开背包 + 找格子。⚠️ 背包最多 50 格，readBackpack 默认 maxScan=12 会漏数，
    //    这里把上限拉到 80 把全部格子都认一遍（只读，多认几格没风险）。
    bp = await readBackpack(page, def, core, { ...opts, ctx, maxScan: Math.max(opts.maxScan ?? 80, 80) });
    if (!bp.opened || !bp.slots.length) {
      out.reason = bp?.reason || "背包没打开或没识别出花瓣格子";
      return out;
    }
    out.opened = true;
    out.slots = bp.slots.length;
    const bimg = bp.img || decodePngFn(await fsp.readFile(bp.shot));

    // ② **主路径：整屏阅读清单区**（名字 + 数量徽标 + 稀有度）。
    //    逐格裁会把邻格的徽标算进来（徽标向右上溢出），所以这里一次读整块清单区。
    const reader = D.readBagPanel || readBagPanel;
    const bagProvider = opts.bagProvider || provider;   // 读数要强模型（3B 读不出徽标）
    const measureRaw = D.measureScroll || measureBagScroll;
    // 滑块搜索必须贴着面板右缘（否则会扫到画面里别的深蓝 UI）。面板框用**本轮定位到的那一个**
    // （见 ②a 前的一次性定位），保证整轮翻屏里滑块搜索的基准不变。
    const measure = (im) => measureRaw(im, panelBox || ((opts.detector || detectBagPanelBox)(im) || {}).box || null);
    const shotFn = D.shot || ((tag) => core.shot(page, key, tag));
    const wheelFn = D.wheel || (async (fx, fy, dy) => {
      const [ax, ay] = await core.at(page, fx, fy);
      await page.mouse.move(ax, ay);
      await page.mouse.wheel(0, dy);
    });
    const readOpts = {
      box: opts.box, scale: opts.scale, maxBytes: opts.maxBytes,
      maxTokens: opts.maxTokens, timeoutMs: opts.timeoutMs,
      callOpts: opts.callOpts, detector: D.detector, cropToBase64: D.cropToBase64,
      tileDetector: D.tileDetector,
    };
    const readOnce = async (im) => {
      try { return await reader(vlm, bagProvider, im, readOpts); } catch (err) {
        return { ok: false, items: [], reason: `整屏阅读抛错：${String(err.message || err)}` };
      }
    };
    const grab = async (tag) => {
      const s = await shotFn(tag);
      return s?.img || decodePngFn(await fsp.readFile(s.screenshot));
    };
    const waitMs = opts.scrollWaitMs ?? 400;
    const sweepDy = opts.wheelDy ?? 600;
    const scrollOn = opts.scroll !== false;

    // ②a-0 **清单区定位：整轮只做一次**，翻屏全程复用同一个框。
    //      为什么不能每屏重检测：面板本身不动（动的只有内容），而每屏可见的**分区颜色不同** ——
    //      滚到「罕见（黄）/普通（绿）」那两屏整屏都是黄/绿砖，重检测容易漂到别的同色 UI 上。
    //      真帧实测（2026-09-29 23:25）：首屏 box=[90,396,502,842] 正确，往下滚一屏就变成
    //      **box=[656,620,1274,842]** —— 屏幕底部的快捷栏，于是把装备着的花瓣读成了背包里的卡。
    //      定位一次就没有这个漂移面。定位不到也不硬报（理由写进 reason，并走下文 ③ 兜底）。
    let panelBox = opts.box || null;
    if (!panelBox) {
      try { panelBox = ((opts.detector || detectBagPanelBox)(bimg) || {}).box || null; } catch { panelBox = null; }
    }
    if (panelBox) readOpts.box = panelBox;      // 让每一屏都用同一个框去裁
    else out.reason = "清单区没定位到（左侧没找到花瓣砖列带），本轮只能给近似结果";

    // 翻屏后指针停在格子上会弹出**悬停详情卡**（真帧实测：回顶后弹了一张
    // 「玫瑰 x5 / 史诗 / 2.6秒 + 1.5秒 / 治疗属性非常惊人…」的卡片，正好盖住清单顶部两行 ——
    // 那一刻读到的就是卡片上的数字）。截图前把指针**移开格子**即可收掉：
    // 停到面板顶部那条"标题/开关"区（panelBox[1] 上方），那里没有花瓣砖。
    const parkCursor = async () => {
      if (!panelBox || !core?.at || !page?.mouse?.move) return;
      try {
        const [ax, ay] = await core.at(page,
          (panelBox[0] + panelBox[2]) / 2 / img.width,
          Math.max(2, panelBox[1] + 24) / img.height);
        await page.mouse.move(ax, ay);
      } catch { /* 移指针失败不该影响读数 */ }
    };

    // ②a **先把清单滚到顶**再读。
    //     背包打开时**未必在顶部** —— 真帧实测两次开包：22:14 那帧「史诗」分区标题在、
    //     22:50 那帧标题已被滚出视口（首行格子顶部也被裁掉），滑块从 y366 挪到 y435。
    //     一半原因可能是 readBackpack 自己找格子时滚过清单。总之：不回到顶就读，上方的行必漏。
    //     判据：滚不动了 = 已经在顶。**回不到顶就不敢说读全**（下文 complete 会报 false）。
    let img = bimg;
    let thumb = measure(img);
    out.scrollable = !!thumb;
    let atTop = !thumb;                 // 没有滑块 = 一屏装得下 → 既在顶也在底
    let reachedBottom = !thumb;
    const views = [];
    const viewStats = [];               // 每屏的"逐格对齐"情况，用来如实报覆盖面
    let swept = 0;
    const near = (a, b) => a == null || b == null || Math.abs(a - b) <= 6;
    const panelFx = () => panelBox ? (panelBox[0] + panelBox[2]) / 2 / img.width : 0.16;
    const panelFy = () => panelBox ? (panelBox[1] + panelBox[3]) / 2 / img.height : 0.6;
    if (scrollOn && thumb) {
      const maxUp = Math.max(0, opts.maxScrollUp ?? 3);
      for (let i = 0; i < maxUp; i++) {
        try {
          await wheelFn(panelFx(), panelFy(), -sweepDy);
          await page.waitForTimeout(waitMs);
          await parkCursor();
          const im2 = await grab("bag-scroll-up");
          const t2 = measure(im2);
          if (!t2 || near(t2.y0, thumb.y0)) { atTop = true; break; }   // 滚不动 → 到顶了
          thumb = t2; img = im2;
        } catch { break; }
      }
    }

    const pan = await readOnce(img);
    out.via = pan.ok ? "panel-read" : "identify";
    out.model = bagProvider?.model || null;   // 面板要显示"这批数字是哪个模型读的"
    if (pan.ok) {
      views.push(pan.items || []);
      viewStats.push({ cells: pan.cells ?? 0, rarityFromTile: pan.rarityFromTile ?? 0, aligned: pan.alignment === "exact" });
    }

    // ②b **再向下逐屏补读**，直到滑块到底（或到屏数上限）。
    //     · 用**滚轮**而不是拖滑块：滚轮不按键，最坏情况是"没反应"，不会误拖到花瓣而改坏卡组。
    //     · 每翻一屏都**验证滑块真的动了**才算数：没动 = 滚轮对这个 canvas 无效 → 立刻停手，不空转。
    //     · 屏数上限（默认 3）：翻屏期间 bot 是停着的，不能无限翻。
    const maxViews = Math.max(1, opts.maxViews ?? 3);
    if (scrollOn && pan.ok && thumb) {
      for (let v = 1; v < maxViews; v++) {
        try {
          await wheelFn(panelFx(), panelFy(), sweepDy);
          await page.waitForTimeout(waitMs);
          await parkCursor();                          // 收掉悬停详情卡再截图（见 ②a-0）
          const im2 = await grab("bag-scroll");
          const t2 = measure(im2);
          if (!t2 || near(t2.y0, thumb.y0)) break;      // 滚不动 → 到底了（或滚轮无效）
          thumb = t2; img = im2;
          const p2 = await readOnce(im2);               // readOpts.box = 首屏那个框（②a-0）
          if (!p2.ok) break;
          views.push(p2.items || []);
          viewStats.push({ cells: p2.cells ?? 0, rarityFromTile: p2.rarityFromTile ?? 0, aligned: p2.alignment === "exact" });
          swept += 1;
          if (thumb.y1 >= img.height - 40) break;       // 滑块贴底 → 后面没有了
        } catch { break; }
      }
      if (thumb && thumb.y1 >= img.height - 40) reachedBottom = true;
    }

    // ②c 多屏合并：堆叠开关打开时每张卡只有一堆，同一堆在每屏里的数量**相同** ——
    //     所以按 key 取**最大值**，绝不求和（求和会把跨屏重叠的部分重复计一遍）。
    const merged = new Map();
    for (const its of views) {
      for (const it of its) {
        const k = petalKey(it.name, it.rarity);
        const prev = merged.get(k);
        if (!prev || (it.count || 0) > (prev.count || 0)) merged.set(k, it);
      }
    }
    let items = [...merged.values()];
    out.views = views.length;
    out.swept = swept;

    // ②c-1 **跨屏重复行**去重：同名 + 数量完全相同、只有稀有度不同的，只留一条。
    //
    //   为什么必然重复：`同种花瓣堆叠` 打开时**一个 (名字, 稀有度) 在包里只有一堆**，
    //   堆数就是这堆卡的指纹。于是"同名 + 同数量"的两条必然是同一行被读了两次，来源有两个：
    //     · 滚屏时相邻两屏**会重叠**（真帧实测 2026-09-29 23:40：第 2/3 屏重叠 3 行）；
    //     · 模型对**分区边界那一行**标得还不稳定 —— 同一行这一屏说「稀有」、那一屏说「罕见」。
    //   真帧实测（同一次线上读数）：14 个名字成对出现、逐对数量完全相同（轻 1097、叶子 1006、
    //   玫瑰 737、幸运草 694…），总数因此从真值 ~20086 虚高到 **25817**。
    //
    //   取哪一条：优先**逐格底色校准过**的那条（确定性信号，见 readBagPanel 里的覆盖）。
    //   ⚠️ 只有"一条校准过、另一条没有"时才敢判为重复 —— 两条都只是模型说的，就可能是
    //     **真实的两堆**（真帧实测里确实有：铲子|epic x1 与 铲子|rare x1 是两堆不同的卡，
    //     数量恰好都是 1）。宁可多留一条，也不要把真卡丢掉。
    //   ⚠️ 只在整屏阅读路径上做（兜底路径每格 count=1，按这个键去重会把同名不同稀有度的
    //     真实多堆误并成一条）。
    let deduped = 0;
    if (pan.ok) {
      const uniq = new Map();            // `名字|数量` → 唯一保留的那条
      const keepBoth = [];               // 同键但判不了（两条都不可信校准）→ 都留着
      for (const it of items) {
        if (!it.name || it.countGuessed) { keepBoth.push(it); continue; }
        const k = `${it.name}|${it.count}`;
        const prev = uniq.get(k);
        if (!prev) { uniq.set(k, it); continue; }
        const pT = prev.raritySrc === "tile", cT = it.raritySrc === "tile";
        if (cT && !pT) { uniq.set(k, it); deduped += 1; }      // 新的这条是像素校准过的 → 换掉
        else if (pT && !cT) { deduped += 1; }                  // 旧的那条更可信 → 丢掉新的
        else keepBoth.push(it);                                // 判不了 → 都留（宁多勿丢）
      }
      items = [...uniq.values(), ...keepBoth];
    }
    out.deduped = deduped;

    // 逐格对齐的诊断要**跨屏汇总**：以前这里只留最后一屏的 cells，面板上看到的
    // "cells=25 / rarityFromTile=0" 其实是**末尾那一屏**的数，会让人误判整轮对齐情况。
    if (pan.ok) {
      out.panel = {
        box: pan.box, scale: pan.scale, bytes: pan.bytes, tiles: pan.tiles,
        cells: viewStats.reduce((s, v) => s + v.cells, 0),
        rarityFromTile: viewStats.reduce((s, v) => s + v.rarityFromTile, 0),
        alignedViews: viewStats.filter((v) => v.aligned).length,
        readViews: viewStats.length,
        deduped,
      };
    }
    // 只有"确实在顶 + 确实到底 + 清单区定位成功"才能宣称读全了；否则如实标 false。
    out.complete = !!panelBox && (!thumb || (atTop && reachedBottom));

    // ③ 兜底：整屏阅读没成 → 退回老的"逐格识别"。
    //    ⚠️ 这条路**只有名字/稀有度、没有数量**（每格按 1 计），所以一定要在 reason 里说清楚 ——
    //    否则又变成"14 张"那种看起来没问题、其实差两个数量级的错答案。
    if (!pan.ok) {
      if (opts.fallbackIdentify === false) {
        out.reason = `整屏阅读没成：${pan.reason || "未知原因"}`;
        return out;
      }
      const half = Math.round((def?.loadout?.boxSize ?? 64) / 2);
      const boxes = bp.slots.map((s) => [
        Math.max(0, Math.round(s.cx - half)), Math.max(0, Math.round(s.cy - half)),
        Math.round(s.cx + half), Math.round(s.cy + half),
      ]);
      let idd = [];
      try {
        if (D.identifyPetals) {
          idd = (await D.identifyPetals(boxes)) || [];
        } else {
          const LO = await import("./loadout.mjs");
          const rules = LO.loadoutRules({}, def);
          idd = (await LO.identifyPetals(vlm, provider, bimg, boxes, { rules, key })) || [];
        }
      } catch { idd = []; }
      items = idd
        .map((x, n) => ({
          name: tidyName(x?.name), rarity: x?.rarity || null,
          count: 1, countGuessed: true, slot: n,
        }))
        .filter((x) => x.name);
      out.reason = `整屏阅读没成（${pan.reason || "未知原因"}）→ 退回逐格识别：`
        + `只有名字/稀有度、**没有数量**（每格按 1 计）`;
    }

    // ④ 数数：按 name|rarity 聚合，**按徽标数量累加**（同卡多张算多张）。
    const byRarity = {}, byPetal = {};
    let total = 0, guessed = 0;
    for (const it of items) {
      const name = it.name || null;
      if (!name) continue;                       // 认不出名字 → 不计入（绝不猜名字）
      const rarity = it.rarity || null;
      const n = it.count > 0 ? it.count : 1;
      if (it.countGuessed) guessed += 1;
      total += n;
      const k = petalKey(name, rarity);
      byPetal[k] = (byPetal[k] || 0) + n;
      const rk = rarity || "unknown";
      byRarity[rk] = (byRarity[rk] || 0) + n;
    }
    out.stacks = items.length;
    out.countGuessed = guessed;
    out.total = total;
    out.byRarity = byRarity;
    out.byPetal = byPetal;
    // 卡牌收集效率（数量 × 2^稀有度rank 的几何加权）—— 供强化学习层当奖励信号。
    // 单一真源在 rl.mjs::efficiencyOf（dashboard.py / gen_bag_table.py 同源口径）。
    out.efficiency = efficiencyOf(byRarity);

    // 🔴 落盘（跨轮累积的"最近一次背包快照"，面板重启用）—— **失败绝不能覆盖成功**。
    //    真机事故（2026-10-04 RSI 路）：读到 5 张之后，几次「背包没开 / 一张没认出来」
    //    照样走这条 save 把 total 写成 0 ⇒ 面板从那一刻起永远显示 0（下面 dashboard.py
    //    那条"取最近一条"的口径把 0 当成了最新真值）。
    //    于是：只有**真的读到了**才覆盖数字；失败只往快照上叠失败元信息
    //    （stale / failStreak / lastFailReason），上次成功的数字原样留着。
    const good = !!out.opened && Number(total) > 0;
    try {
      if (good) {
        await saveBagInventory(key, {
          total, stacks: out.stacks, byRarity, byPetal, efficiency: out.efficiency,
          via: out.via, model: bagProvider?.model || null,
          views: out.views, complete: out.complete, at: new Date().toISOString(),
          stale: false, failStreak: 0, lastFailAt: null, lastFailReason: "",
        });
      } else {
        await mergeBagInventoryFail(key, {
          at: new Date().toISOString(),
          reason: out.reason || "背包没开 / 一张没认出来",
          opened: out.opened, slots: out.slots,
        });
      }
    } catch { /* 落盘失败不影响主循环 */ }

    const rarSummary = Object.keys(byRarity)
      .sort((a, b) => byRarity[b] - byRarity[a])
      .map((r) => `${r}:${byRarity[r]}`).join(" ");
    // 兜底路径/部分未识别的原因要**留在 reason 里**，别被总结覆盖掉
    const head = (out.reason || pan.reason) ? `${out.reason || pan.reason}；` : "";
    // 覆盖面必须写进 reason：数字本身是对的，但它只覆盖**读到的那些屏**。
    // 不写清楚，下一个人（或模型）就会把"切片总量"当成"背包总量"用。
    const cover = out.complete
      ? ""
      : (out.via !== "panel-read"
        ? "⚠️ 本次是逐格识别，本就只覆盖可见格"
        : (out.scrollable
          ? `⚠️ 清单可滚动，只读到 ${out.views} 屏（${out.swept} 次翻屏），**未覆盖整包**`
          : "⚠️ 覆盖范围未确认"));
    if (!total) {
      out.reason = head + `背包已打开（${out.slots} 格），但一张名字都没认出来（识别可能在挂）`;
    } else {
      const src = out.via === "panel-read"
        ? `整屏阅读 ${out.views} 屏共 ${out.stacks} 堆（模型 ${bagProvider?.model || "?"}）`
        : `逐格识别 ${out.stacks} 格（**没有数量**）`;
      // 稀有度是**逐格采底色**校准过的（不采信模型的分区推断）—— 覆盖到几格要说清楚：
      // 只有"模型给的堆数 == 逐格找到的格子数"那一屏才会按序覆盖，否则整屏退回模型答案。
      const cal = out.panel?.readViews
        ? `，稀有度逐格校准 ${out.panel.alignedViews}/${out.panel.readViews} 屏（共 ${out.panel.rarityFromTile} 格）`
        : "";
      // 跨屏重复行（同名 + 同数量）去掉了几条也要说 —— 这是"总数虚高"的主要来源。
      const dd = deduped ? `，去掉 ${deduped} 条跨屏重复行` : "";
      const g = out.countGuessed ? `，其中 ${out.countGuessed} 堆没看到徽标、按 1 计` : "";
      out.reason = head + `${src}${cal}${dd} → 共 ${total} 张${g}；按稀有度：${rarSummary}`
        + (cover ? `；${cover}` : "");
    }
  } finally {
    if (bp?.opened) {
      await closeBackpack(page, def, core, { ...opts, ctx }).catch(() => {});
    }
    await page.waitForTimeout(300);
  }
  return out;
}
