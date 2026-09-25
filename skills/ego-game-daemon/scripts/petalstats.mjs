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
import { canonName } from "./petalnames.mjs";     // 名字归一唯一入口（cleanPetalName 已在它内部）
import { decodePng } from "../../ego-browser-core/scripts/pixels.mjs";
import { makeContext } from "../../ego-ui-locate/scripts/targets.mjs";

const RUNS = process.env.EGO_RUNS_DIR || path.join(os.homedir(), ".workbuddy", "ego-game-runs");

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
