// 颜色向量空间离线回归（2026-09-27 新增，第 19 套）。
//
// 钉的是**颜色判定不再经过名字**这件事（用户定调："颜色方面不再考虑具体的名字，
// 而是通过转为 RGB 的向量在向量空间中找相似"）。
//
// 为什么必须进闸门：这一层原来是"8 个名字 × 一串参考色 × 逐通道 ±28 盒子"，
//   破了不会报错，只会悄悄退化 —— 要么把某档认不出来，要么（更坏）认成错的档。
//   而"认错档"会一路流进换装决策（`loadout` 按稀有度挑更高的卡）和面板账本。
//
// 覆盖六件事：
//   ① 向量原语：距离、相似度、量化 id 的稳定性；
//   ② ★ 三条实测标定（原始 RGB / 最近邻而非聚类 / 边距而非绝对距离）—— 每条都带反证；
//   ③ 8 档代表色逐个判对；
//   ④ 杂色必须全部判 unknown（含那条"放宽阈值就会被放进来的"金黄图标色的反证）；
//   ⑤ 锚点准入闸 `admitAnchor` / `anchorsFromCards`（污染进不来，新配色进得来）；
//   ⑥ monitor 的接线契约 + 源码里不许再出现逐通道盒子匹配。
//
// ⚠️ 本节所有阈值/距离都是**量出来的**（量法写在 colorvec.mjs 文件头），
//    改数之前先回去看那条注释，别拍脑袋。

import { readFileSync } from "node:fs";
const __SKILLS_SELF = decodeURIComponent(new URL("../..", import.meta.url).pathname.replace(/\/$/, ""));   // 技能目录：相对自身定位，不再拼 ~/.workbuddy/skills
const ROOT = __SKILLS_SELF;
const cv = await import(`${ROOT}/ego-game-daemon/scripts/colorvec.mjs`);
const mon = await import(`${ROOT}/ego-game-daemon/scripts/monitor.mjs`);

let pass = 0, fail = 0, failed = [];
const ok = (cond, m) => { if (cond) { pass++; } else { fail++; failed.push(m); console.log("  ✗ " + m); } };

const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const A = mon.RARITY_ANCHORS;

// ── ① 向量原语 ──
console.log("① 向量原语");
ok(cv.dist([0, 0, 0], [3, 4, 0]) === 5, "欧氏距离（3-4-5）");
ok(cv.sim([0, 0, 0], [0, 0, 0]) === 1 && cv.sim([0, 0, 0], [64, 0, 0]) === 0.5, "相似度：同一色=1、距 64 → 0.5");
ok(cv.quantId([96, 32, 176]) === cv.quantId([98, 33, 178]), "★ 差 2~3 的两个颜色得到**同一个** id（量化步长 8）");
ok(cv.quantId([96, 32, 176]) !== cv.quantId([96, 32, 32]), "差得远的颜色 id 不同");
ok(/^QA-\d{2}-\d{2}-\d{2}$/.test(cv.quantId([96, 32, 176])), `id 形如 QA-12-04-16（得到 ${cv.quantId([96, 32, 176])}）`);
ok(cv.vecOf([1, 2, 3]).join() === "1,2,3" && cv.vecOf(null) === null, "vecOf：有值给向量、没值给 null");

