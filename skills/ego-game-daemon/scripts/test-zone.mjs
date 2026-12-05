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
//   · 1790148323753-d66                   = **葡语界面** `Jardim`（识别器 4/4、conf 全 1.00）
//   · 1790477864429-d5                    = ★ **当代（2026-09-26 起）UI 的局内帧**「花园」
// ⚠️ 新增局内夹具时注意：不要靠"文件名看着像局内"来判断 —— 下面那条
//    「夹具集合里两种布局都存在」的断言才是真正的守门员。
//
// 🔴 上面那三张"局内"帧（d26 / d97 / d176）其实是**旧 UI**（局内大面板 298px）；
//    2026-09-26 起局内也换成 99px 小面板了，而这三张**测试照样全绿** ——
//    也就是说测试把"局内 = 大面板"这条**已经过期**的认知保护了下来（详见 zone.mjs 文件头）。
//    所以 2026-09-26 补了 d5 这张**当代局内帧**，几何断言从此**同时钉两代 UI**：
//    少了它，下一次 UI 换代仍旧没人会发现。
// 🔴 d66 那张的来历值得记住：它是**独立验证在线上真失败样本里挑出来的**，不是我自己挑的。
//    它一上来就把我给"拉丁名"写的那把尺子证伪了（`cleanOcrText` 上限 5 字 → `Jardim` 被整条吃掉），
//    还给出了另外两条误读样本（`ala do Crist` / `一Jardim`）。**自己挑的夹具挑不出自己的盲点。**

import { readFileSync } from "node:fs";
const __SKILLS_SELF = decodeURIComponent(new URL("../..", import.meta.url).pathname.replace(/\/$/, ""));   // 技能目录：相对自身定位，不再拼 ~/.workbuddy/skills
const ROOT = __SKILLS_SELF;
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
const G3 = load("1790303408202-d176");   // 局内 花园 / 灰遮罩（**旧 UI** 大面板 298）
const G4 = load("1790477864429-d5");     // ★ 局内 花园 / **当代 UI**（小面板 99，2026-09-26 起）
const NO = load("1789301221265-d0");     // 无区域名（1920×852）
const LD = load("1790148323753-d66");    // 葡语界面 Jardim（独立验证从线上真失败样本里挑的）

let pass = 0, fail = 0, failed = [];
const ok = (cond, m) => { if (cond) { pass++; } else { fail++; failed.push(m); console.log("  ✗ " + m); } };

// ── ① 几何：两套布局必须各选各的候选 ──
console.log("① 几何（两套布局）");
const pT1 = Z.zoneProbe(T1), pT2 = Z.zoneProbe(T2), pG1 = Z.zoneProbe(G1), pG2 = Z.zoneProbe(G2), pG3 = Z.zoneProbe(G3);
const pG4 = Z.zoneProbe(G4);      // ★ 当代 UI 的局内帧（下面那组断言是 2026-09-26 补的）
const pTD = Z.zoneProbe(TD);      // 灰遮罩那张也要探得到（否则"换了但没换"也测不出来）
const pNO = Z.zoneProbe(NO);
ok(!!pG1 && pG1.side === 298, "旧 UI 的局内帧选到「大候选」（side=298）");
ok(!!pG1 && pG1.box[1] === 320, `旧 UI 局内名字框的 y 在面板下方（实测 320，得到 ${pG1 && pG1.box[1]}）`);
ok(pG1 && pG1.box[0] === 1706 && pG1.box[2] === 1774, "旧 UI 局内名字框横向覆盖面板中轴（[1706,1774]）");
// ★★ 当代 UI（2026-09-26 起）：**局内也变成小面板** —— 这三句是这次"UI 换代"唯一的守门员。
//    少了它们，"局内 = 大面板"这条过期认知会被旧夹具一路保护下去（见文件头）。
ok(!!pG4 && pG4.side === 99, `★ 当代 UI 的局内帧选到「小候选」（side=99，得到 ${pG4 && pG4.side}）`);
ok(!!pG4 && pG4.box.join() === "1806,121,1874,136",
  `★ 当代局内名字框 = [1806,121,1874,136]（得到 ${pG4 && pG4.box.join()}）`);
