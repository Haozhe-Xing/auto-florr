// florr-doctor / symptoms.mjs —— 从一轮挂机的事件流里认出"退化"的形状。
//
// 设计立场：**先有可测量的症状，才谈得上诊断。**
// 之前所有修复都是人（WorkBuddy）看完日志凭直觉下的结论，换个环境就要重来一遍。
// 这里把那些直觉写成**可计算的判据**，医生才能自己发现问题、也才能验证自己有没有修好。
//
// 全部是纯函数（events 进、symptoms 出），不发网络、不读文件、不碰浏览器 —— 可离线单测。

/** 把 JSONL 文本解析成事件数组（坏行直接丢，不抛 —— 日志写到一半被截断是常态）。 */
export function parseLog(text) {
  const out = [];
  for (const raw of String(text || "").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const o = JSON.parse(line);
      if (o && typeof o === "object") out.push(o);
    } catch { /* 半行/截断，忽略 */ }
  }
  return out;
}

const ev = (e) => e?.event || e?.type || "";

/** 统计某类事件的个数。 */
function count(events, name) {
  let n = 0;
  for (const e of events) if (ev(e) === name) n++;
  return n;
}

/** 取某类事件的全部实例。 */
function pick(events, name) {
  return events.filter((e) => ev(e) === name);
}

/** 从 loadout 事件的 log 字符串里抠出"槽位识别 a/b，背包可用花瓣 c/d"。 */
export function parseLoadoutLog(str) {
  const s = String(str || "");
  const slots = s.match(/槽位识别\s*(\d+)\s*\/\s*(\d+)/);
  const bag = s.match(/背包可用花瓣\s*(\d+)\s*\/\s*(\d+)/);
  return {
    slotsOk: slots ? Number(slots[1]) : null,
    slotsTotal: slots ? Number(slots[2]) : null,
    bagOk: bag ? Number(bag[1]) : null,
    bagTotal: bag ? Number(bag[2]) : null,
  };
}

/**
 * 主入口：把一轮事件流变成一组症状。
 *
 * 每个症状 = { id, severity, confidence, evidence }
 *   severity 3 = 这一轮基本白干；2 = 明显打折；1 = 有苗头，先看着。
 *   evidence 是**给人看的**，也会原样喂给模型，所以必须带具体数字，不能只有形容词。
 */