// ── ② 三条实测标定 ──
console.log("② 三条实测标定（改判据前先看这里）");
// ① 用原始 RGB，不做亮度归一化
{
  const blue = hex("#4050c0"), purple = hex("#6020b0"), purple2 = hex("#7020c0");
  const dRaw = cv.dist(blue, purple);
  const nMax = (c) => c.map((x) => x / Math.max(...c));
  const dNorm = cv.dist(nMax(blue), nMax(purple)) * 100;
  ok(dRaw > 50 && dRaw < 70, `★ 稀有蓝↔史诗紫：原始距离 ${dRaw.toFixed(1)}（实测 59.9）`);
  ok(dNorm < dRaw, `★ 反证：除以最大值后蓝紫距离掉到 ${dNorm.toFixed(1)} < ${dRaw.toFixed(1)} —— 归一化**削弱**分离度，所以不做`);
  ok(cv.dist(purple, purple2) < dRaw, `同档内部（#6020b0↔#7020c0 = ${cv.dist(purple, purple2).toFixed(1)}）小于异档（${dRaw.toFixed(1)}）`);
}
// ② 最近邻，不是单连接聚类
{
  // 单连接在阈值 30 会把稀有蓝与史诗紫并进同一簇（中间有一串连续变体把它们链起来）；
  // 最近邻查询在同一批锚点下必须把它们分成两档。
  ok(cv.identify(hex("#4050c0"), A).label === "稀有", "★ #4050c0 → 稀有");
  ok(cv.identify(hex("#6020b0"), A).label === "史诗", "★ #6020b0 → 史诗（与上面同一批锚点，不被 chaining 焊在一起）");
}
// ③ 判据是边距，不是绝对距离
{
  // #8030b0 是史诗的偏变体，离最近史诗锚点 27.7 —— 比某些异档距离还远，
  // 但它的**边距**是正的（离异档更远），所以必须判对。
  const g = cv.identify(hex("#8030b0"), A);
  ok(g.label === "史诗", `★ 边距判据：#8030b0（离锚点 ${g.dist.toFixed(1)}）仍判「史诗」`);
  ok(g.margin > 20, `★ 它的边距 ${g.margin.toFixed(1)} —— 靠的是"离异档更远"，不是"离锚点够近"`);
  // 反证：卡在两档正中间的颜色 → ambiguous，不许二选一
  const amb = cv.identify([80, 56, 184], A);
  ok(amb.label === null && amb.why === "ambiguous", `★ 两档正中间 → ambiguous（不是硬挑一个；dist=${amb.dist.toFixed(1)} margin=${amb.margin.toFixed(1)}）`);
}

// ── ③ 8 档代表色 ──
console.log("③ 8 档代表色逐个判对");
for (const [name, h] of [
  ["普通", "#80d060"], ["罕见", "#d0d060"], ["稀有", "#4050c0"], ["史诗", "#6020b0"],
  ["传说", "#e02020"], ["神话", "#20c0c0"], ["究极", "#e060a0"], ["超极", "#40e040"],
]) {
  const g = cv.identify(hex(h), A);
  ok(g.label === name, `${h} → 「${name}」（得到 ${g.label}，why=${g.why}）`);
}

// ── ④ 杂色必须全部 unknown ──
console.log("④ 杂色过滤（判据变成「离最近锚点多远」，结论必须与旧盒子逐条一致）");
for (const [h, note] of [
  ["#409050", "草地背景"], ["#503020", "图标暗色"], ["#f0d040", "金黄图标色"],
  ["#204020", "深色背景"], ["#4080c0", "另一类杂色"],
]) {
  const g = cv.identify(hex(h), A);
  ok(g.label === null, `★ ${h}（${note}）→ unknown（得到 ${g.label}，d=${g.dist.toFixed(1)} why=${g.why}）`);
  ok(!!g.id, `${h} 认不出也要有稳定 id（${g.id}）`);
}
{
  // 🔴 反证：这条是 MAX_DIST=32 而不是 48 的全部理由 —— 放宽就放杂色进来。
  const g = cv.identify(hex("#f0d040"), A, { maxDist: 48 });
  ok(g.label === "罕见", `★ 反证：MAX_DIST 放宽到 48 → 金黄图标色被判成「${g.label}」（所以阈值只能是 32）`);
  const d = cv.identify(hex("#f0d040"), A).dist;
  ok(d > cv.MAX_DIST && d < 40, `金黄图标色离最近锚点 ${d.toFixed(1)}：卡在"真底色最大 28"与阈值 32 之外`);
  ok(mon.isJunkBg(hex("#f0d040")), "monitor.isJunkBg(#f0d040) === true（杂色过滤没被向量化凿穿）");
  ok(!mon.isJunkBg(hex("#6020b0")) && !mon.isJunkBg(hex("#8030b0")), "真底色（含偏变体 #8030b0）不算杂色");
}