ok(!!Z.inkMask(G4, Z.zoneBoxes(G4)[0].name) === false,
  "★ 当代局内帧上，旧的大候选名字行**没有墨迹**（所以它不会误选 —— 0/40 实测的证据）");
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
const kinds = [Z.zoneProbe(T1), Z.zoneProbe(G1), Z.zoneProbe(G4)].map((p) => (p ? p.side : null));
ok(kinds.includes(298) && kinds.includes(99),
  "夹具集合里**两代 UI 的局内帧**与标题页帧都存在（旧 298 / 当代 99 / 标题页 99 全覆盖）");

// ── ② 像素签名 ──
console.log("② 像素签名");
ok(Z.sigSim(pG1.sig, pG1.sig) === 1, "自身 IoU = 1");
ok(Z.sigSim(pG1.sig, pG2.sig) >= 0.92, `同名字跨背景 IoU ≥ 0.92（草地 vs 泥地，实测 ${Z.sigSim(pG1.sig, pG2.sig).toFixed(3)}）`);
ok(Z.sigSim(pG1.sig, pG3.sig) >= 0.92, `同名字跨背景 IoU ≥ 0.92（草地 vs 灰底，实测 ${Z.sigSim(pG1.sig, pG3.sig).toFixed(3)}）`);
ok(Z.sigSim(pG2.sig, pG3.sig) >= 0.92, `同名字跨背景 IoU ≥ 0.92（泥地 vs 灰底，实测 ${Z.sigSim(pG2.sig, pG3.sig).toFixed(3)}）`);
ok(Z.sigSim(pT1.sig, pT2.sig) >= 0.92, `标题页同名字 IoU ≥ 0.92（实测 ${Z.sigSim(pT1.sig, pT2.sig).toFixed(3)}）`);
// ★ 跨 UI 换代（2026-09-26 补）：同一个「花园」在两代 UI 下的指纹 IoU 只有 **0.63** ——
//   **低于 sameMin(0.92)**，于是换代那一下会被判成"变了" → 重新读一次名字。
//   这个方向是**刻意**的：判错只是多读一次，绝不会把旧 UI 记下的名字套到新 UI 上。
//   同时它仍显著高于"异名"（0.23）—— 说明掩码比的是字本身，不是比位置。
ok(Z.sigSim(pG1.sig, pG4.sig) < 0.92,
  `★ 跨 UI 换代同名 IoU < sameMin(0.92) → 换代会被判"变了"重读（实测 ${Z.sigSim(pG1.sig, pG4.sig).toFixed(3)}）`);
ok(Z.sigSim(pG1.sig, pG4.sig) > Z.sigSim(pT1.sig, pG4.sig) + 0.2,
  `★ 跨 UI 换代同名 IoU 仍显著高于异名（${Z.sigSim(pG1.sig, pG4.sig).toFixed(3)} vs ${Z.sigSim(pT1.sig, pG4.sig).toFixed(3)}）`);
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
// 🔴 2026-09-26 独立验证在线上真帧上抓出来的真 bug 的守卫：区域名**不许**用卡名那套洗法。
//    `cleanOcrText` 的上限是 5 个字符 → 葡语/英语界面的名字（Jardim / Garden / Crystal Room）
//    会被整条丢掉 → 投票池空 → `why:"no_read"` → **静默退回模型（答 null）** →
//    整层在非中文界面下失效。而界面语言会自己漂（见本 skill 的 MEMORY）→ 不是小众语言问题。
//    先在源码里去注释再查，免得上面这段说明自己把断言带红。
ok(!/\bcleanOcrText\b/.test(zsrc.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^[ \t]*\/\/.*$/gm, " ")),
  "★ zone.mjs 一个字都不许用 cleanOcrText（它的 5 字上限会整条吃掉 Jardim/Garden）");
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
  { text: "化区", conf: 0.5, scale: 5 },
]);
ok(win21.name === "花园" && win21.agree === 2, "2:1 领先 → 采信多数那个（少数派进 votes 供审计）");
ok(JSON.stringify(win21.votes) === JSON.stringify([["花园", 2], ["化区", 1]]), "votes 按票数降序，审计能直接看");
ok(V([{ text: "花园", conf: 1, scale: 3 }, { text: "花园", conf: 1, scale: 4 },
       { text: "花|", conf: 1, scale: 5 }]).agree === 2,
  "「花|」这类混符号的读数**根本不进票池**（不是「少数派」，是不算数）");

