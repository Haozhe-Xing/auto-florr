// ego-ui-locate / targets.mjs —— 「元素词表 + 把注册表坐标降级成提示 + 落地的动作封装」。
//
// 为什么需要这一层
// ----------------
// locate.mjs 解决的是"给我一个目标描述，我告诉你精确坐标"。但上层（daemon / play）
// 真正想说的是「点一下背包按钮」，而不是「点一下 [0.0209, 0.7767]」。
//
// 于是这里做三件事：
//   ① **元素词表（VOCAB）**：把「背包按钮」「开始按钮」「卡组槽位」这类东西
//      用一句中文说清楚"长什么样、在哪儿"。这是通用词汇，不绑定任何具体游戏 ——
//      新游戏只要在 games.json 里补 `uiTargets` 覆盖措辞即可，**不用量坐标**。
//   ② **注册表坐标降级成 hint**：games.json 里那些像素实测值不再被当成唯一真相，
//      而是作为"搜索种子"传给 locate()，省一次模型调用、还能提高命中率。
//      没有它们照样能跑 —— 这就是"把大部分操作交给模型"的落点。
//   ③ **动作封装**：findOn / clickTarget / holdTarget / reportMiss，
//      把"找 → 点 → 失败就记一笔"这条链固定下来，各游戏模块不必各写一遍。

import {
  locate, locateItems, locateGrid, detectItems, snapPoint, loadCache, recordMiss, persist, writeCache, cacheStats,
} from "./locate.mjs";

// ---------------------------------------------------------------- 元素词表
//
// 措辞的三个讲究：
//  · 先给**外形**（什么图标/什么颜色/什么形状），再给**位置**（常在哪个角）——
//    实测这样模型更容易在没见过的布局上对上号；
//  · 容易点错的地方必须**显式排除**（"不要点灰色的『关闭』"），这是踩过的坑；
//  · 不写死尺寸/数量（那又变回人工量了），数量交给调用方从注册表策略里带过来。

export const VOCAB = {
  menuStart: {
    ask: "游戏主菜单/开始页里那个**启动游戏**的按钮（上面通常写着「开始」「Play」「Start」「Play Now」）",
    expectSize: 110,
  },
  deadRespawn: {
    ask: "死亡/结算界面里的**绿色『继续』**按钮（按它会复活）。**不要点灰色的『关闭』** —— 那个只关弹窗不复活",
    expectSize: 110,
  },
  backpackButton: {
    ask: "屏幕上用来打开**背包 / 卡组编辑器**的那个按钮（通常是个背包或方块图标，常在屏幕左下角或右下角，和另外几个按钮排成一小列/一小排）",
    expectSize: 56,
  },
  talentButton: {
    ask: "屏幕上用来打开**天赋树 / 技能树**的那个按钮（通常是个树形或星形图标，常和背包按钮排在一起）。**如果它右上角带一个数字角标，那正是它**",
    expectSize: 56,
  },
  craftButton: {
    ask: "屏幕上用来打开**合成 / 合成台**的那个按钮（通常是个锤子或合成台图标，常和背包按钮排在一起）",
    expectSize: 56,
  },
  closePanel: {
    ask: "当前打开的这个面板**右上角**用于关闭面板的按钮（通常是「×」，也可能写着「关闭」）",
    expectSize: 44,
  },
  panel: {
    region: true,
    ask: "当前**打开着的那个大面板 / 弹窗**（它会盖住大部分游戏画面，通常有一整块纯色底）",
  },
  talentPoints: {
    region: true,
    ask: "面板上写着「天赋点」「技能点」「剩余点数」之类的**那个数字**所在的小块区域（数字旁边通常紧跟着这几个字）",
    expectSize: 60,
  },
  talentNodes: {
    region: true,
    variable: true,
    ask: "天赋/技能树面板里那些**可以被点亮、可以点的节点**（明亮的、彩色的圆点或方块；灰暗的、锁住的、已经满级的不算），把它们全部框住",
    expectSize: 64,
  },
  bagSlots: {
    region: true,
    // 背包里可见的花瓣数量**事先不知道**（受背包容量、翻页影响），
    // 所以用 variable 而不是"应该有几个"。调用方拿到 items 之后自己截前 N 个。
    variable: true,
    // "全部框住"是**硬要求**，而模型给这片区域的框经常只圈住一个角 ——
    // 真机踩到：模型圈了背包面板左下角，只找到 3 个格子，而面板里实际有 3 排约 15 张卡。
    // 因为 found>0，原逻辑判定"成功"，于是配装只看得到 1/5 的卡，且全程不报错。
    // → 打开"长大一点看看会不会更多"：这类目标**多一点就是更全**，不存在"多了反而错"。
    growWhileMore: true,
    // 外扩会卷进画面边缘的干扰物（左下角的花瓣轮盘图标长得和背包格很像），
    // 而背包格子是**成行**的 → 只保留"同一行至少 2 个"的，孤立的一律当误检丢掉。
    gridRowsOnly: true,
    ask: "背包里那一整片**花瓣格子**（每个格子是一个圆角方块、里面有个图标；把它们全部框住）",
    expectSize: 68,
  },
  loadoutSlots: {
    region: true,
    // ⚠️ 这个默认值曾经是 5 —— 那是"只数了上排"的遗留。florr 的卡组是**两排共 10 格**
    //    （上排 5 大槽 + 下排 5 小槽，下排带 [1]~[5] 键位），monitor.readDeck 也是按 10 读的。
    //    两处不一致的后果是"自动换装只优化半副卡组"，排查了很久。
    //    实际调用方（talents.resolveLoadoutSlots）会显式传 count，所以这里只是兜底；
    //    但兜底写错就等于埋雷，改成 10。
    count: 10,
    ask: "屏幕**底部**那一排等距排列的**卡组槽位**（就是身上正在装备的花瓣，每个槽位是一个圆角方块）",
    expectSize: 68,
  },
};