export function analyze(events, opts = {}) {
  const cfg = {
    minDecisions: 8,          // 样本太少不下结论（和 knowledge.mjs 的立场一致）
    menuStuckClicks: 3,       // 点了这么多次"开始"还没进对局 = 卡在菜单/起名页
    neverIngameRatio: 0.25,   // ingame 占比低于此 = 大部分时间不在打
    reloadStorm: 3,           // 一轮里重开这么多次 = 在疯狂刷新
    ineffectiveClicks: 3,     // 点了没反应这么多次 = 坐标失效
    bagSuspiciousTotal: 4,    // 背包只认出不到这么多片 = 判据/开启环节有问题
    slotMinRatio: 0.7,        // 槽位识别率低于此 = 槽位定位有问题
    ...(opts.thresholds || {}),
  };

  const symptoms = [];
  const decisions = pick(events, "decision");
  const screens = { ingame: 0, loading: 0, menu: 0, dead: 0, other: 0 };
  for (const d of decisions) {
    const s = String(d.screen || "other");
    if (s in screens) screens[s]++; else screens.other++;
  }
  const nDec = decisions.length;
  const ingameRatio = nDec ? screens.ingame / nDec : 0;

  const stats = {
    events: events.length,
    decisions: nDec,
    screens,
    ingameRatio,
    menuClicks: count(events, "menu_click"),
    lifeStarts: count(events, "life_start"),
    reloads: count(events, "reload"),
    loadingTimeouts: count(events, "loading_timeout"),
    clickIneffective: count(events, "click_ineffective"),
    clickSkipped: count(events, "click_skipped"),
    afkFailed: count(events, "afk_afk_failed"),
    afkSolved: count(events, "afk_afk_solved"),
    talentsFail: count(events, "talents_fail"),
    vlmFail: count(events, "vlm_fail"),
    stepError: count(events, "step_error"),
    deaths: count(events, "death"),
    elapsedMs: lastMs(events),
  };

  const thin = nDec < cfg.minDecisions;

  // ---- 症状 1：卡在菜单/起名页（2026-09-18 那个"整轮 0% ingame"的真身）----
  // 判据不是"menu 画面多"（loading 慢也会那样），而是**点了开始却一条命都没开始过**。
  // 这是"动作发了但世界没变"的形状，特指入口环节坏了。
  if (stats.menuClicks >= cfg.menuStuckClicks && stats.lifeStarts === 0) {
    const srcs = [...new Set(pick(events, "menu_click").map((e) => e.source).filter(Boolean))];
    symptoms.push({
      id: "stuck_at_entry",
      severity: 3,
      confidence: 0.95,
      evidence: `点了 ${stats.menuClicks} 次「开始」却一次都没进入对局（life_start=0）；点击来源=${srcs.join("/") || "未知"}。典型原因：停在某个没写进流程的界面（起名页/公告/更新提示），旧坐标点在空气里。`,
      knobs: ["entry.steps", "uiTargets.menuStart", "cache"],
    });
  }

  // ---- 症状 2：大部分时间不在对局里 ----
  if (!thin && ingameRatio < cfg.neverIngameRatio) {
    symptoms.push({
      id: "seldom_ingame",
      severity: 3,
      confidence: 0.8,
      evidence: `ingame 占比仅 ${(ingameRatio * 100).toFixed(0)}%（${screens.ingame}/${nDec}），画面分布 ${JSON.stringify(screens)}。`,
      knobs: ["entry.steps", "loadMs", "reload"],
    });
  }

  // ---- 症状 3：重开风暴（见 daemon-reload-throttling：服务端故障时疯狂刷新）----
  if (stats.reloads >= cfg.reloadStorm) {
    symptoms.push({
      id: "reload_storm",
      severity: 2,
      confidence: 0.85,
      evidence: `${stats.elapsedMs ? Math.round(stats.elapsedMs / 60000) : "?"} 分钟内重开 ${stats.reloads} 次，其中 loading 超时 ${stats.loadingTimeouts} 次。刷新治不了服务端故障，只会越刷越糟。`,
      knobs: ["reload.backoffMs", "reload.maxPerRound"],
    });
  }

  // ---- 症状 4：点了没反应（坐标失效）----
  if (stats.clickIneffective >= cfg.ineffectiveClicks) {
    const ats = pick(events, "click_ineffective").slice(0, 5).map((e) => e.at).filter(Boolean);
    symptoms.push({
      id: "clicks_ineffective",
      severity: 2,
      confidence: 0.8,
      evidence: `${stats.clickIneffective} 次点击确认"没引起画面变化"，坐标样本 ${JSON.stringify(ats)}。缓存的按钮坐标过期了。`,
      knobs: ["uiTargets", "cache", "inertClicks"],
    });
  }

  // ---- 症状 5：配装可疑（海水骗过面板判据那一类）----
  // 关键：不看 reason 文案（"无需改动"既可能是真最优也可能是没扫到），
  // 只看**可测量的两个计数** —— 槽位认出几个、背包认出几片。
  const los = pick(events, "loadout");
  for (const l of los) {
    const m = parseLoadoutLog((l.log || []).join("；"));
    const total = m.slotsTotal ?? 10;
    const slotRatio = m.slotsOk == null ? null : m.slotsOk / (total || 1);
    const bagBad = m.bagTotal != null && m.bagTotal < cfg.bagSuspiciousTotal;
    const slotBad = slotRatio != null && slotRatio < cfg.slotMinRatio;
    if (bagBad || slotBad) {
      symptoms.push({
        id: "loadout_suspicious",
        severity: 2,
        confidence: 0.85,
        evidence: `配装读数可疑：槽位识别 ${m.slotsOk}/${m.slotsTotal}，背包可用花瓣 ${m.bagOk}/${m.bagTotal}（openSource=${l.openSource || "?"}，slotSource=${l.slotSource || "?"}）。判据：背包只认出 ${m.bagTotal} 片（<${cfg.bagSuspiciousTotal}）或槽位识别率 ${slotRatio == null ? "?" : (slotRatio * 100).toFixed(0)}%（<${(cfg.slotMinRatio * 100).toFixed(0)}%）。典型原因是"以为背包开着其实没开"，或颜色判据被背景色骗过。`,
        knobs: ["backpack.panel.tol", "backpack.panel.minPx", "loadout.slots", "cache"],
      });
      break;  // 一轮里报一次就够，别刷屏
    }
  }

  // ---- 症状 6：AFK 解不掉 ----
  if (stats.afkFailed >= 2 && stats.afkFailed > stats.afkSolved) {
    symptoms.push({
      id: "afk_unsolved",
      severity: 2,
      confidence: 0.7,
      evidence: `AFK 面板认出 ${stats.afkFailed + stats.afkSolved} 次，失败 ${stats.afkFailed} 次、只解掉 ${stats.afkSolved} 次。`,
      knobs: ["afk.drag", "afk.tol"],
    });
  }

  // ---- 症状 7：天赋点一直花不掉 ----
  if (stats.talentsFail >= 3) {
    const reasons = [...new Set(pick(events, "talents_fail").slice(0, 5).map((e) => String(e.error || "").slice(0, 60)))];
    symptoms.push({
      id: "talents_stuck",
      severity: 1,
      confidence: 0.7,
      evidence: `天赋分配失败 ${stats.talentsFail} 次：${reasons.join(" | ")}`,
      knobs: ["talents", "forbiddenClicks"],
    });
  }

  // ---- 症状 8：模型侧故障（这一条**不该**让医生去改游戏参数）----
  if (stats.vlmFail >= 2) {
    symptoms.push({
      id: "vlm_unstable",
      severity: 2,
      confidence: 0.75,
      evidence: `模型调用失败 ${stats.vlmFail} 次（解析不出 JSON / 超时 / 空回复）。这是模型或网络的问题，改游戏参数没用。`,
      knobs: ["router", "prompt"],
    });
  }

  // ---- 症状 9：脚本自身报错（这是**代码 bug**，医生必须交给人）----
  if (stats.stepError >= 1) {
    const errs = [...new Set(pick(events, "step_error").slice(0, 5).map((e) => String(e.error || "").slice(0, 80)))];
    symptoms.push({
      id: "script_error",
      severity: 3,
      confidence: 0.95,
      evidence: `步骤抛异常 ${stats.stepError} 次：${errs.join(" | ")}。这是代码缺陷，运行时改参数修不了。`,
      knobs: [],
      escalate: true,      // 直接升级，别让模型瞎调参
    });
  }

  // ---- 症状 10：原地不动、经验不涨 ----
  const xps = pick(events, "xp").map((e) => e.pct).filter((v) => typeof v === "number");
  if (xps.length >= 6) {
    const first = xps[0], last = xps[xps.length - 1];
    if (last - first <= 0.0001) {
      symptoms.push({
        id: "no_progress",
        severity: 2,
        confidence: 0.6,
        evidence: `${xps.length} 次采样里经验百分比始终 ${(last * 100).toFixed(1)}%，没有变化。可能在原地打转或打不到东西。`,
        knobs: ["strategy", "anti_idle"],
      });
    }
  }

  // ---- 症状 11：反复速死 ----
  if (stats.deaths >= 3) {
    const surv = pick(events, "death").map((e) => e.survivalsMs || 0).filter((v) => v > 0);
    if (surv.length >= 3) {
      const avg = surv.reduce((a, b) => a + b, 0) / surv.length;
      if (avg < 120000) {
        symptoms.push({
          id: "death_loop",
          severity: 1,
          confidence: 0.6,
          evidence: `死了 ${stats.deaths} 次，平均存活 ${Math.round(avg / 1000)} 秒。这更像打法问题而不是流程故障，医生不该乱动配置。`,
          knobs: ["strategy"],
          lowValue: true,   // 提示模型：这个症状不值得下药
        });
      }
    }
  }

  symptoms.sort((a, b) => b.severity - a.severity || b.confidence - a.confidence);
  return { symptoms, stats };
}

function lastMs(events) {
  let m = 0;
  for (const e of events) if (typeof e.ms === "number" && e.ms > m) m = e.ms;
  return m;
}

/** 判断"这个症状在验证窗口里消失了没有" —— 验证环节用同一套判据，才能说清"修好了"。 */
export function stillPresent(symptomId, events, opts = {}) {
  const { symptoms } = analyze(events, opts);
  return symptoms.some((s) => s.id === symptomId);
}
