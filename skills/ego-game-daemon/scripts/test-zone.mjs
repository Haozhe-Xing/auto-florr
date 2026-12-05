// 区域地图离线回归（不调模型，模型命名由 daemon 在线验）。
//
// 覆盖四件事：
//   ① **几何**（本次修复的核心回归）：局内帧必须选"大候选"、标题页帧必须选"小候选"；
//      ⚠️ 这一条以前**完全没有**，而线上瞎掉正是因为它 —— 见下面"夹具事故"。
//   ② 像素签名（zoneProbe / inkMask / sigSim）：同名字跨背景 IoU 高、跨名字 IoU 低、无名字帧 null；
//   ③ 追踪器（zoneTracker）："变没变"的节流逻辑 + 匿名兜底 + **跨布局也能比**；
//   ④ 账本（zoneLedger）：按区域累计停留/升级/死亡、跨轮 load。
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

// ── ⑥ 源码契约：名称框只能来自 zoneBoxes（不许再写死一个通用常数）──
console.log("⑥ zone.mjs 源码契约");
const zsrc = readFileSync(`${ROOT}/ego-game-daemon/scripts/zone.mjs`, "utf8");
ok(/export function zoneBoxes/.test(zsrc), "导出 zoneBoxes（几何的唯一来源）");
ok((zsrc.match(/panelSides/g) || []).length >= 2, "面板边长是**一组候选**（不是单个常数）");
ok(!/NAME_BOX\s*=/.test(zsrc), "不再导出单个写死的 NAME_BOX（旧写法只对标题页有效）");
ok(!/MINIMAP_BOX\s*=/.test(zsrc), "不再导出单个写死的 MINIMAP_BOX（同上）");
ok(!/inkThreshold/.test(zsrc), "不再有框内自适应阈值（名字的底随地图变，绝对判据才稳）");

console.log(`\n通过 ${pass} / 失败 ${fail}`);
if (failed.length) { console.log("失败项：\n - " + failed.join("\n - ")); process.exit(1); }
