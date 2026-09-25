// ego-game-daemon / test-dashboard.mjs —— dashboard 顶部告警条（health_check）的回归测试。
//
// 为什么要有：这些规则是"静默退化"的第一道防线 —— 第③类天赋 bug（生命计时被 loading 反复
// 清零）就是它第一次跑就揪出来的。但它一直没有可离线断言的入口，于是 2026-09-21 出过一次漏报：
// `allocated` 被**读数塌陷误读**抬高（一轮里 3 次记 `allocated:23`），"23 点一个没花出去"
// 在账面上被抹掉，规则③**完全没报**。修法是把判据换成不受读数影响的 `noops / nodesStates.fresh`，
// 并把这个入口做成 `dashboard-alerts.py` 供本套件调用。
//
// 跑法：node test-dashboard.mjs   （纯 Node + 本地 python3，无浏览器、无模型）
//
// ⚠️ 两个容易踩的点，都在下面钉住了：
//   ① `health_check` 有 `n_dec < 10` 的起步闸（防误报）—— **样本里必须补 ≥10 条 decision 事件**，
//      否则所有规则都"不报"，测试会看着全绿其实什么都没验到（第一次写就踩了）。
//   ② 合成样本必须给足字段（`attempted/opened/points/nodesStates/pressed/noops`），
//      少一个字段规则就静默不触发 —— 这同样是"看着绿其实没验"。

import { execFileSync } from "node:child_process";

const PY = process.env.EGO_PY || (process.env.HOME || "") + "/.workbuddy/binaries/python/versions/3.13.12/bin/python3";
const CLI = new URL("./dashboard-alerts.py", import.meta.url).pathname;