export const KINDS = Object.keys(VOCAB);

/**
 * 从注册表里取这个元素的**实测坐标**当提示。
 *
 * 这些都是早期一个一个量出来的数字。现在它们不再是"唯一真相"，
 * 只是"省一次模型调用的捷径" + "像素搜索的种子"。缺了不影响功能。
 */
export function hintOf(def, kind) {
  const ui = def?.ui || {};
  const bar = ui.actionBar || {};
  switch (kind) {
    case "menuStart": return def?.menuStartAt || null;
    case "deadRespawn": return def?.deadRespawnAt || null;
    case "backpackButton": return def?.backpack?.openAt || bar.背包 || null;
    case "talentButton": return def?.talents?.openAt || bar.天赋 || null;
    case "craftButton": return def?.craft?.openAt || bar.合成 || null;
    default: return null;
  }
}

/**
 * 把「元素种类」解析成一个 locate 用的 target。
 *
 * 覆盖优先级：`extra` > games.json 的 `uiTargets[kind]` > VOCAB 默认。
 * 这样新游戏想改一句话就改一句话，想量坐标就填 hint，两者都可选。
 */
export function resolveTarget(def, kind, key, extra = {}) {
  const base = VOCAB[kind] || {};
  const own = def?.uiTargets?.[kind];
  const ov = typeof own === "string" ? { ask: own } : (own || {});

  // ⚠️ 只有**真的给了一个提示**（数组）才算覆盖。
  //    曾经用 `extra.hint !== undefined` 判，结果调用方不小心传了 `{ hint: null }`
  //    （比如"还没学到位置"时的空值），就把注册表里的实测坐标一并清掉了，
  //    白白退到"逐级二分"（实测一次 44 秒）。null 一律当成"没提供"。
  const extraHint = Array.isArray(extra.hint) ? extra.hint : undefined;
  const ownHint = ov.hint !== undefined ? ov.hint : hintOf(def, kind);
  const hint = extraHint !== undefined ? extraHint : ownHint;
  const count = extra.count ?? ov.count ?? base.count ?? 0;

  return {
    kind,
    ask: extra.ask || ov.ask || base.ask || kind,
    hint,
    expectSize: extra.expectSize ?? ov.expectSize ?? base.expectSize ?? 56,
    variable: extra.variable ?? ov.variable ?? base.variable ?? false,
    region: extra.region ?? ov.region ?? base.region ?? false,
    // ⚠️ 这里是**白名单**：VOCAB 里新加的字段如果不在这里列一遍，就会被静默丢掉，
    //    表现为"改了配置完全没效果、也不报错"（踩过：growWhileMore 加进 VOCAB 后不生效）。
    growWhileMore: extra.growWhileMore ?? ov.growWhileMore ?? base.growWhileMore ?? false,
    gridRowsOnly: extra.gridRowsOnly ?? ov.gridRowsOnly ?? base.gridRowsOnly ?? false,
    count: base.variable ? 0 : count,
    cacheKey: extra.cacheKey || `${key || "game"}.${kind}`,
  };
}

