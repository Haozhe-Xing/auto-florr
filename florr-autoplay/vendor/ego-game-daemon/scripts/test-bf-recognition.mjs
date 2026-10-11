// ego-game-daemon / test-bf-recognition.mjs
//
// 2026-10-04：「识别故障就使用 betterflorr 直接读取游戏数据」两条修复的回归测试。
//
// 背景：betterflorr 现在能直读画布上的等级（run.bf.level，可靠的「29」），但 daemon 之前
// 只把它的读数 emit 到日志、从没回灌 run.lastLevel —— 于是 HUD 像素 OCR + VLM 的误读
// （29↔"38级"、8→3 的 28→23）残留在等级记账里，还让 VLM 把平凡怪报成 0.7+ 危险触发永久后撤。
//
// 本套件钉死两件事：
//   ① 等级权威：betterflorr 直读等级作为 ocr 源喂给 mon.pickLevelRead，且即便基线被误读带高
//      （prevLevel=38），betterflorr 持续报真值 29 也能经 classifyLevelRead 的「强制往下对齐」
//      出口自愈（repeats >= LEVEL_RESYNC_REPEATS）。
//   ② 危险闸门：bot 在某区 overleveled（等级超过该区攻击上限，怪是平凡怪）时，VLM 报的高 danger
//      被 zones.isOverleveledForZone 判定为误读、压为 0，不触发强制后撤；适配/未解锁区或
//      betterflorr 还读不到等级时，保持原行为（该撤就撤）。
//
// 危险闸门用与 daemon.mjs 逐字对齐的纯镜像（decideHazard）跑，任何一条断言挂了 = 闸门退化。
//
// 跑法：node test-bf-recognition.mjs（纯 Node，无模型、无浏览器）

