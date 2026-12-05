// 区域地图离线回归（不调模型，模型命名由 daemon 在线验）。
//
// 覆盖七件事：
//   ① **几何**（2026-09-25 那次修复的核心回归）：局内帧必须选"大候选"、标题页帧必须选"小候选"；
//      ⚠️ 这一条以前**完全没有**，而线上瞎掉正是因为它 —— 见下面"夹具事故"。
//   ② 像素签名（zoneProbe / inkMask / sigSim）：同名字跨背景 IoU 高、跨名字 IoU 低、无名字帧 null；
//   ③ 追踪器（zoneTracker）："变没变"的节流逻辑 + 匿名兜底 + **跨布局也能比**；
//   ④ 账本（zoneLedger）：按区域累计停留/升级/死亡、跨轮 load。
//   ⑤ daemon 集成契约：事件名、readZone 的 try/catch、summary 字段，以及
//      ★ "先识别器后模型"的**调用顺序**（顺序写反 = 退回那个 82% 答 null 的状态）。
//   ⑥ zone.mjs 源码契约：几何只有一个来源（zoneBoxes）、没有单个写死的框、
//      ★ 送检框必须是 zoneProbe 的原框（多外扩一点就把好帧读坏）。
//   ⑦ **区域名识别器**（2026-09-26 新增，本测试的第二个重点）：多尺度投票的采信规则
//      （2 票 + 领先 + 不许平票 + 单票不采信）+ 六张真帧逐个跑通真识别器。
//      为什么必须进闸门：区域名这条链修好的全部依据就是"印在屏幕上的字，识别器读得出来"。
//      ⚠️ 识别器没编时第 ⑦ 节的**真帧那一段**会自己跳过（不算失败）—— 所以别把它当成
//         "识别器可用"的证据；`zone_ocr_miss` 事件和 summary 的 `zoneOcr.err` 才是。
//
// ── 🔴 夹具事故（2026-09-25 复盘，别再犯）──
//   本测试原来用的三张"真帧"夹具**全是标题页**（其中一张还压了灰遮罩），而旧代码里的
//   MINIMAP_BOX/NAME_BOX 量的恰好就是标题页那套几何 —— 于是测试全绿，线上却常年
//   `zone_named {name:null, ok:false}`：局内小地图面板比标题页大 3 倍，旧名字框整个落在
//   迷宫线里，模型每次都诚实地回 null。
//   → 现在夹具**两种布局都有**（`in-game/` 前缀那三张是局内），而且下面有一条断言
//     **强制检查夹具集合里两种布局都存在**，防止将来有人只留一种。
//
// 夹具（`fixtures/zone/`）：
//   · 1789798769982-d60 / 1789804054661-d2 = 标题页「训练场」（同名字，IoU≈0.99）
//   · 1789591464833-d189                  = 标题页「训练场」+ 整屏灰遮罩（字被压暗，掩码明显不同）
//   · 1790250576015-d26                   = 局内「花园」/ 草地底
//   · 1790254662047-d97                   = 局内「花园」/ 泥地底（**旧判据在这里会塌**）
//   · 1790303408202-d176                  = 局内「花园」/ 灰遮罩底（死亡页）
//   · 1789301221265-d0                    = 1920×852 另一分辨率、没有区域名 → 必须 null
// ⚠️ 新增局内夹具时注意：不要靠"文件名看着像局内"来判断 —— 下面那条
//    「夹具集合里两种布局都存在」的断言才是真正的守门员。

import { readFileSync } from "node:fs";
const ROOT = process.env.HOME + "/.workbuddy/skills";
const px = await import(`${ROOT}/ego-browser-core/scripts/pixels.mjs`);
const Z = await import(`${ROOT}/ego-game-daemon/scripts/zone.mjs`);
const O = await import(`${ROOT}/ego-game-daemon/scripts/ocr.mjs`);   // 认区域名用的识别器（§⑦）

const D = `${ROOT}/ego-game-daemon/fixtures/zone/`;
const load = (f) => px.decodePng(readFileSync(D + f + ".png"));

const T1 = load("1789798769982-d60");    // 标题页 训练场
const T2 = load("1789804054661-d2");     // 标题页 训练场（另一时刻）
const TD = load("1789591464833-d189");   // 标题页 训练场 + 灰遮罩
const G1 = load("1790250576015-d26");    // 局内 花园 / 草地
const G2 = load("1790254662047-d97");    // 局内 花园 / 泥地
const G3 = load("1790303408202-d176");   // 局内 花园 / 灰遮罩
const NO = load("1789301221265-d0");     // 无区域名（1920×852）

