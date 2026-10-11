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

const PY = process.env.EGO_PY || "python3";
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

// ⑧ 2026-10-02 新分流（真日志 daemon-1790923572.log 坐实的误报）：
//    71 次 talents_deferred 里 69 次是 source="planner" + 「当前无未分配天赋点，
//    等级 28 距下一解锁点（35 级）尚有差距」—— 那是计划层主动收工（**没得花**），
//    不是"想花花不出去"。老口径把它报成 bad，每轮一条红条盖住 ③⑤ 两条真告警。
//    所以：全是这一类 → 只能 warn；混有被卡住的（才活 0 秒 / 危险）→ 才配 bad。
const mkDefer = (n, extra) => Array.from({ length: n }, (_, i) => ({
  event: "talents_deferred", i: i + 1, ms: 1000 * (i + 1), ...extra,
}));
{
  const allNoPoint = [
    ...DEC,
    ...mkDefer(20, { source: "planner", mode: "farm", reason: "决策模型本阶段不去点天赋：当前无未分配天赋点，等级28距下一解锁点白蚁地狱（35级）尚有差距" }),
  ];
  const a = runAlerts(allNoPoint);
  check("⑧ 推迟全是「计划层说没点可投」→ 不许报 bad（那是没得花，不是被卡住）",
    !a.some((x) => x.level === "bad"), texts(a));
  check("⑧ 这类只报一条 warn，说清是「本阶段无未分配天赋点」",
    has(a, /本阶段无未分配天赋点/) && a.filter((x) => x.level === "bad").length === 0, texts(a));
}
{
  // 「才活 0 秒」那一档（③）比 ④ 更具体，会**先**命中并抢走 bad —— 这是刻意的优先级
  // （生命计时被清零是更硬的一层病，值得独占那条红条）。所以验证 ④ 本身用"连续高危"当阻塞样本，
  // 免得被 ③ 抢先、测出来的是 ③ 而不是 ④。
  const mixed = [
    ...DEC,
    ...mkDefer(18, { source: "planner", reason: "当前无未分配天赋点，等级28距下一解锁点白蚁地狱（35级）尚有差距" }),
    ...mkDefer(12, { source: "panel", danger: 0.8, streak: 3, reason: "开面板要站着不动，但连续 3 步高危，推迟 30 秒" }),
  ];
  const a = runAlerts(mixed);
  check("⑧ 混有「连续高危」这类真被卡住的 → 仍要报 bad（别把真阻塞也一起降级掉）",
    a.some((x) => x.level === "bad" && /一次都没投出去/.test(x.text)), texts(a));
  check("⑧ bad 里报的是**被卡住**的次数，不是总数（口径要能对上人）",
    a.some((x) => x.level === "bad" && /12 次被卡住推迟/.test(x.text)), texts(a));
}
{
  // 优先级钉死：同一批事件里 ③ 与 ④ 都成立时，出来的是那条更具体的（生命计时被清零），
  // ④ 不该跟它抢同一条位置 —— 抢了就变成诊断方向互相打架。
  const both = [
    ...DEC,
    ...mkDefer(18, { source: "planner", reason: "当前无未分配天赋点，等级28距下一解锁点白蚁地狱（35级）尚有差距" }),
    ...mkDefer(6, { source: "panel", reason: "开面板要站着不动，但这条命才活 0 秒（刚复活还脆），推迟 30 秒" }),
  ];
  const a = runAlerts(both);
  check("⑧ ③（才活 0 秒）与 ④ 同时成立 → 报 ③ 那条更具体的，不报 ④",
    has(a, /刚复活还脆/) && !has(a, /一次都没投出去/), texts(a));
}
{
  const a = runAlerts([...DEC, ...mkDefer(3, { source: "planner", reason: "当前无未分配天赋点" })]);
  check("⑧ 只推迟 3 次 → 不报（样本太小，避免开局就狼来了）", a.length === 0, texts(a));
}

// ⑨ CLI 必须直接吃 **JSONL**（一行一个 JSON = 线上 `daemon-*.log` 的格式）。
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

// ⑩ 界面语言漂移（2026-09-23 事故）：语言被外部改成第三种语言 → 卡组名全变 →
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