// ★ 洗区域名**不能**复用卡名那套 `cleanOcrText`（上限 5 个字符）。
//   这条是 2026-09-26 独立验证在**线上真帧**上抓出来的真 bug：
//   界面语言是葡语/英语时区域名 ≥6 字符（Jardim / Garden / Crystal Room），
//   用 cleanOcrText 会被整条丢掉 → 投票池是空的 → why:"no_read" → 退回模型（而模型答 null）。
//   实测那 20 张葡语帧**全部** fail，而识别器其实读得完全正确（Jardim 4/4、conf 全 1.00）。
ok(Z.cleanZoneName("Jardim") === "Jardim" && Z.cleanZoneName("Jardin") === "Jardin",
  "★ 6 字符的拉丁名不许被丢掉（Jardim / Jardin）");
ok(Z.cleanZoneName("Garden") === "Garden" && Z.cleanZoneName("Crystal Room") === "Crystal Room",
  "Garden / 带空格的 Crystal Room 都要留");
ok(Z.cleanZoneName("Training Grounds") === "Training Grounds", "16 字符（最长的那一档）也要留");
ok(Z.cleanZoneName("Training Grounds Extra") === null, "超过拉丁上限 → 丢掉（多半是把整句抄下来了）");
// ★ 长度上限**分两把尺子**：汉字一行只排得下 5~6 个（名字行才 68px 宽），拉丁能排十几个。
//   只用一个数会两头都错 —— 中文侧放进"整句提示"，拉丁侧挡掉将来更长的官方名。
ok(Z.ZONE_NAME_MAX_CJK === 6 && Z.ZONE_NAME_MAX_LATIN === 18, "汉字 6 / 其余 18，两条上限分开");
ok(Z.cleanZoneName("这是很长的一句话") === null,
  "★ 一整句中文（8 个汉字）→ 丢掉：68px 里排不下 8 个汉字，那一定是读错了");
ok(Z.cleanZoneName("蚂蚁地狱") === "蚂蚁地狱" && Z.cleanZoneName("下水道") === "下水道"
  && Z.cleanZoneName("训练场") === "训练场", "中文 2~4 字的正常区域名全留（实测最长 4 字）");
// ★ 误读护栏（2026-09-26 独立验证给的 3 条误读样本，其中 2 条能被下面这些规则挡住）
ok(Z.cleanZoneName("ala do Crist") === null,
  "★ 首字母小写 → 丢掉（`ala do Crist` ← `Sala do Cristal` 掉了 S）");