/** 供日志/排障用：一句话说清"这次打算找什么、有没有提示"。 */
export function describeTarget(t) {
  const h = t.hint ? `，有注册表提示 (${t.hint.map((v) => Math.round(v * 1000) / 1000).join(",")})` : "，无提示（全靠模型找）";
  const n = t.variable ? "，数量不定" : t.count ? `，要 ${t.count} 个` : "";
  return `找「${t.kind}」${h}${n}`;
}

// ---------------------------------------------------------------- 面板是否打开
//
// "面板开没开"是个**判断**，也是"把操作交给模型"的典型场景：
//   · 注册表里配了像素判据（老游戏）→ 先用它，便宜且稳；
//   · 没有配置，或像素说"没开" → **问模型**。
// 为什么像素说"没开"还要问一次模型：低对比/半透明面板会漏判，而"漏判成没开"的后果是
// 我们**不会去做该做的事**（白等一轮）。多花一次调用换正确，划算。

export async function panelOpen(vlm, provider, img, def, kind, opts = {}) {
  const cfgKey = kind === "talentNodes" ? "talents" : kind === "bagSlots" ? "backpack" : null;
  const cfg = cfgKey ? def?.[cfgKey]?.panel : null;
  const b64 = opts.b64;

  if (cfg?.color && cfg?.box) {
    const { countColor } = await import("../../ego-browser-core/scripts/pixels.mjs");
    const n = countColor(img, cfg.color, cfg.tol ?? 28, cfg.box);
    if (n >= (cfg.minPx ?? 50000)) return { open: true, how: "pixel", n };
    if (opts.pixelOnly) return { open: false, how: "pixel", n };
  }

  if (!vlm?.call || !provider || !b64) {
    return { open: false, how: "none", why: "既没有像素判据也没有可用的 VLM" };
  }
  const prompt = '这是一张游戏截图。请判断：当前是否**打开了一个面板/弹窗**（它会盖住大部分游戏画面，'
    + '通常有一整块底色 + 若干按钮或格子）。\n'
    + '只输出 JSON，不要解释：{"open": true|false, "what": "<一句话说明你看到的是什么面板，或为什么说没有>"}';
  try {
    const text = await vlm.call(provider, b64, prompt);
    const raw = vlm.extractJson(text);
    const o = typeof raw === "string" ? JSON.parse(raw) : raw;
    return { open: o?.open === true, how: "model", what: o?.what || null };
  } catch (err) {
    return { open: false, how: "model", why: `问模型失败：${String(err.message || err)}` };
  }
}

// ---------------------------------------------------------------- 动作封装

/**
 * 找元素。ctx = { def, key, vlm, provider, img, b64, cache, cachePath, opts }
 *
 * 一律交给 `locate` 路由 —— 它自己就知道该走哪条路：
 *   有 hint → 先像素校正；给了 count → 模型给区域 + 像素找 N 个；
 *   variable → 数量不定；都没有 → 纯模型兜底。
 * 上层因此只需要说"找什么"，不必关心用哪种算法。
 *
 * @return locate 的结果 + { kind, target }
 */
export async function findOn(page, core, ctx, kind, extra = {}) {
  const target = resolveTarget(ctx.def, kind, ctx.key, extra);
  // 没有截图就没有像素可校。这时不硬撑：有注册表提示就直接用提示坐标（它本身就是
  // 实测值，比"没有"强），否则如实返回找不到 —— 绝不返回一个瞎猜的位置。
  if (!ctx.img) {
    if (target.hint) {
      return {
        ok: true, at: target.hint, box: null, source: "hint", see: null,
        why: "没有可用截图，直接用注册表提示坐标", kind, target,
      };
    }
    return {
      ok: false, at: null, box: null, source: null, see: null,
      why: "既没有截图也没有注册表提示，无从下手", kind, target,
    };
  }
  const opts = {
    b64: ctx.b64,
    cache: ctx.cache,
    cachePath: ctx.cachePath,
    ...(ctx.opts || {}),
    ...(extra.opts || {}),
  };
  return { ...(await locate(ctx.vlm, ctx.provider, ctx.img, target, opts)), kind, target };
}

