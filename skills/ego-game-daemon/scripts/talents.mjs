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

import { decodePng, countColor, findBlobs, pickTiles, cropToBase64 } from "../../ego-browser-core/scripts/pixels.mjs";
import {
  detectItems, locateGrid, makeContext, findOn, clickTarget, panelOpen, reportMiss,
} from "../../ego-ui-locate/scripts/targets.mjs";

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
  if (N?.color && !opts.preferModel) {
    const items = pickTiles(findBlobs(img, N.color, N.tol, N.box, N.minSize),
      { minW: N.minW, maxW: N.maxW, squareTol: 0.5 });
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
  const out = { attempted: false, opened: false, allocated: 0, revoked: 0, reason: "skipped", log: [], nodesHow: null };
  const key = opts.key || "game";
  const { vlm, provider } = opts;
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
  let points = await readTalentPoints(vlm, provider, g.img, T.pointsBox, { locateBox: askPointsBox });
  out.log.push(`开局天赋点 ${points}`);
  if (points == null) {
    out.reason = "读不到天赋点，放弃";
  } else if (points <= 0) {
    out.reason = "没有可用天赋点";
  } else {
    let img = g.img;
    const tried = new Set();
    const cap = T.maxAllocations ?? 12;
    const budget = points;

    const askRegion = () => findOn(page, core, { ...ctx, img, b64: g.b64 }, "talentNodes", {});

    // 记下"一共看到几个可点节点"，否则日志里只有一句"没节点可点"，
    // 分不清是"树里真没有"还是"判据没抓到"——这两种情况的排查方向完全相反。
    const first = await nodesOf(img, def, state, askRegion);
    out.nodesHow = first.how;
    out.nodesSeen = first.items.length;
    out.log.push(`识别到可点节点 ${out.nodesSeen} 个（判据：${first.how}），待分配 ${budget} 点`);
    if (first.why) out.log.push(`节点区域说明：${first.why}`);

    let modelFallback = false;
    const pickFresh = (res) => res.items.filter((n) => !tried.has(nodeKey(n)))
      .sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);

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
      if (!fresh.length) { out.reason = "没有未试过的可点节点"; break; }

      const t = fresh[0];
      tried.add(nodeKey(t));
      const [fx, fy] = relOf(t, img);

      await core.holdAt(page, fx, fy, T.holdMs ?? 900, "长按天赋");
      await wait(900);

      g = await grab(page, core, key, "talent-after");
      img = g.img;
      const openNow = await panelOpen(vlm, provider, img, def, "talentNodes", { b64: g.b64, pixelOnly: first.how === "color" });
      if (!openNow.open) { out.reason = "面板意外关闭，收手"; break; }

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
      if (verdict === "allocated") {
        out.allocated += points - next;
        points = next;
        out.log.push(`分配 +${1} -> 剩余 ${points} 点`);
        if (points === 0) { out.reason = "天赋点已用完"; break; }
      } else if (verdict === "revoked") {
        // 按到了已分配的节点 —— 等于把玩家自己加好的天赋**取消**了。
        // 这里绝不能"按一次就当装回去了"：万一那一次长按丢了，玩家的天赋就永久少一个。
        // 所以要按一下、读一次点数，确认点数回到撤销前的值才算装回；最多试 3 次，
        // 还回不去就**停手**并如实上报，不做更多可能破坏的操作。
        const baseline = points;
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
          out.reason = "按到已分配节点且无法确认装回，停手";
          out.log.push(`⚠ 尝试装回失败：点数仍为 ${points}（撤销前 ${baseline}），已停手`);
          break;
        }
      } else {
        out.log.push(`节点 (${t.cx},${t.cy}) 按了没反应，跳过`);
      }
    }
    if (out.reason === "skipped") out.reason = "done";
    // 一个都没分出去的时候，把"看到几个节点、还剩几点"补进原因里：
    // 下次看日志能一眼分清是"树上真没得点"还是"找节点/长按没生效"。
    if (out.allocated === 0) {
      out.reason += `（识别到 ${out.nodesSeen} 个可点节点[${out.nodesHow}]，剩 ${points} 点未分配）`;
    }
  }

  await closePanel(page, def, core, { ctx, vlm, provider, which: "talents", label: "关闭天赋" });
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
  let opener = null, g = null, r = null, panelSeen = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    // 按钮、面板文案都不再依赖 def.backpack —— 新游戏给一句描述就够了
    opener = await clickTarget(page, core, ctx, "backpackButton", { label: "打开背包" });
    await page.waitForTimeout(B.openWaitMs ?? 1200);

    g = await grab(page, core, key, attempt ? "backpack-retry" : "backpack");
    const shotCtx = { ...ctx, img: g.img, b64: g.b64 };
    r = await findOn(page, core, shotCtx, "bagSlots", { count: maxScan });
    if (hasPred) {
      const po = await panelOpen(opts.vlm, opts.provider, g.img, def, "bagSlots", { pixelOnly: true });
      panelSeen = po.open;
    } else {
      panelSeen = r.ok;   // 没判据时只能以"有没有格子"为准
    }
    if (panelSeen || !opener.ok) break;
    // 面板没开 → 多半是点击没落到画布上。先截一帧把焦点拿回来，再补一次。
    await core.shot(page, key, "backpack-focus").catch(() => {});
    await page.waitForTimeout(350);
  }

  if (!r?.ok) {
    return {
      opened: !!panelSeen, shot: g.path, slots: [], how: null,
      reason: !opener.ok ? `没找到打开背包的按钮（${opener.why}）`
        : panelSeen ? `没识别到花瓣格子（${r.why}）`
          : "背包没打开（点击没生效，重试一次仍未开）",
      openSource: opener.source,
    };
  }
  return {
    opened: true,
    shot: g.path,
    how: r.source,
    region: r.region,
    openSource: opener.source,
    // 可见花瓣数量不定，截到 maxScan 为止（识别一格要一次模型调用，不能没上限）
    slots: r.itemsPixel.slice(0, maxScan).map((t) => ({ cx: t.cx, cy: t.cy, rel: relOf(t, g.img) })),
  };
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

  for (const p of list) {
    const src = bp.slots[p.from];
    const dst = slots.slots[p.to];
    if (!src || !dst) { out.log.push(`跳过越界项 ${JSON.stringify(p)}`); continue; }
    // 分步拖拽：canvas 游戏的拖拽多半自己算增量，一步到位会收不到中间的 pointermove
    await core.dragAt(page, src.rel, dst, { steps: 14, holdMs: 140, settleMs: 300 });
    await page.waitForTimeout(320);
    out.equipped++;
    out.log.push(`拖动 背包#${p.from} -> 槽位#${p.to + 1}`);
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
  await page.waitForTimeout(opts.waitMs ?? 650);
  return { ok: r.clicked === true, source: r.source, at: r.at, why: r.why };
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