let pass = 0, fail = 0, failed = [];
const ok = (cond, m) => { if (cond) { pass++; } else { fail++; failed.push(m); console.log("  ✗ " + m); } };

// ── ① 几何：两套布局必须各选各的候选 ──
console.log("① 几何（两套布局）");
const pT1 = Z.zoneProbe(T1), pT2 = Z.zoneProbe(T2), pG1 = Z.zoneProbe(G1), pG2 = Z.zoneProbe(G2), pG3 = Z.zoneProbe(G3);
const pTD = Z.zoneProbe(TD);      // 灰遮罩那张也要探得到（否则"换了但没换"也测不出来）
const pNO = Z.zoneProbe(NO);
ok(!!pG1 && pG1.side === 298, "局内帧选到「大候选」（side=298）");
ok(!!pG1 && pG1.box[1] === 320, `局内名字框的 y 在面板下方（实测 320，得到 ${pG1 && pG1.box[1]}）`);
ok(pG1 && pG1.box[0] === 1706 && pG1.box[2] === 1774, "局内名字框横向覆盖面板中轴（[1706,1774]）");
ok(!!pT1 && pT1.side === 99, "标题页帧选到「小候选」（side=99）");
ok(!!pT1 && pT1.box[1] === 121, `标题页名字框的 y 在面板下方（实测 121，得到 ${pT1 && pT1.box[1]}`);
ok(pNO === null, "没有区域名的帧（1920×852）→ zoneProbe 返回 null");
ok(Z.zoneSignature(NO) === null, "同上，zoneSignature 也返回 null");
// 两个候选的**名字框尺寸必须一致** —— 这是"跨布局能比 IoU"的前提
const [bx0, bx1] = Z.zoneBoxes(G1);
ok(bx0.name[2] - bx0.name[0] === bx1.name[2] - bx1.name[0]
  && bx0.name[3] - bx0.name[1] === bx1.name[3] - bx1.name[1],
  "两个候选的名字框尺寸相同（跨布局的掩码才能逐格比）");
ok(bx0.name[2] - bx0.name[0] === 68 && bx0.name[3] - bx0.name[1] === 15,
  `名字框实测尺寸 68×15 @1910×842（得到 ${bx0.name[2] - bx0.name[0]}×${bx0.name[3] - bx0.name[1]}）`);
// 夹具集合本身必须两种布局都有（防止"只留一种布局的夹具"重演）
const kinds = [Z.zoneProbe(T1), Z.zoneProbe(G1)].map((p) => (p ? p.side : null));
ok(kinds.includes(298) && kinds.includes(99), "夹具集合里局内帧与标题页帧都存在（两种布局都覆盖）");

// ── ② 像素签名 ──
console.log("② 像素签名");
ok(Z.sigSim(pG1.sig, pG1.sig) === 1, "自身 IoU = 1");
ok(Z.sigSim(pG1.sig, pG2.sig) >= 0.92, `同名字跨背景 IoU ≥ 0.92（草地 vs 泥地，实测 ${Z.sigSim(pG1.sig, pG2.sig).toFixed(3)}）`);
ok(Z.sigSim(pG1.sig, pG3.sig) >= 0.92, `同名字跨背景 IoU ≥ 0.92（草地 vs 灰底，实测 ${Z.sigSim(pG1.sig, pG3.sig).toFixed(3)}）`);
ok(Z.sigSim(pG2.sig, pG3.sig) >= 0.92, `同名字跨背景 IoU ≥ 0.92（泥地 vs 灰底，实测 ${Z.sigSim(pG2.sig, pG3.sig).toFixed(3)}）`);
ok(Z.sigSim(pT1.sig, pT2.sig) >= 0.92, `标题页同名字 IoU ≥ 0.92（实测 ${Z.sigSim(pT1.sig, pT2.sig).toFixed(3)}）`);
// 跨名字的 IoU 实测 0.234~0.617（最差的一对是"灰遮罩压暗的花园" vs "标题页训练场"），
// 所以上界取 0.7 —— 离同名字的 0.92 还有一倍余量，但**别调到 0.9 附近**，那会开始误合并。
const cross = [Z.sigSim(pG1.sig, pT1.sig), Z.sigSim(pG1.sig, pT2.sig), Z.sigSim(pG2.sig, pT2.sig), Z.sigSim(pG3.sig, pT1.sig)];
ok(cross.every((v) => v <= 0.7), `跨名字（花园 vs 训练场）IoU ≤ 0.7（实测 ${cross.map((v) => v.toFixed(3)).join("/")}）`);
// 墨迹占比必须落在模块自己声明的区间里
const ratios = [pT1, pT2, pTD, pG1, pG2, pG3].map((p) => p.ratio);
ok(ratios.every((r) => r >= Z.INK_RATIO_MIN && r <= Z.INK_RATIO_MAX),
  `各帧墨迹占比都落在 [${Z.INK_RATIO_MIN},${Z.INK_RATIO_MAX}]（实测 ${ratios.map((r) => r.toFixed(3)).join("/")}）`);