ok(Z.cleanZoneName("jardim") === null, "全小写 → 丢掉（实测识别器给的一直是 `Jardim`，4 个倍率大小写一致）");
ok(Z.cleanZoneName("一Jardim") === null, "★ 中英混排 → 丢掉（一个区域名不会混两种书写系统）");
ok(Z.cleanZoneName("花园 Garden") === null, "同上，反着混也不许（改成过这一条之后）");
ok(Z.cleanZoneName("Crystal Room") === "Crystal Room", "标题式的多词拉丁名照旧（首字母大写）");
// ⚠️ 已知残留：这一条**故意钉住现状**，不是"通过"。它是 3 条误读里唯一挡不住的
//    （`Jardim` 的 1 字之差、2 票一致），要修得靠"跟上一稳定名比相似度"那类有状态的判据 ——
//    而那种判据自己有失败模式（相邻的合法新区域会被拒 → 退模型 → 匿名兜底）。
//    将来真去修的时候，这条断言必须被**有意识地**改掉，别让它悄悄变绿。
ok(Z.cleanZoneName("Jaedimnh") === "Jaedimnh",
  "⚠️ 残留：`Jaedimnh`（Jardim 的误读，2 票）仍会被采信（3/107 ≈ 2.9% 这一类）");
ok(Z.cleanZoneName("  Crystal   Room ") === "Crystal Room", "连续空白压成一个、首尾修掉（名字中间的不能删）");
ok(Z.cleanZoneName("训练场") === "训练场" && Z.cleanZoneName("花园") === "花园", "中文照旧");
ok(Z.cleanZoneName("花|") === null, "混进符号的丢掉（`cleanOcrText` 只挡括号和数字，`|` 会漏过去）");
ok(Z.cleanZoneName("花园3") === null && Z.cleanZoneName("(花园)") === null, "带数字/括号 → 丢掉（蹭到旁边 UI）");
ok(Z.cleanZoneName("") === null && Z.cleanZoneName(null) === null, "空/null → null（不炸）");
// 端到端：4 个倍率都读对拉丁名时必须采信（修这个 bug 之前这里是 why:"no_read"）
const latin = V([3, 4, 5, 6].map((s) => ({ text: "Jardim", conf: 1, scale: s })));
ok(latin.name === "Jardim" && latin.agree === 4, "★ 拉丁名 4/4 票 → 采信（不是 no_read）");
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
    [G4, "1790477864429-d5", "花园", 99],        // ★ 当代 UI 的局内帧（小面板）
    // ★ 拉丁界面（独立验证挑的）：它证明"识别器优先"不只对中文成立 ——
    //   而修 `cleanZoneName` 之前这张是 100% fail 的（`Jardim` 6 字符被 5 字上限吃掉）。
    [LD, "1790148323753-d66", "Jardim", 99],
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

// ── ⑧ 区域层给的 minimap 框：模型 + 代码投票（2026-09-26 用户定调）──
//
// 为什么这一节全是**离线**的（一个模型都不调）：这条通道的卖点是「模型答错 → 退化成本层不存在」，
//   而"答错"这件事**不需要真模型来演示** —— 喂一个不合格的框进去，看它落不落回写死候选，
//   就等于把"模型再糟也能过"钉住了。真模型的命中率另说（见 zone.mjs 里 zoneProbe 的注释）。
console.log("⑧ 区域层 minimap 框（模型 + 代码投票）");
// 注册表里那条 `minimap.fallback` 就是**面板本身**的框（y1 = 面板底边 118）。
//   用它当"模型框"喂进去，推出的名字行必须与写死的**小候选**逐像素相同 ——
//   这就是"退化等价"的根据：模型一次都没答对时，这一层等于没写。
//
// 🔴 2026-09-26 这条差点变成假绿：fallback 原先是 `[1591,20,1889,317]`（**旧 UI 的大面板**），
//    而它派生出来的面积闸 `minArea: 0.02` 让 122B 每次答对（框与真值逐像素吻合）
//    却 100% 被 `too_small` 拒掉 —— 模型没错、代码没错，**错的是"下限从哪个真值推出来的"**。
//    现在 fallback = 真值 `[1793,20,1889,118]`，下面这条断言把"喂进去 == 写死候选"钉住。
//    ⚠️ 别把它当成"退化等价"的证明（它刚错过一整代 UI）—— 真正的等价由
//    "`panelBox` 为 null 时一个候选都不加"保证，见第 ④ 小节的 8 帧逐字对比。
const ZFALLBACK = JSON.parse(readFileSync(`${ROOT}/ego-game-registry/games.json`, "utf8"))
  .games?.["florr.io"]?.ui?.regions?.minimap?.fallback;