// ── ⑤ 锚点准入闸 ──
console.log("⑤ 锚点准入闸（模型/卡牌数据长锚点的守门员）");
{
  // 旧 learned 表污染的形状：#6020b0 被说成"普通"，而它离史诗锚点 0、离普通锚点 91.9
  const bad = cv.admitAnchor(A, { vec: hex("#6020b0"), label: "普通" });
  ok(!bad.ok && bad.why === "conflicts", `★ 污染形状被拒：#6020b0 声称「普通」→ ${bad.why}（向量说它是「${bad.got}」）`);
  // 一致的 → 收
  const good = cv.admitAnchor(A, { vec: hex("#8030b0"), label: "史诗" });
  ok(good.ok && good.why === "consistent", `一致的候选 → 收（${good.why}）`);
  // 全新颜色 → 收（这是"越跑越全"的入口）
  const fresh = cv.admitAnchor(A, { vec: [10, 10, 200], label: "稀有" });
  ok(fresh.ok && fresh.why === "new_color", `★ 全新颜色 → 收（${fresh.why}），否则锚点集永远只有第一批种子`);
  // 卡在两档中间 → 不收（收了就把两族焊死）
  const amb = cv.admitAnchor(A, { vec: [80, 56, 184], label: "稀有" });
  ok(!amb.ok && amb.why === "ambiguous", `★ 歧义候选 → 拒（${amb.why}），不许把两族焊在一起`);
  ok(!cv.admitAnchor(A, { vec: null, label: "稀有" }).ok, "空候选 → 拒（bad_candidate）");
}
{
  // 从卡牌观测长锚点：**必须认出是哪张卡**（`requireCard`）才配建锚点
  const cards = [
    { bg: hex("#f0d040"), rarity: "罕见", name: null },                    // 图标色 + 没认出卡 → 拒
    { bg: hex("#9614be"), rarity: "史诗", name: "刺", stable: true },      // 有卡身份 → 收
    { bg: hex("#9614be"), rarity: "史诗", name: "刺", stable: true },      // 重复 → 不重复加
  ];
  const r = cv.anchorsFromCards(cards, { anchors: A });
  ok(r.added === 1, `★ 3 条观测只长出 1 条锚点（得到 ${r.added}）`);
  ok(r.rejected.some((x) => x.why === "no_card_identity"), "★ 没认出是哪张卡的颜色 → 不能建锚点（挡住图标色混进来）");
  const g = cv.identify(hex("#9614be"), r.anchors);
  ok(g.label === "史诗" && g.dist < 1, `长出来的锚点立刻可用：#5a1eaa → ${g.label}（d=${g.dist.toFixed(1)}）`);
  // 关掉 requireCard 就会把图标色放进来 —— 反证这道闸不是摆设
  const loose = cv.anchorsFromCards(cards, { anchors: A, requireCard: false, minSeen: 1 });
  ok(loose.added === 2, `★ 反证：关掉 requireCard → 金黄图标色也被收成锚点（added=${loose.added}）`);
  // 🔴 第二道闸：只见过一次的不许建锚点（旧 learned 表就是这么塌的）
  const once = cv.anchorsFromCards([{ bg: hex("#9614be"), rarity: "史诗", name: "刺", stable: true }], { anchors: A });
  ok(once.added === 0 && once.rejected[0].why === "seen_once",
    `★ 只见过一次 → 不建锚点（${once.rejected[0]?.why}）—— 别把一次误读固化成永久锚点`);
}
{
  // monitor 侧的合并：加进去之后，原本 unknown 的颜色变得认得出
  const before = cv.identify(hex("#9614be"), A).label;
  const r = mon.mergeCardAnchors([{ bg: hex("#9614be"), rarity: "史诗", name: "刺", stable: true }], { minSeen: 1 });
  const after = cv.identify(hex("#9614be"), mon.anchorSnapshot().map((a) => ({ ...a, vec: a.vec })));
  ok(before === null, `加锚点前 #9614be 认不出（${before}，离最近锚点 39.9 > MAX_DIST 32）`);
  ok(r.added === 1 && after.label === "史诗", `★ mergeCardAnchors 之后认得出「${after.label}」`);
  ok(mon.anchorSnapshot().some((a) => a.src === "card" && a.name === "刺"), "快照里看得出这条锚点是**从哪张卡**长出来的");
  // 污染照样进不来
  const r2 = mon.mergeCardAnchors([{ bg: hex("#6020b0"), rarity: "普通", name: "刺", stable: true }], { minSeen: 1 });
  ok(r2.added === 0 && r2.rejected[0].why === "conflicts", `★ 有卡身份也挡不住向量反对：声称「普通」→ ${r2.rejected[0]?.why}`);
}