/**
 * 找到并点一下。找不到（ok:false）**什么也不做**，并如实上报 ——
 * 绝不在没找到的时候"随便点一个位置"，那是把点空的风险换成了点错的风险。
 *
 * **点到禁区**（`core.clickAt` 抛 `blocked`）不算"点错"，算**定位错了**：
 * 守卫的坐标表是人工实测的、可信；既然它说这个位置是「商店」，那我们手里这个
 * 「天赋按钮」的位置就肯定是错的。所以这时要做两件事，而不是把异常往上抛：
 *   ① `reportMiss` 记一笔 —— 连着两次就把这条缓存丢掉，**让错误能自愈**；
 *   ② 返回 `blocked:true` 而不是抛 —— 一处定位错误不该把整条业务流程（比如天赋分配）
 *      打挂，调用方按"没点到"处理即可。
 *
 * 真机踩到：`ui-cache.json` 里 `talentButton` 被学成了「成就」奖杯、
 * `closePanel` 被学成了「商店」，而缓存路径是**自证**的（`snapToElement` 只验
 * "那儿有没有元素"，不验"是不是对的元素"），于是 329 次命中、0 次未命中，
 * 越学越错；再加上抛异常打断了调用方，最后变成每 30 秒失败一次、吃掉 42% 的步数。
 */
export async function clickTarget(page, core, ctx, kind, extra = {}) {
  const res = await findOn(page, core, ctx, kind, extra);
  if (!res.ok || !res.at) return { ...res, clicked: false };
  try {
    const px = await core.clickAt(page, res.at[0], res.at[1], extra.label || `点击 ${kind}`);
    return { ...res, clicked: true, px };
  } catch (err) {
    if (!err?.blocked) throw err;
    await reportMiss(ctx, kind).catch(() => {});
    return {
      ...res, clicked: false, blocked: true,
      why: `${err.message}；判定为定位错误（不是点错），已记一次 miss 让缓存自愈`,
    };
  }
}

/** 找到并长按（天赋节点那种"按住才生效"的）。blocked 的处理同 clickTarget。 */
export async function holdTarget(page, core, ctx, kind, ms, extra = {}) {
  const res = await findOn(page, core, ctx, kind, extra);
  if (!res.ok || !res.at) return { ...res, held: false };
  try {
    const px = await core.holdAt(page, res.at[0], res.at[1], ms, extra.label || `长按 ${kind}`);
    return { ...res, held: true, px };
  } catch (err) {
    if (!err?.blocked) throw err;
    await reportMiss(ctx, kind).catch(() => {});
    return {
      ...res, held: false, blocked: true,
      why: `${err.message}；判定为定位错误（不是按错），已记一次 miss 让缓存自愈`,
    };
  }
}

/**
 * 动作没生效时记一笔 —— 连续两次就丢掉这条缓存（布局可能变了）。
 * 缓存的价值全在这里：**记错了要能自己修正**，否则"学习"会变成"越学越错"。
 *
 * 落盘走 writeCache（会和磁盘上已有的内容合并），所以不用担心"一次性的空 context
 * 把上一轮学到的位置冲掉"。
 */
export async function reportMiss(ctx, kind) {
  if (!ctx?.cache) return null;
  const key = resolveTarget(ctx.def, kind, ctx.key, {}).cacheKey;
  recordMiss(ctx.cache, key);
  if (ctx.cachePath) await writeCache(ctx.cache, ctx.cachePath);
  return key;
}

/**
 * 建一个共享 context（一局只建一次，缓存跟着这一局走）。
 *
 * @param params.cache 已经有内容的缓存对象（想跨进程复用就自己先读盘塞进来）。
 *   不传则从空开始 —— 落盘时 writeCache 会与磁盘合并，所以空 context 也不会覆盖历史学习。
 */
export function makeContext({ def, key, vlm, provider, cachePath, opts, cache } = {}) {
  return { def, key, vlm, provider, cachePath, opts, cache: cache || loadCache(null) };
}

/** 从磁盘读一份缓存（跨轮次复用"学到的位置"）。读不到就是空的。 */
export async function loadCacheFrom(path) {
  if (!path) return loadCache(null);
  try {
    const fs = await import("node:fs/promises");
    return loadCache(JSON.parse(await fs.readFile(path, "utf8")));
  } catch {
    return loadCache(null);
  }
}

/**
 * 零成本地把模型给的一个点校正到真实元素上（loading / ingame 分支用）。
 * 失败就原样保留 —— 调用方本来就在用低精度坐标，这一步只做"能更好就更好"。
 */
export function correctPoint(img, at, opts = {}) {
  return snapPoint(img, at, opts);
}

export {
  locate, locateItems, locateGrid, detectItems, snapPoint, loadCache, recordMiss, persist, writeCache, cacheStats,
};