ok(Array.isArray(ZFALLBACK) && ZFALLBACK.length === 4, "注册表里读得到 minimap 的 fallback");
{
  const derived = Z.nameRowFor(G4, ZFALLBACK);
  ok(derived.join() === "1806,121,1874,136",
    `★ 喂注册表 fallback 推出的名字行 == 写死的小候选 [1806,121,1874,136]（得到 ${derived.join()}）`);
  // 反证：这条等式**只**对当代 UI 成立 —— 拿旧 UI 的大面板框喂进去，推出的行不在当代帧上
  const old = [1591 / 1910, 20 / 842, 1889 / 1910, 317 / 842];
  ok(!!Z.inkMask(G4, Z.nameRowFor(G4, old)) === false,
    "★ 反证：旧 UI 的大面板 fallback 推出的名字行，在当代帧上没有墨迹（不会被误采信）");
}
// ① 合格 → 选它，`src` 要能说出是谁给的
{
  const p = Z.zoneProbe(G4, { panelBox: ZFALLBACK });
  ok(!!p && p.src === "model", "★ 合格 → 采信模型框，且 src='model'");
  ok(!!p && p.box.join() === pG4.box.join(),
    `采信的框 = 常量候选（得到 ${p && p.box.join()}）`);
}
// ② 落空 → 自动回落写死候选。这是"模型答错代价为 0"的唯一证明。
{
  // 下边界往**下**偏 30px：推出来的行落到面板外的世界底色上（真·没字）。
  //
  // ⚠️ 2026-09-26：这条原来是**往上**偏 30px，理由是"跑到面板里面，白底没字"。
  //    该理由在**新 UI 上不成立** —— 新面板只有 99px 高、里面是迷宫，白块占比
  //    **0.270** 恰好落在墨迹闸 [0.04, 0.35] 之内 → 负样本反而**过闸**了（见下面 ②′）。
  //    实测往上偏 −60/−45/−30 = 0.148 / 0.141 / 0.270，**全过**；往下偏 +30/+60 才是真没墨。
  //    → 负样本改用往下偏：它是"模型把下边界报低了"这个真实错误方向的代表。
  const off = [ZFALLBACK[0], ZFALLBACK[1], ZFALLBACK[2], ZFALLBACK[3] + 30 / 842];
  const p = Z.zoneProbe(G4, { panelBox: off });
  ok(!!p && p.src === "candidate" && p.box.join() === pG4.box.join(),
    "★ 不合格 → 落回写死候选（src='candidate'，框一个像素都没变）");
  // 反向也钉一下：偏太多不是"框漂了一点"，是**根本没有墨迹** → 闸直接挡掉
  ok(!!Z.inkMask(G4, Z.nameRowFor(G4, off)) === false, "往下偏 30px 的名字行在真帧上根本没有墨迹");
}
// ②′ 🔴 **已知洞**（2026-09-26 发现，钉住现状 —— 别把它读成"已修"）：
//     墨迹闸只回答"这一行**有没有像字的墨**"，**不回答"位置对不对"**。
//     实测当代帧上把 y1 往上偏 30px → 推出来的行落进小地图迷宫，白块占比 0.270 → **照样过闸**，
//     于是 `src` 会是 `model` 而框是错的。
//     为什么先不改：这条路的**下游还有两道闸** —— ① `readZoneName` 要 OCR ≥2 票且领先才采信
//     （迷宫不会给出 2 票一致的名字 → `no_read`/`weak_vote`）；② daemon 的闭环
//     `if (p.src === "model") layout.reportOutcome(ZONE_REGION, true)` 只在**真的读出名字**时才记成功，
//     读不出就撤掉这条框。所以错框的后果是"多问一次模型"，**不是记错账**。
//     ⚠️ 真要堵，方向是给掩码加"像不像字"的判据（笔画宽度 / 横向连段长度：迷宫是大块实心、字是细笔画），
//        不是去调 [0.04, 0.35] 这两个数 —— 调数只是把这个洞挪到别的偏移量上。
{
  const off = [ZFALLBACK[0], ZFALLBACK[1], ZFALLBACK[2], ZFALLBACK[3] - 30 / 842];
  const m = Z.inkMask(G4, Z.nameRowFor(G4, off));
  ok(!!m && m.ratio > 0.2 && m.ratio < 0.35,
    `★ 已知洞：往上偏 30px 落在迷宫里仍过闸（占比 ${m ? m.ratio.toFixed(3) : "null"}）—— 现状如此，见上方注释`);
  ok(!!Z.zoneProbe(G4, { panelBox: off }) && Z.zoneProbe(G4, { panelBox: off }).src === "model",
    "★ 已知洞：上面那个错框会被当成 model 框采信（靠下游 OCR 投票 + 闭环兜住）");
}
// ③ 偏差 1px 仍在容差里（真模型给的框不可能是整数像素，太严会把它全挡掉）
{
  const off = [ZFALLBACK[0], ZFALLBACK[1], ZFALLBACK[2], ZFALLBACK[3] + 1 / 842];
  const p = Z.zoneProbe(G4, { panelBox: off });
  ok(!!p && p.src === "model", "★ y1 偏 1px 仍采信（真模型框不落在整数像素上）");
}
// ④ 不传 panelBox = 今天的行为（逐字不变）。逐帧对比，不能只试一张。
{
  const frames = [T1, T2, TD, G1, G2, G3, G4, NO, LD];
  const same = frames.every((f) => {
    const a = Z.zoneProbe(f), b = Z.zoneProbe(f, { panelBox: null });
    const ta = Z.zoneTracker({ sameMin: 0.92 }), tb = Z.zoneTracker({ sameMin: 0.92 });
    const ra = ta.push(f), rb = tb.push(f, { panelBox: null });
    return JSON.stringify(a) === JSON.stringify(b) && JSON.stringify(ra) === JSON.stringify(rb);
  });
  ok(same, "★ 不传 panelBox 时 zoneProbe / zoneTracker 的结果与**今天逐字相同**（8 张真帧全过）");
}
// ⑤ daemon 的接线契约：四条线少一条这条通道就悄悄不通（离线能查，别等线上看日志）
{
  const src = readFileSync(`${ROOT}/ego-game-daemon/scripts/daemon.mjs`, "utf8");
  const has = (re, m) => ok(re.test(src), m);
  has(/const ZONE_REGION = "minimap"/, "daemon 认得区域层的 minimap 是哪一条");
  has(/const panelBox = layout\.sourceOf\(ZONE_REGION\) === "model" \? layout\.boxOf\(ZONE_REGION\) : null/,
    "★ 只有**模型真答对过**才把 panelBox 传下去（无条件传 = 每帧顶着 model 的名 + 闭环记假成功）");
  has(/if \(p\.src === "model"\) layout\.reportOutcome\(ZONE_REGION, true\)/,
    "★ 采信了模型框才记成功（记反 = 好框被扣票、坏框被放过去）");
  has(/boxSrc: p\.src/, "★ zone_named 事件带 boxSrc（否则分不清「名字读错」还是「框给错」）");
  has(/zoneTracker\.push\(img, \{ panelBox \}\)/, "★ 名字行的探测把 panelBox 传下去了");
}

console.log(`\n通过 ${pass} / 失败 ${fail}`);
if (failed.length) { console.log("失败项：\n - " + failed.join("\n - ")); process.exit(1); }