ok(Z.INK_LUM_MIN >= 150, "墨迹判据取的是「白色字身」（lum 下限 ≥150，不是深描边那一路）");
// 选错的候选必须被占比闸拦掉（这是"两个候选"能work的全部依据）
const bad = Z.zoneBoxes(G1)[1];
ok(Z.inkMask(G1, bad.name) === null, "局内帧上「小候选」被占比闸拦掉（它落在小地图迷宫黑白块里）");

// ── ③ 追踪器 ──
console.log("③ zoneTracker");
const tr = Z.zoneTracker({ sameMin: 0.92 });
const r1 = tr.push(G1);
ok(r1.sig && !r1.same, "首帧判定为「变了」（该去问模型）");
tr.settle(r1.sig, "花园");
ok(tr.current === "花园", "settle 后 current 记下名字");
ok(tr.push(G2).same && tr.push(G2).id === "花园", "同区域换背景仍复用旧名字（不调模型）");
ok(!tr.push(T1).same, "★ 从局内换到标题页 → 判「变了」（跨布局也能比出不同）");
tr.settle(Z.zoneProbe(T1).sig, "训练场");
ok(tr.current === "训练场", "settle 后 current 变成「训练场」");
ok(tr.push(T2).same && tr.push(T2).id === "训练场", "标题页同区域复用旧名字");
const rt = tr.push(TD);
ok(!rt.same, "被灰遮罩压暗的同一区域 → 判「变了」（宁可多问一次，不会记错账）");
tr.settle(rt.sig, null);          // 模型读不出
ok(/^区域#\d+$/.test(tr.current), "模型读不出时走匿名兜底 区域#N");
ok(tr.push(TD).same && /^区域#\d+$/.test(tr.push(TD).id), "同匿名区域也复用（不重复问）");
tr.invalidate();
ok(!tr.push(G1).same, "invalidate() 后强制「变了」（周期复核用）");
const rn = Z.zoneTracker().push(NO);
ok(rn.sig === null && rn.why === "no_name_row", "没有区域名的帧 → sig=null 且 why=no_name_row（主流程跳过）");

// ── ④ 账本：累计 + 跨轮 ──
console.log("④ zoneLedger");
const L = Z.zoneLedger();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
ok(L.tick("花园") && L.current === "花园", "进入「花园」");
ok(L.tick("花园") === null, "同一区域再 tick 不算换区域");
await sleep(20);                              // 让花园真的停留一会儿
ok(L.tick("沙漠") !== null, "换到「沙漠」返回 {from,to}");
ok(L.tick("沙漠") === null, "「沙漠」停留期间不重复计 visits");
L.bump("levelUps", "花园");
L.bump("deaths", "沙漠");
L.bump("deaths", "沙漠");
const rows = L.export();
const garden = rows.find((r) => r.name === "花园");
const desert = rows.find((r) => r.name === "沙漠");
ok(garden.visits === 1, "花园 visits=1");
ok(garden.levelUps === 1, "花园升级计 1");
ok(desert.visits === 1 && desert.deaths === 2, "沙漠 visits=1、死亡计 2");
ok(Array.isArray(rows) && rows.every((r) => typeof r.ms === "number" && r.ms >= 0), "export 各区域带 ms（≥0）");
ok(rows[0].name === "花园" && rows[0].ms >= 15, "export 按停留时长降序（花园停留更久）");
const L2 = Z.zoneLedger();
L2.load(rows);
ok(L2.export().find((r) => r.name === "花园").visits === 1, "load 后承接上一轮累计");
L2.bump("levelUps", "花园");
ok(L2.export().find((r) => r.name === "花园").levelUps === 2, "load 后本续加累计");

// ── ⑤ 源码契约：daemon 里这些钩子必须还在 ──
console.log("⑤ daemon 集成契约");
const daemon = readFileSync(`${ROOT}/ego-game-daemon/scripts/daemon.mjs`, "utf8");
ok(daemon.includes("event: \"zone_enter\""), "daemon 发 zone_enter 事件");
ok(daemon.includes("event: \"zone_named\""), "daemon 发 zone_named 事件");
ok(daemon.includes("event: \"zone_summary\""), "daemon 发 zone_summary 事件");
ok(/const readZone = async/.test(daemon), "daemon 定义 readZone");
ok(/await readZone\(\)/.test(daemon), "daemon 主循环调用 readZone");
ok(/try\s*\{\s*await readZone\(\)/.test(daemon), "readZone 调用被 try/catch 兜住（坏掉不拖垮主循环）");
ok(/zones: zoneRows/.test(daemon), "summary 带 zones 字段");
// ★ 2026-09-26：命名改「识别器优先、模型兜底」——**顺序本身就是规格**，所以断言的是顺序。
//   写反了不会报任何错（事件照样发、账照样记），只会让每一次读数都去问一遍模型：
//   正是改动前那个 `zone_named ok:false 占 82%` 的状态。所以这条必须钉。
const iRd = daemon.indexOf("zoneMod.readZoneName(");
const iNz = daemon.indexOf("zoneMod.nameZone(");
ok(iRd > 0 && iNz > iRd, "daemon 先调 readZoneName（识别器）、后调 nameZone（模型兜底）");
ok(/event: "zone_ocr_miss"/.test(daemon), "识别器读不出时留痕（zone_ocr_miss），不是静默退化");
ok(/src: "ocr"/.test(daemon) && /src: "model"/.test(daemon), "zone_named 事件带 src（名字是谁给的，事后可查）");
ok(/zoneOcr: \{ tried: zoneOcrTried/.test(daemon), "summary 带 zoneOcr 对账表（tried/ok/miss/err）");
ok(/let zoneOcrTried[\s\S]{0,90}zoneOcrErrors = 0;/.test(daemon),
  "四个区域计数器都在同一行拿到了声明（漂了 = 局内每步抛 ReferenceError）");

// ── ⑥ 源码契约：名称框只能来自 zoneBoxes（不许再写死一个通用常数）──
console.log("⑥ zone.mjs 源码契约");
const zsrc = readFileSync(`${ROOT}/ego-game-daemon/scripts/zone.mjs`, "utf8");
ok(/export function zoneBoxes/.test(zsrc), "导出 zoneBoxes（几何的唯一来源）");
ok((zsrc.match(/panelSides/g) || []).length >= 2, "面板边长是**一组候选**（不是单个常数）");
ok(!/NAME_BOX\s*=/.test(zsrc), "不再导出单个写死的 NAME_BOX（旧写法只对标题页有效）");
ok(!/MINIMAP_BOX\s*=/.test(zsrc), "不再导出单个写死的 MINIMAP_BOX（同上）");
ok(!/inkThreshold/.test(zsrc), "不再有框内自适应阈值（名字的底随地图变，绝对判据才稳）");
// ★ 2026-09-26 加：送检框必须就是 zoneProbe 的原框，中间**不许有任何换算/外扩**。
//   实测这一条是"好帧被读坏"的唯一原因：`readBoxesText` 内部已经按 6% 外扩到 76×17（刚好），
//   外面再自己加一点就过头 —— 「花园」变光秃秃一个「花」、灰遮罩那张直接空白、+6 时「训练场」变「训练坳」。
ok(/readBoxesText\(img, \[\{ id: "zn", box: p\.box \}\]/.test(zsrc),
  "送检框就是 zoneProbe 的原框（没有中间换算；外扩就是把好帧读坏的元凶）");

// ── ⑦ 区域名识别器：命名改「识别器优先、模型兜底」（2026-09-26）──
//
// 这一节钉的是新加的那条链：`zoneProbe` 探名字行 → 识别器多尺度读 → 多尺度投票。
// 为什么它必须进闸门：区域名 82% 失败的全部修法都建立在一句话上 ——
// **印在屏幕上的字，专用识别器读得出来**。哪天换倍率/有人给送检框加个外扩，第一个红的就是真帧那段。
console.log("⑦ 区域名识别器");
ok(Z.ZONE_NAME_MIN_VOTES === 2, "采信门槛 = 2 票");
const V = Z.voteZoneName;
ok(V([]).name === null && V([]).why === "no_read", "没有读数 → null（no_read）");
ok(V([{ text: null, conf: 0 }]).why === "no_read", "全是空读数 → null（no_read）");
// ★ 不给单票开后门 —— 与卡组认名**刻意不同**：卡名读岔只是"这格没名字"，区域名读岔会把账记歪
//    （停留/升级/死亡全挂到一个不存在的区域上），而拒绝单票的代价只是"退回模型"= 旧行为。
ok(V([{ text: "花园", conf: 1, scale: 3 }]).name === null, "★ 单票不采信 —— 即使 conf=1.00");
ok(V([{ text: "花园", conf: 1, scale: 3 }]).why === "weak_vote", "单票 → weak_vote（交给模型兜底）");
ok(V([{ text: "花园", conf: 1, scale: 3 }, { text: "花园", conf: 0.3, scale: 4 }]).name === "花园",
  "两票一致 → 采信（conf 只看最高值，不当阈值用）");
// 平票 = 自相矛盾 → 绝不"按字典序硬挑一个"
const tie = V([{ text: "花园", conf: 1, scale: 3 }, { text: "化区", conf: 1, scale: 4 }]);
ok(tie.name === null && tie.why === "weak_vote", "★ 平票 → null（不自相矛盾地硬挑一个）");
// 洗：区域名不含数字，带数字的读数几乎都是识别器把旁边的 UI 蹭进来了（这跟卡名不同，卡名不能洗）
ok(V([{ text: "花园3", conf: 1, scale: 3 }, { text: "花园", conf: 1, scale: 4 }]).votes.length === 1,
  "带数字的读数被洗掉、不进票池");
const win21 = V([
  { text: "花园", conf: 1, scale: 3 }, { text: "花园", conf: 1, scale: 4 },
  { text: "花|", conf: 0.5, scale: 5 },
]);
ok(win21.name === "花园" && win21.agree === 2, "2:1 领先 → 采信多数那个（少数派进 votes 供审计）");
ok(JSON.stringify(win21.votes) === JSON.stringify([["花园", 2], ["花|", 1]]), "votes 按票数降序，审计能直接看");
// 送检框（几何层，**不依赖识别器**）：不能自己外扩 —— 这条在任何机器上都跑
{
  const rn = Z.readZoneName(G1);
  ok(!!rn.box && rn.box.join() === pG1.box.join(), "readZoneName 报出来的送检框 = zoneProbe 的原框");
}
// ★ 真帧（识别器没编就跳过这一段，不算失败；其余断言照样守着）
if (!O.ocrAvailable()) {
  console.log("  ⏭ 识别器不可用（~/.workbuddy/bin/ocr-text 没编）→ 跳过真帧那一段");
} else {
  // 六张**有名字**的真帧：两套布局、三种底（草地/泥地/灰遮罩）。真值由 8 倍放大肉眼核过。
  const FRAMES = [
    [T1, "1789798769982-d60", "训练场", 99],
    [T2, "1789804054661-d2", "训练场", 99],
    [TD, "1789591464833-d189", "训练场", 99],   // 整屏灰遮罩：字被压暗，识别器照样读得出
    [G1, "1790250576015-d26", "花园", 298],
    [G2, "1790254662047-d97", "花园", 298],      // 泥地底（旧判据在这里会塌）
    [G3, "1790303408202-d176", "花园", 298],     // 死亡页灰遮罩
  ];
  for (const [img, f, truth, side] of FRAMES) {
    const p = Z.zoneProbe(img);
    const r = Z.readZoneName(img);
    const got = r.name == null ? `null（${r.why}）` : r.name;
    ok(!!p && p.side === side, `${f}：先探到名字行（${side} 这一套布局）`);
    ok(r.name === truth, `${f}：识别器读出「${truth}」，得到 ${got} —— 逐倍率 ${(r.reads || []).join(" ")}`);
    ok(!!r.box && !!p && r.box.join() === p.box.join(), `${f}：送检框 = 原框，没有自己外扩`);
  }
  // 反证：这张真帧**没有**区域名 → 必须如实说 null，不许硬猜出一个区域
  const rNo = Z.readZoneName(NO);
  ok(rNo.name === null && rNo.why === "no_name_row", "没有区域名的帧（1920×852）→ null（no_name_row），不硬猜");
}

console.log(`\n通过 ${pass} / 失败 ${fail}`);
if (failed.length) { console.log("失败项：\n - " + failed.join("\n - ")); process.exit(1); }