import { isOverleveledForZone, isConcreteZone } from "./zones.mjs";
import {
  pickLevelRead, classifyLevelRead,
  LEVEL_RESYNC_REPEATS, LEVEL_RESYNC_MAX,
} from "./monitor.mjs";

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? "  " + extra : ""}`); }
}

// ──────────────────────────────────────────────────────────── ① zones.isOverleveledForZone
console.log("\n== ① betterflorr 数据闸门：isOverleveledForZone ==");

check("① 29 级在花园 = overleveled（攻击上限 14）→ true",
  isOverleveledForZone(29, "花园") === true);
check("① 10 级在花园 = fit → false",
  isOverleveledForZone(10, "花园") === false);
check("① 27 级在沙漠 = fit（上限 29）→ false",
  isOverleveledForZone(27, "沙漠") === false);
check("① 35 级在沙漠 = overleveled（>29）→ true",
  isOverleveledForZone(35, "沙漠") === true);
check("① 5 级在蚂蚁地狱 = locked → false（不是 overleveled）",
  isOverleveledForZone(5, "蚂蚁地狱") === false);
check("① 等级缺失 → false（不抑制，保持原行为）",
  isOverleveledForZone(null, "花园") === false);
check("① 区域缺失 → false",
  isOverleveledForZone(29, null) === false);
check("① 认不出的区域（水晶室）→ false（不误压）",
  isOverleveledForZone(29, "水晶室") === false);
check("① 英文/OCR 变体归一：Garden/Jardim → garden → 29 级 overleveled",
  isOverleveledForZone(29, "Garden") === true && isOverleveledForZone(29, "Jardim") === true);

// ──────────────────────────────────────────────────────────── ② 等级权威：override + 自愈
console.log("\n== ② betterflorr 等级直读作为 ocr 源 + 基线自愈 ==");

// 把 betterflorr 的真值 29 当作 ocr 源，模型误读 38：pickLevelRead 必须采信 29（src:"ocr"）
{
  const p = pickLevelRead({ ocr: 29, model: 38, closed: 1, from: 38 });
  check("② 注入 betterflorr=29 后 pickLevelRead 采信 ocr 源（src:'ocr'）",
    p.level === 29 && p.src === "ocr", JSON.stringify(p));
  check("② 模型误读 38 被压住、不污染结果", p.level !== 38);
}

// 退化等价：没有 betterflorr 时，行为与本改动前一致（无 ocr 就用 model）
{
  const p = pickLevelRead({ ocr: null, model: 38, closed: 0, from: null });
  check("② 无 betterflorr（ocr=null）→ 退回 model（退化等价）",
    p.level === 38 && p.src === "model", JSON.stringify(p));
}

// 自愈：基线被误读带高（prevLevel=38），betterflorr 持续报真值 29。
// 单次 seen<from 会先被拒，但同一值连续出现 LEVEL_RESYNC_REPEATS 次后，
// classifyLevelRead 的「位数不变 + 连续」出口强制往下对齐（forced:true, down:true）。
{
  const from = 38, seen = 29;
  const first = classifyLevelRead({ from, seen, src: "ocr", repeats: 1 });
  check("② 基线偏高、首次读到真值 29 → 先拒（reject，不乱改基线）",
    first.action === "reject", JSON.stringify(first));
  const healed = classifyLevelRead({ from, seen, src: "ocr", repeats: LEVEL_RESYNC_REPEATS });
  check("② 真值连续出现达到阈值 → 强制往下对齐（resync / down / forced）",
    healed.action === "resync" && healed.down === true && healed.forced === true,
    JSON.stringify(healed));
  check("② 自愈阈值常数存在且 >=1", Number.isInteger(LEVEL_RESYNC_REPEATS) && LEVEL_RESYNC_REPEATS >= 1);
  check("② 跳幅上限常数存在（>0，区分漏读与误读）",
    Number.isInteger(LEVEL_RESYNC_MAX) && LEVEL_RESYNC_MAX > 0, String(LEVEL_RESYNC_MAX));
}

// ──────────────────────────────────────────────────────────── ③ 危险闸门：与 daemon 逐字对齐的镜像
console.log("\n== ③ 危险闸门 decideHazard（镜像 daemon.mjs）==");

// 与 daemon.mjs 2026-10-04 改动逐字对齐，仅用真实 zones.isOverleveledForZone。
// 返回 { dangerNow, triggersRetreat, suppressed }。
function decideHazard({ dangerRaw, bfLv, zoneRaw, screen = "ingame", hazardDanger = 0.7 }) {
  let dangerNow = dangerRaw;
  if (bfLv != null && zoneRaw != null && screen === "ingame" && dangerRaw >= hazardDanger) {
    if (isOverleveledForZone(bfLv, zoneRaw)) dangerNow = 0;
  }
  const triggersRetreat = screen === "ingame" && dangerNow >= hazardDanger;
  const suppressed = dangerNow === 0 && dangerRaw >= hazardDanger;
  return { dangerNow, triggersRetreat, suppressed };
}

{
  // overleveled 区：再高的 VLM danger 也压成 0，不触发后撤
  const r = decideHazard({ dangerRaw: 0.8, bfLv: 29, zoneRaw: "花园" });
  check("③ overleveled 区：VLM 0.8 危险被压为 0（suppressed）",
    r.suppressed && r.dangerNow === 0, JSON.stringify(r));
  check("③ overleveled 区：不触发强制后撤", r.triggersRetreat === false);

  // 适配区：高 danger 仍按原逻辑触发后撤（真有威胁时不误压）
  const r2 = decideHazard({ dangerRaw: 0.8, bfLv: 27, zoneRaw: "沙漠" });
  check("③ 适配区（沙漠 27 级）：不抑制，触发后撤",
    r2.suppressed === false && r2.triggersRetreat === true && r2.dangerNow === 0.8,
    JSON.stringify(r2));

  // betterflorr 还没读到等级（启动头几帧）：保持原行为，该撤就撤
  const r3 = decideHazard({ dangerRaw: 0.8, bfLv: null, zoneRaw: "花园" });
  check("③ 无 betterflorr 读数：不抑制，保持原行为（触发后撤）",
    r3.suppressed === false && r3.triggersRetreat === true);

  // 低于阈值：本来就不触发，overleveled 与否无关
  const r4 = decideHazard({ dangerRaw: 0.3, bfLv: 29, zoneRaw: "花园" });
  check("③ 低 danger（0.3 < 0.7）：不触发、不抑制",
    r4.triggersRetreat === false && r4.suppressed === false && r4.dangerNow === 0.3);

  // 非 ingame 画面：danger 不进闸门（与 daemon 一致）
  const r5 = decideHazard({ dangerRaw: 0.8, bfLv: 29, zoneRaw: "花园", screen: "menu" });
  check("⑤ 非 ingame 画面：overleveled 也不触发后撤（lastDanger 逻辑一致）",
    r5.triggersRetreat === false && r5.dangerNow === 0.8);
}

// ──────────────────────────────────────────────────────────── ④ 区域粘性：OCR 失败兜底不污染 zoneCurrent
console.log("\n== ④ 区域粘性（isConcreteZone + 不抖动兜底）==");

// ④-a：isConcreteZone 判定
check("④ 具体区域（花园）→ true", isConcreteZone("花园") === true);
check("④ 具体区域（沙漠）→ true", isConcreteZone("沙漠") === true);
check("④ 匿名记账名（区域#1）→ false（OCR 失败兜底）",
  isConcreteZone("区域#1") === false);
check("④ 匿名记账名（区域#N）→ false", isConcreteZone("区域#12") === false);
check("④ null → false", isConcreteZone(null) === false);
check("④ 认不出的名字（水晶室）→ false（不污染）", isConcreteZone("水晶室") === false);

// ④-b：与 daemon.mjs 2026-10-04 改动逐字对齐的「推进 zoneCurrent」规则。
//   具体区域名 → zoneCurrent = name；匿名兜底 → 保持上一次的具体区域（sticky）。
function advanceZone(cur, name) {
  return isConcreteZone(name) ? name : cur;
}

// 模拟真实一局的区域识别序列：开局先读不出（区域#1），认出花园，之后反复 OCR 失败抖动
// 到 区域#2/#3/#4（识别器约一半帧读不出名字），中间偶尔又认出一次花园。
{
  const seq = ["区域#1", "花园", "区域#2", "区域#3", "花园", "区域#4", "区域#5"];
  let zoneCurrent = null;
  for (const n of seq) zoneCurrent = advanceZone(zoneCurrent, n);
  check("④ 抖动序列后 zoneCurrent 停在具体区域（花园）而非被兜底覆盖",
    zoneCurrent === "花园", `zoneCurrent=${zoneCurrent}`);

  // ④-c：抖动期间若按「每次都用 moved.to（含兜底）」的旧逻辑，zoneCurrent 会停在 区域#5
  //   → 闸门 isOverleveled=false → 平凡怪 danger 不抑制。新逻辑 sticky 后闸门生效。
  const oldLogic = ["区域#1", "花园", "区域#2", "区域#3", "花园", "区域#4", "区域#5"].pop();
  check("④ 旧逻辑（直接用兜底）会停在 区域#5 → 闸门失效（反例，确认修了）",
    isConcreteZone(oldLogic) === false);

  // ④-d：sticky 后，即便当前帧是兜底，闸门仍能正确压制花园的平凡怪危险
  const gate = decideHazard({ dangerRaw: 0.9, bfLv: 29, zoneRaw: zoneCurrent });
  check("④ sticky 后花园平凡怪（0.9 危险）被压制（suppressed）",
    gate.suppressed && gate.dangerNow === 0, JSON.stringify(gate));
  check("④ sticky 后花园平凡怪不触发强制后撤", gate.triggersRetreat === false);
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