let pass = 0, fail = 0;
const check = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? "  " + extra : ""}`); }
};

// 起步闸需要 ≥10 条 decision 事件（见文件头 ⚠️①）
const DEC = Array.from({ length: 12 }, (_, i) => ({ event: "decision", i: i + 1, screen: "ingame", ms: 1000 * (i + 1) }));
const mkTalents = (n, extra) => Array.from({ length: n }, (_, i) => ({
  event: "talents", attempted: true, opened: true, ms: 5000 + i, ...extra,
}));

function runAlerts(ev) {
  const out = execFileSync(PY, [CLI], { input: JSON.stringify(ev), encoding: "utf8", maxBuffer: 8 << 20 });
  return JSON.parse(out).alerts || [];
}
const texts = (a) => a.map((x) => `${x.level}|${x.text}`).join("\n");
const has = (a, re) => a.some((x) => re.test(x.text));

console.log("\n== dashboard 告警条：天赋三档相关规则 ==");

// ① 本次真事故的形态：有 11 个可投节点、按了 8 次全无反应，且 `allocated` 被误读抬到 23。
//    ⚠️ 旧规则靠 `allocated == 0` 判 → 被抬高后**漏报**。新规则必须靠 noops 抓住。
{
  const a = runAlerts([...DEC, ...mkTalents(3, {
    points: 23, allocated: 23, misreads: 1,
    nodesStates: { locked: 7, fresh: 11, invested: 0 }, pressed: 8, noops: 8,
  })]);
  check("① 可投>0 + 空按>=3 → 报 bad（**不看 allocated**，这是本次事故的形态）",
    has(a, /可投\(暗彩\)节点/), texts(a));
  check("① 读数误读 >=2 次 → 报 warn", has(a, /读数误读/), texts(a));
}

// ② 健康形态：可投 11、按 5 次全成功 → 一条都不该报（防"狼来了"）
{
  const a = runAlerts([...DEC, ...mkTalents(3, {
    points: 13, allocated: 5, nodesStates: { locked: 7, fresh: 11, invested: 0 }, pressed: 5, noops: 0,
  })]);
  check("② 健康轮次（可投有、也真投出去了）→ 无告警", a.length === 0, texts(a));
}

// ③ 树上真没得点：可投 0、一次没按 → 最多只能 warn，绝不能报 bad
{
  const a = runAlerts([...DEC, ...mkTalents(3, {
    points: 23, allocated: 0, nodesStates: { locked: 18, fresh: 0, invested: 0 }, pressed: 0, noops: 0,
  })]);
  check("③ 可投=0 时不许报 bad（那一刻树上真没得点，不是 bug）",
    !a.some((x) => x.level === "bad"), texts(a));
}

// ④ 判据量不出可投那一档：没识别到可投、却瞎按了 6 次 → warn 提醒"判据可能量不出"
{
  const a = runAlerts([...DEC, ...mkTalents(3, {
    points: 23, allocated: 0, nodesStates: { locked: 0, fresh: 0, invested: 0 }, pressed: 6, noops: 6,
  })]);
  check("④ 没识别到可投 + 空按>=5 → warn（指向「chroma 三档量不出可投档」）",
    has(a, /没识别到任何可投节点/), texts(a));
}

// ⑤ 起步闸本身也要钉住：事件太少时一律不报（否则一开局就满屏告警）
{
  const a = runAlerts([...mkTalents(3, {
    points: 23, allocated: 0, nodesStates: { locked: 7, fresh: 11, invested: 0 }, pressed: 8, noops: 8,
  })]);
  check("⑤ 只有 3 条 talents、没有 decision（n_dec<10 起步闸）→ 不报", a.length === 0, texts(a));
}

// ⑥ 换装没生效这条老规则别被这次改动碰坏（顺带兜一层）
{
  const a = runAlerts([...DEC, { event: "loadout", applied: 0 }, { event: "loadout", applied: 0 }]);
  check("⑥ 换装一直没生效 → 仍然报 bad（老规则没被碰坏）", has(a, /换装一直没生效/), texts(a));
}

// ⑦ 面板开对了、但点数读不出来（= dashboard.py 里新加的第 ⑥ 条规则）。
//    线上实测：连续 5 轮 `opened:true / points:null` → 每轮整轮放弃、面板白开、点数没花。
//    这种"白开面板"以前**一条规则都不报**（既没 allocated 也没 noops），是纯静默退化。
{
  const unread = mkTalents(3, { points: null, allocated: 0, pressed: 0, noops: 0, nodesStates: null });
  const a = runAlerts([...DEC, ...unread]);
  check("⑦ 连续 3 轮「面板开了但点数读不出」→ warn（白开面板，以前完全没人报）",
    has(a, /点数读不出/), texts(a));
  check("⑦ 这条只能是 warn，不能升级成 bad（读数抖动 ≠ 判据错）",
    !a.some((x) => x.level === "bad" && /点数读不出/.test(x.text)), texts(a));

  const a2 = runAlerts([...DEC, ...mkTalents(2, { points: null, allocated: 0, pressed: 0, noops: 0, nodesStates: null })]);
  check("⑦ 只抖 2 轮 → 不报（避免偶发一次就狼来了）", a2.length === 0, texts(a2));

  const a3 = runAlerts([...DEC, ...mkTalents(3, { points: 5, allocated: 3, pressed: 3, noops: 0, nodesStates: { locked: 7, fresh: 4, invested: 1 } })]);
  check("⑦ 点数读得出、也真投出去了 → 不报（防狼来了）", a3.length === 0, texts(a3));
}

// ⑧ CLI 必须直接吃 **JSONL**（一行一个 JSON = 线上 `daemon-*.log` 的格式）。
//    2026-09-22 拿真日志跑这条命令时直接 `JSONDecodeError: Extra data: line 2 column 1` ——
//    而"拿真日志复核告警规则"恰恰是这个 CLI 存在的主要理由，样本不真就等于没验。
{
  const { writeFileSync, mkdtempSync } = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const f = path.join(mkdtempSync(path.join(os.tmpdir(), "alerts-")), "fake-daemon.log");
  const ev = [...DEC, ...mkTalents(3, {
    points: 23, allocated: 23, misreads: 1,
    nodesStates: { locked: 7, fresh: 11, invested: 0 }, pressed: 8, noops: 8,
  })];
  writeFileSync(f, ev.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  const a = JSON.parse(execFileSync(PY, [CLI, f], { encoding: "utf8", maxBuffer: 8 << 20 })).alerts || [];
  check("⑧ CLI 直接喂 JSONL（线上日志格式，末尾还带半行）也能报出同一条 bad",
    has(a, /可投\(暗彩\)节点/), texts(a));
}

// ⑨ 界面语言漂移（2026-09-23 事故）：语言被外部改成第三种语言 → 卡组名全变 →
//    roleOf 全 fallback offense → minHeal 静默架空 → 死亡率 4.8×。**日志里没有任何"错误"**，
//    所以必须靠"语言被改过"这个信号提前发现，否则又是"功能没了但一切看着正常"。
{
  const a1 = runAlerts([...DEC, { event: "lang_request", i: 5, want: "zh_CN", key: "florrio_lang" },
    { event: "lang_applied", i: 5, want: "zh_CN", key: "florrio_lang", apply: "zh_CN" }]);
  check("⑨ 语言被改过并已改回 → warn（卡组分类可能静默失效）",
    has(a1, /界面语言被外部改过/), texts(a1));
  check("⑨ 这条是 warn 不是 bad（已改回 = 已自愈，不需要半夜叫醒人）",
    !a1.some((x) => x.level === "bad" && /界面语言/.test(x.text)), texts(a1));

  const a2 = runAlerts([...DEC, { event: "lang_request", i: 5, want: "zh_CN" },
    { event: "lang_apply_failed", i: 5, want: "zh_CN", error: "page busy" }]);
  check("⑨ 想改但写失败 → bad（模型看得懂、代码改不动，必须人来看）",
    a2.some((x) => x.level === "bad" && /界面语言改回失败/.test(x.text)), texts(a2));

  const a3 = runAlerts([...DEC]);
  check("⑨ 没有语言事件 → 不报（防狼来了）", a3.length === 0, texts(a3));

  // 开局核对这条路径（`lang_pinned`：每轮开局发现语言不对并改回）。
  // 为什么它和模型报的那条要一起测：开局核对**不依赖模型**，是主力防线；
  // 模型报的那条只是补充。两条都得能被告警看见。
  const a4 = runAlerts([...DEC, { event: "lang_pinned", key: "florrio_lang", want: "zh_CN", where: "round_start" }]);
  check("⑨ 开局核对发现语言被改（lang_pinned）→ warn", has(a4, /界面语言被外部改过/), texts(a4));

  const a5 = runAlerts([...DEC, { event: "lang_pin_failed", key: "florrio_lang", error: "page busy" }]);
  check("⑨ 开局核对写入失败（lang_pin_failed）→ bad", 
    a5.some((x) => x.level === "bad" && /界面语言改回失败/.test(x.text)), texts(a5));

  // 两条"不是故障"的信号都必须**不告警**，否则就是"狼来了"：
  //   · `lang_ok` —— 每轮开局核对通过（稳态，每轮都会有一条）；
  //   · `lang_false_positive` —— 模型说"界面语言不对"、代码一查（ensureStorage 幂等）发现本来就对。
  //     3b 常态会误报，且一轮至多记一次。真正该报的 lang_applied / *_failed 不能被它淹掉。
  const a6 = runAlerts([...DEC, { event: "lang_ok", key: "florrio_lang", want: "zh_CN" }]);
  check("⑨ 稳态 lang_ok → 不报（不然每轮一条 warn，狼来了）", a6.length === 0, texts(a6));

  const a7 = runAlerts([...DEC, { event: "lang_false_positive", i: 3, want: "zh_CN", key: "florrio_lang" }]);
  check("⑨ 模型误报语言问题（lang_false_positive，界面本来就对）→ 不报（防狼来了）",
    a7.length === 0, texts(a7));
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