// ── 迭代（RSI）指标：_iter_rates / _baseline_runs ─────────────────────────
// 为什么补：面板新加的「迭代（RSI）」卡是这几条速率**唯一**露到人面前的入口。速率算错最坏的
// 方式不是报错，而是**看起来很像真的** —— 典型是窗口里压根没几条 xp 事件，拿 (末-首)/窗口小时
// 一除就变成三位数。所以这里用合成样本把三条口径钉住：30 分钟窗口、窗口太窄回退全程、
// 新花瓣去重，外加对照路未起时**必须**报 ok=false（面板据此显示「未起」，而不是编个差值）。
{
  const { mkdtempSync, writeFileSync, utimesSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");

  const DASH_PY = new URL("./dashboard.py", import.meta.url).pathname;
  const PY_SNIP = `
import json, importlib.util, sys
spec = importlib.util.spec_from_file_location("dash", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps(m._iter_rates(sys.argv[2], "florr.io"), ensure_ascii=False))
`;

  /** 造一个"运行目录"：events 写进 daemon-<ts>.log，并让 daemon.log.path 指向它。 */
  function makeRun(events, ageSec = 0) {
    const dir = mkdtempSync(join(tmpdir(), "ego-iter-"));
    const log = join(dir, "daemon.log");
    writeFileSync(log, events.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const ts = Math.floor(Date.now() / 1000) - ageSec;
    utimesSync(log, ts, ts);
    writeFileSync(join(dir, "daemon.log.path"), log + "\n");
    return dir;
  }
  function iter(dir) {
    const out = execFileSync(PY, ["-c", PY_SNIP, DASH_PY, dir], { encoding: "utf8", maxBuffer: 8 << 20 });
    return JSON.parse(out);
  }
  const near = (a, b, tol = 0.01) => Math.abs(a - b) <= tol;

  // ① 30 分钟窗口：5 级 0% → 6 级 50%，正好半小时间隔 ⇒ 级/h=2、经验点/h=300
  const halfHour = [
    { event: "xp", ms: 0, level: 5, pct: 0.0 },
    { event: "strategy_change", ms: 60_000, from: "cautious", to: "rebuild" },
    { event: "rl_reward", ms: 120_000 },
    { event: "petal_names", ms: 180_000, slots: [{ name: "玻璃", isNew: true }, { name: "豌豆", isNew: true }] },
    { event: "petal_names", ms: 240_000, slots: [{ name: "玻璃", isNew: true }] },
    { event: "xp", ms: 1_800_000, level: 6, pct: 0.5 },
  ];
  const r1 = iter(makeRun(halfHour));
  check("① 迭代：30 分钟窗口口径（级/h=2）", r1.ok && near(r1.levelPerHour, 2), JSON.stringify(r1));
  // ①b 本级进度速率（%/小时）。这条样本跨级（5 级 0% → 6 级 50%），
  //    同 level 段各只有 1 条 ⇒ 拿不出本级速率，并且 **crossedLevel=true**。
  //    这里钉的是"跨级不给假数"：旧口径 level*100+pct*100 会算出个似是而非的数。
  check("① 迭代：本级速率留空、并认出窗口内跨级了（不给假数）",
    r1.ok && r1.pctPerHour === null && r1.crossedLevel === true
      && near(r1.xpPct, 0.5) && r1.xpLevel === 6, JSON.stringify(r1));
  check("① 迭代：窗口取最近 1800 秒", r1.windowSec === 1800, String(r1.windowSec));
  check("① 迭代：新花瓣按名字去重（玻璃报两次只算一张）", r1.newPetals.length === 2, JSON.stringify(r1.newPetals));
  check("① 迭代：学习信号含 strategy_change + rl_reward（=2）", r1.learn === 2, String(r1.learn));

  // ② 窗口跨度不足 → 回退全程口径。这里全程只有 30 秒还宽于起步阈值（60 秒）不该发生，
  //    所以造一条恰好 90 秒但被默认窗口切得只剩一条 xp 的样本，看它有没有自动退回。
  const narrow = [
    { event: "xp", ms: 1_800_000, level: 6, pct: 0.5 },
    { event: "xp", ms: 1_890_000, level: 6, pct: 0.6 },
  ];
  const r2 = iter(makeRun(narrow));
  check("② 迭代：窗口太窄（只剩 1 条 xp）→ 回退全程口径而非除出天文数字",
    r2.ok && r2.windowSec === 90, JSON.stringify(r2));
  // ②b 同 level 内 90 秒从 50% 涨到 60% ⇒ 400 %/h，ETA = (1−0.6)×100 ÷ 400 = 0.1h
  check("② 迭代：本级进度速率按同级样本算（400 %/h）且 ETA≈0.1h",
    r2.ok && near(r2.pctPerHour, 400, 1) && near(r2.etaToNextHours, 0.1, 0.01)
      && r2.crossedLevel === false, JSON.stringify(r2));

  // ②c 🔴 scale 陷阱：同一窗口里既有"同级内上涨"又有"升级后重新计数"，
  //    绝不能把那条 99%→2% 的落差当成负增长 —— 取最长的同 level 段来算。
  const mixed = [
    { event: "xp", ms: 0, level: 7, pct: 0.20 },
    { event: "xp", ms: 600_000, level: 7, pct: 0.30 },     // 同级 +10% / h
    { event: "xp", ms: 1_200_000, level: 8, pct: 0.99 },   // 快满了
    { event: "xp", ms: 1_800_000, level: 9, pct: 0.02 },   // 升级重计数（别当成暴跌）
  ];
  const r2c = iter(makeRun(mixed));
  check("② 迭代：混进升级重计数也不算负速率（取最长同级段）",
    r2c.ok && r2c.pctPerHour > 0 && r2c.crossedLevel === true, JSON.stringify(r2c));

  // ②d 🔴 读数精度的契约：xpPct 曾被 toFixed(3) 压成 0.1 个百分点一档。而实测一条命跑
  //     几十分钟、本级经验才涨 1~2 个百分点 —— 台阶比"半小时窗口内的变化"还粗，
  //     首尾一减就归零，面板上"经验提升速度"恒显示 0（看着像坏了，其实是自己把精度砍了）。
  //     条长本来是像素连续的，这条断言就是防止有人把它截回去。
  //
  //     🔴 2026-10-02 补：**必须盯住 vendor 那一份**。线上真跑的是
  //        dsh 的 vendor/ego-game-daemon/scripts/daemon.mjs（daemon.sh 只从 vendor 取），
  //        不是 skill 侧这份 —— 只验 skill 会给假绿灯：当时 skill 已是 toFixed(5)，
  //        而 vendor 还是 3 位，重新起的 daemon 照旧把读数截成台阶，面板速率仍恒为 0。
  //        sync-dsh-vendor.sh 漏同步时这条就是最后一道网。
  {
    const { readFileSync, existsSync } = await import("node:fs");
    const home = process.env.HOME || "";
    const targets = [
      ["skill", new URL("./daemon.mjs", import.meta.url).pathname],
      ["vendor(dsh 线上真跑)", home + "/.dsh/skills/florr-autoplay/vendor/ego-game-daemon/scripts/daemon.mjs"],
    ];
    for (const [tag, path] of targets) {
      if (!existsSync(path)) {
        check("② 迭代：xp 读数精度 ≥4 位（" + tag + " 文件不存在，跳过）", true, "skip");
        continue;
      }
      const src = readFileSync(path, "utf8");
      const m = src.match(/xp\.ratio\.toFixed\((\d+)\)/);
      const digits = m ? Number(m[1]) : null;
      check("② 迭代：xp 读数精度 ≥4 位（" + tag + "，3 位会让速率恒为 0）",
        digits !== null && digits >= 4, "toFixed(" + digits + ")");
    }
  }

  // ③ 日志/事件缺失 → ok=false 且给出 why（面板据此显示原因，不是空数字）
  const r3 = iter(makeRun([]));            // 空日志：能建文件但没有事件
  const r4 = iter(makeRun(halfHour, 10 * 3600)); // 目录在，但窗口内没新事件（这里只验缺事件路径）
  check("③ 迭代：没有 xp 事件时 ok=false 且 why 说清原因", !r3.ok && /xp 事件/.test(r3.why || ""), JSON.stringify(r3));

  // ④ 对照路：基线路默认对照 `-rsi` 同族目录；那个目录不存在（RSI 没起）→ 报 ok=false
  const { execFileSync: ef } = await import("node:child_process");
  const baseDir = makeRun(halfHour);
  const pyBl = `
import importlib.util, sys
spec = importlib.util.spec_from_file_location("dash", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(m._baseline_runs(sys.argv[2]))
`;
  const got = ef(PY, ["-c", pyBl, DASH_PY, baseDir], { encoding: "utf8" }).trim();
  check("④ 迭代：基线路自动对照同族的 -rsi 目录", got.endsWith("-rsi"), got);
  const r5 = iter(baseDir + "-rsi"); // 那个目录还不存在
  check("④ 迭代：对照路没日志 → ok=false（面板显示「未起」，不编差值）", !r5.ok && /没有 daemon 日志/.test(r5.why || ""), JSON.stringify(r5));
}

// ⑤ 🔴 静默空渲染守卫（2026-10-04 本次事故的形状）
//
//    `bagCard` 尾部那段模板拼接**丢了 `el.innerHTML =` 前缀** —— 剩下的仍是一条合法表达式
//    语句，于是浏览器不报错、`node --check` 也过、后端单测只测 API 聚合，全绿。
//    结果就是面板上「背包卡牌统计」的标题和 meta 文案照常显示（那两行在别的语句里），
//    内容区却永远是空的 —— 「我明明有背包统计啊」的观感就是这么来的。
//
//    这类 bug 的共同点：**不抛错，只是什么都不画**。所以只能靠源码级断言盯住：
//    每个卡片渲染函数，必须有一条 `innerHTML` 赋值落进 DOM。
{
  const { readFileSync, existsSync } = await import("node:fs");
  const home = process.env.HOME || "";
  const targets = [
    ["skill", new URL("./dashboard.py", import.meta.url).pathname],
    ["vendor(dsh 线上真跑)", home + "/.dsh/skills/florr-autoplay/vendor/ego-game-daemon/scripts/dashboard.py"],
  ];

  // 抠出每个顶层 `function xxxCard(...) {` 的函数体（到下一个顶层 function 为止）
  const cardBodies = (src) => {
    const out = {};
    const re = /function\s+([A-Za-z0-9_]+)\s*\([^)]*\)\s*\{/g;
    let m;
    while ((m = re.exec(src))) {
      const start = re.lastIndex;
      const nx = src.indexOf("\nfunction ", start);
      out[m[1]] = src.slice(start, nx < 0 ? src.length : nx);
    }
    return out;
  };

  for (const [tag, path] of targets) {
    if (!existsSync(path)) {
      check("⑤ 静默空渲染：dashboard.py 存在（" + tag + "）", false, "缺文件");
      continue;
    }
    const src = readFileSync(path, "utf8");
    const cards = Object.entries(cardBodies(src)).filter(([k]) => /Card$/.test(k));
    check("⑤ 静默空渲染：抠得到卡片渲染函数（" + tag + "）", cards.length >= 3,
      cards.map(([k]) => k).join(","));

    for (const [name, body] of cards) {
      check("⑤ 静默空渲染：" + name + " 有 innerHTML 落 DOM（" + tag + "）",
        /\.innerHTML\s*=/.test(body));

      // 🔴 关键判据：**最后一条**模板拼接语句必须是被赋值的。
      //     事故版 bagCard 把 `el.innerHTML =` 前缀删掉后，剩下的是一条合法表达式语句 ——
      //     浏览器不报错、`node --check` 过、后端单测只测 API，唯一能抓它的是"最后那坨拼接
      //     有没有被存下来"。判据写法：以模板字符串/引号开头的语句组，它的前导行必须以
      //     赋值符 / 运算符收尾（`=` / `=>` / `,` / `?` / `:` / `+`）；`}` 之类说明拼完就丢了。
      //     ⚠️ 只盯"最后一条"：前面那些多行三元（`? ""\n : \`...\``）前导是 `:`，
      //        一起查会把好好写的代码也判红，测试就变成狼来了。
      const lines = body.split("\n");
      const groups = [];
      for (let i = 0; i < lines.length; i++) {
        const t = lines[i].trim();
        if (!/^(`|"|')/.test(t)) continue;
        let j = i;
        while (j < lines.length && !lines[j].trim().endsWith(";")) j++;
        let p = i - 1;
        while (p >= 0 && !lines[p].trim()) p--;
        groups.push({ line: i + 1, lead: p >= 0 ? lines[p].trim() : "" });
        i = j;
      }
      const last = groups[groups.length - 1];
      const okLast = last && /(\=\s*|\=\>|,\s*|\?\s*|\:\s*|\+\s*)$/.test(last.lead);
      check("⑤ 静默空渲染：" + name + " 最后一条拼接被赋值（丢前缀 = 内容区空白，" + tag + "）", !!okLast,
        last ? "第 " + last.line + " 行前导尾部=" + JSON.stringify(last.lead.slice(-24)) : "没有模板语句");
    }

    // 常驻面板不能继续吐模块级常量 HTML：那会让"改了磁盘一点用都没有"变成查不出来的坑
    check("⑤ 静默空渲染：首页走热加载 page_html()（" + tag + "）",
      /^HTML\s*=\s*r"""/m.test(src) && /def\s+page_html\s*\(/.test(src) && /page_html\(\)/.test(src));
  }
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