// ── ⑥ monitor 接线 + 源码契约 ──
console.log("⑥ monitor 接线与源码契约");
{
  ok(Array.isArray(mon.RARITY_ANCHORS) && mon.RARITY_ANCHORS.length === 23,
    `RARITY_ANCHORS 摊平成 ${mon.RARITY_ANCHORS.length} 个向量（不是 8 个"档"）`);
  ok(mon.RARITY_ANCHORS.every((a) => typeof a.label === "string" && typeof a.rank === "number" && a.vec.length === 3),
    "每条锚点 = 向量 + 标签 + 序数（标签只是挂在赢家身上的）");
  ok(cv.rankOf("史诗", mon.RARITY_ANCHORS) === 3 && cv.rankOf("普通", mon.RARITY_ANCHORS) === 0,
    `rankOf：普通=${cv.rankOf("普通", A)} < 史诗=${cv.rankOf("史诗", A)}（换装排序用）`);
  ok(cv.rankOf(null, A) === -1 && cv.rankOf("不存在的档", A) === -1, "认不出 → rank = -1（不参与「换更高的」决策）");
  ok(mon.colorIdOf(hex("#6020b0")) === cv.quantId(hex("#6020b0")) && mon.colorIdOf(null) === null,
    "monitor.colorIdOf 与 colorvec.quantId 一致（认不出也有身份）");
}
{
  const src = readFileSync(`${ROOT}/ego-game-daemon/scripts/monitor.mjs`, "utf8");
  const has = (re, m) => ok(re.test(src), m);
  const hasNot = (re, m) => ok(!re.test(src), m);
  has(/const cv = await import\(`\$\{SCRIPTS_DIR\}\/colorvec\.mjs`\)/, "monitor 引入了 colorvec");
  has(/return cv\.isKnownColor\(cv\.vecOf\(bg\), RARITY_ANCHORS\)/, "★ 杂色过滤走向量最近邻（不是逐通道盒子）");
  has(/const got = cv\.identify\(cv\.vecOf\(bg\), anchorsFor\(\)\)/, "★ rarityOf 走 cv.identify（判定不经过名字）");
  has(/cv\.anchorsFromCards\(cards, \{ anchors: anchorsFor\(\)/, "锚点从**卡牌观测**里长出来");
  hasNot(/REF_TOL/, "★ 逐通道 ±28 的容差常量已经不存在（盒子匹配被换掉了）");
  hasNot(/Math\.abs\(bg\[0\] - ref\[0\]\) <= REF_TOL/, "★ 不再有「逐通道比绝对值」的判定");
  // 名字只当标签：判定路径里不许出现"按名字找表"这种写法
  hasNot(/for \(const \{ name, refs \} of RARITY_TABLE\)/, "按名字遍历档位的写法已经不存在");
}

// ── ⑦ 落盘：跨 run 持久化 ──
console.log("⑦ 落盘（重启不退回种子锚点）");
{
  const P = "/tmp/hud-color-anchors.json";
  const store = {};
  const fsStub = {
    readFile: async (p) => { if (!(p in store)) { const e = new Error("ENOENT"); e.code = "ENOENT"; throw e; } return store[p]; },
    writeFile: async (p, txt) => { store[p] = txt; },
  };
  const two = [{ bg: hex("#9614be"), rarity: "史诗", name: "刺", stable: true },
               { bg: hex("#9614be"), rarity: "史诗", name: "刺", stable: true }];

  mon.loadCardAnchors([]);                                  // 先清空，从干净状态开始
  ok(cv.identify(hex("#9614be"), mon.anchorSnapshot()).label === null, "清空后 #9614be 认不出（种子锚点里没有它）");
  const r = mon.mergeCardAnchors(two);
  ok(r.added === 1, `长出 1 条锚点（得到 ${r.added}）`);
  const sv = await mon.saveAnchors(P, fsStub);
  ok(sv.ok && sv.n === 1, `★ 落盘成功，只写**长出来的**那部分（${sv.n} 条，种子锚点不写）`);
  const onDisk = JSON.parse(store[P]);
  ok(onDisk.length === 1 && onDisk[0].name === "刺", "★ 盘上记着这条锚点是**从哪张卡**长出来的");

  mon.loadCardAnchors([]);                                  // 模拟重启
  const ld = await mon.loadAnchors(P, fsStub);
  ok(ld.card === 1 && ld.dropped.length === 0, `★ 重启后装回 ${ld.card} 条，0 条被闸挡掉`);
  ok(cv.identify(hex("#9614be"), mon.anchorSnapshot()).label === "史诗",
    "★ ★ 重启后照样认得出「史诗」—— 不落盘的话这一条就是假的");
  ok(cv.rankOf("史诗", mon.anchorSnapshot()) === 3, `序数从同标签的锚点继承（史诗=${cv.rankOf("史诗", mon.anchorSnapshot())}）`);

  // 🔴 盘上的文件被污染 → 装载时**重过一遍准入闸**，冲突的直接丢
  store[P] = JSON.stringify([
    { vec: hex("#9614be"), label: "史诗", rank: 3, src: "card", name: "刺" },
    { vec: hex("#6020b0"), label: "普通", rank: 0, src: "card", name: "刺" },   // ← 污染的形状
  ]);
  mon.loadCardAnchors([]);
  const ld2 = await mon.loadAnchors(P, fsStub);
  ok(ld2.dropped.length === 1 && ld2.dropped[0].why === "conflicts",
    `★ 盘上被污染的那条装载时被闸挡掉（${ld2.dropped[0]?.why}）—— 落盘不等于免检`);
  ok(cv.identify(hex("#6020b0"), mon.anchorSnapshot()).label === "史诗", "污染没生效：#6020b0 仍是「史诗」");
  // 文件不存在 / 不是数组 → 不炸，退回种子锚点
  mon.loadCardAnchors([]);
  const ld3 = await mon.loadAnchors("/tmp/不存在的文件.json", fsStub);
  ok(ld3.why === "no_file" && ld3.card === 0, "文件不存在 → 退回种子锚点，不抛异常");
}
{
  // 上限：只卡"长出来的"那部分，防止跑几个月把文件撑爆
  const many = [];
  // ⚠️ 405 条必须是 **405 个不同的量化 id**：量化步长 8，所以坐标要按 8 跳；
  //    第一次写的时候坐标挨太近（+1），405 条被去重成 12 条 —— 上限那条断言就假绿了。
  for (let i = 0; i < 405; i++) many.push({ vec: [8 + (i % 31) * 8, 4 + Math.floor(i / 31) * 8, 5], label: "传说", rank: 4, src: "card", name: "假卡" + i });
  const r = mon.loadCardAnchors(many);
  ok(r.card === mon.MAX_CARD_ANCHORS, `★ 405 条 → 截到上限 ${mon.MAX_CARD_ANCHORS}（得到 ${r.card}）`);
  ok(r.overflow === 5 && mon.RARITY_ANCHORS.length === 23, `溢出 ${r.overflow} 条，种子锚点 ${mon.RARITY_ANCHORS.length} 条一条没丢`);
  mon.loadCardAnchors([]);
}
{
  const src = readFileSync(`${ROOT}/ego-game-daemon/scripts/daemon.mjs`, "utf8");
  const has = (re, m) => ok(re.test(src), m);
  has(/const colorAnchorsPath = `\$\{core\.RUNS_DIR\}\/hud-color-anchors\.json`/, "daemon 有独立的锚点落盘路径");
  has(/await mon\.loadAnchors\(colorAnchorsPath, fs\)/, "★ daemon 启动时**装载**锚点（否则重启就退回种子）");
  has(/mon\.saveAnchors\(colorAnchorsPath, fs\)/, "★ daemon 长出锚点后**落盘**");
  has(/event: "color_anchors_loaded"/, "装载结果落事件（装了几条 / 丢了几条，一眼看得见）");
  has(/saveWhy: sv\.why \|\| null/, "落盘失败要说出来（不许被 try/catch 吞掉）");
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} 通过 / ${fail} 失败`);
if (fail) { console.log("失败项："); failed.forEach((m) => console.log("  · " + m)); process.exit(1); }
