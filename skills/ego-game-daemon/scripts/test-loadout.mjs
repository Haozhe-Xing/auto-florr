// ego-game-daemon / test-loadout.mjs —— 选卡决策的回归测试。
//
// 为什么要有：选错卡**当场不会报错**，但会让角色一直处在"打不过也跑不掉"的状态，
// 表现成"这局怎么老死"，很难追到是配卡的问题。所以把规则用答案已知的用例钉死。
//
// 跑法：node test-loadout.mjs

import {
  rarityRank, roleOf, chooseLoadout, assignSlots, slotsToBoxes, slotsBBox, planToPicks,
  identifyPetals, loadoutRules, rarityFromColor,
  normalizePriority, orderPicks, enforceGuardInPrimary, reviewSlotPriority,
} from "./loadout.mjs";

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}

console.log("[1] 稀有度阶梯");
check("common < rare", rarityRank("common") < rarityRank("rare"));
check("rare < legendary", rarityRank("rare") < rarityRank("legendary"));
check("mythic < ultra < super", rarityRank("mythic") < rarityRank("ultra") && rarityRank("ultra") < rarityRank("super"));
check("认得出中文『史诗』", rarityRank("史诗") === rarityRank("epic"));
check("认得出中文『紫色』", rarityRank("紫色") === rarityRank("epic"));
check("大小写不敏感", rarityRank("LEGENDARY") === rarityRank("legendary"));
// 认不出来的必须排到最后，不能被当成 common 之外的东西
check("认不出来返回 -1", rarityRank("不存在的稀有度") === -1, String(rarityRank("不存在的稀有度")));
check("空值返回 -1", rarityRank(null) === -1 && rarityRank("") === -1);

console.log("[2] 角色分类：回血/防御必须认准（这是唯一硬规则）");
check("rose = 回血", roleOf("rose") === "heal");
check("yucca = 回血", roleOf("yucca") === "heal");
check("starfish = 回血", roleOf("starfish") === "heal");
check("cactus = 防御", roleOf("cactus") === "defense");
check("shell = 防御", roleOf("shell") === "defense");
check("faster = 功能", roleOf("faster") === "utility");
check("magnet = 功能", roleOf("magnet") === "utility");
check("认得出中文『海星』", roleOf("海星") === "heal");
check("认得出中文『仙人掌』", roleOf("仙人掌") === "defense");
check("认不出来按输出处理", roleOf("stinger") === "offense" && roleOf("乱写的") === "offense");
check("空名字不崩", roleOf(null) === "offense");
// 这几个是**真机截图里实际认到的中文名**（背包：刺/玫瑰/米/轻/石头/豌豆/玉米；卡组：基本/玫瑰），
// 中文名认错角色会直接破坏"至少留一张保命卡"这条唯一硬规则，所以逐个钉住
check("石头 = 防御", roleOf("石头") === "defense", roleOf("石头"));
check("玉米 = 防御（高血低伤，用来挡伤害）", roleOf("玉米") === "defense", roleOf("玉米"));
check("豌豆 = 输出", roleOf("豌豆") === "offense", roleOf("豌豆"));
check("轻 = 输出", roleOf("轻") === "offense", roleOf("轻"));
check("基本 = 输出（最常见的花瓣）", roleOf("基本") === "offense", roleOf("基本"));
check("刺 = 输出", roleOf("刺") === "offense", roleOf("刺"));
check("米 = 输出", roleOf("米") === "offense", roleOf("米"));
check("磁铁 = 功能", roleOf("磁铁") === "utility", roleOf("磁铁"));
check("盐 = 功能（不是保命卡：它只反弹伤害，不救你一命）", roleOf("盐") === "utility", roleOf("盐"));

console.log("[3] 硬约束：再弱也要留一张保命卡");
const weakHeal = { id: "b1", name: "rose", rarity: "common" };
const strongOut = [
  { id: "b2", name: "stinger", rarity: "epic" },
  { id: "b3", name: "light", rarity: "epic" },
  { id: "b4", name: "lightning", rarity: "rare" },
  { id: "b5", name: "sand", rarity: "rare" },
];
let r = chooseLoadout([weakHeal, ...strongOut], [], { slots: 5 });
check("低阶回血卡仍然上场", r.plan.some((p) => p.name === "rose"), JSON.stringify(r.plan.map((p) => p.name)));
check("保命卡排在第一位", r.plan[0].name === "rose", JSON.stringify(r.plan.map((p) => p.name)));
check("总数为 5", r.plan.length === 5, String(r.plan.length));

console.log("[4] 剩下的按稀有度从高到低填");
// 候选要**多于** 5 张，否则"位置不够"这句话本身就无从谈起 —— 这里 7 张抢 5 个格子。
const mixed = [
  { id: "a", name: "rose", rarity: "rare" },
  { id: "b", name: "stinger", rarity: "legendary" },
  { id: "c", name: "light", rarity: "epic" },
  { id: "d", name: "sand", rarity: "common" },
  { id: "e", name: "claw", rarity: "mythic" },
  { id: "f", name: "peas", rarity: "unusual" },
  { id: "g", name: "cactus", rarity: "epic" },
];
r = chooseLoadout(mixed, [], { slots: 5 });
const names = r.plan.map((p) => p.name);
check("mythic 和 legendary 都在", names.includes("claw") && names.includes("stinger"), JSON.stringify(names));
check("最低的 common 没上场", !names.includes("sand"), JSON.stringify(names));
check("unusual 也没上场（位置不够）", !names.includes("peas"), JSON.stringify(names));

console.log("[5] 功能卡限流：转速/磁铁有用，但堆多了是白占格子");
const util = [
  { id: "a", name: "rose", rarity: "rare" },
  { id: "b", name: "faster", rarity: "legendary" },
  { id: "c", name: "magnet", rarity: "legendary" },
  { id: "d", name: "web", rarity: "legendary" },
  { id: "e", name: "stinger", rarity: "rare" },
  { id: "f", name: "light", rarity: "rare" },
  { id: "g", name: "sand", rarity: "rare" },
];
r = chooseLoadout(util, [], { slots: 5, maxUtility: 1 });
const utilCount = r.plan.filter((p) => p.role === "utility").length;
check("功能卡最多 1 张", utilCount <= 1, `got ${utilCount}: ${JSON.stringify(r.plan.map((p) => p.name))}`);
check("仍然有保命卡", r.plan.some((p) => p.role === "heal"));
check("输出卡补上了空位", r.plan.filter((p) => p.role === "offense").length >= 3, JSON.stringify(r.plan.map((p) => p.name)));

// 背包里总共就这么几张：格子不能空着，功能卡的限流要让位于"填满"
const sparse = chooseLoadout([
  { id: "a", name: "rose", rarity: "rare" },
  { id: "b", name: "faster", rarity: "legendary" },
  { id: "c", name: "magnet", rarity: "legendary" },
], [], { slots: 5, maxUtility: 1 });
check("候选不够时不留空格", sparse.plan.length === 3, JSON.stringify(sparse.plan.map((p) => p.name)));
check("原限流让位给补空位（功能卡 2 张）",
  sparse.plan.filter((p) => p.role === "utility").length === 2, JSON.stringify(sparse.plan.map((p) => p.name)));

console.log("[6] 只在确实变好时才改（避免每步都在动玩家的搭配）");
const cur = [
  { name: "rose", rarity: "rare" },
  { name: "claw", rarity: "mythic" },
  { name: "stinger", rarity: "legendary" },
  { name: "light", rarity: "epic" },
  { name: "sand", rarity: "common" },
];
const same = chooseLoadout([
  { id: "b1", name: "rose", rarity: "rare" },
  { id: "b2", name: "claw", rarity: "mythic" },
  { id: "b3", name: "stinger", rarity: "legendary" },
  { id: "b4", name: "light", rarity: "epic" },
  { id: "b5", name: "sand", rarity: "common" },
], cur, { slots: 5 });
check("完全一样的搭配 → 零改动", same.changes.length === 0, JSON.stringify(same.changes));
check("理由写明无需改动", same.reason.includes("无需改动"), same.reason);

// 回归：同样的 5 张卡、只是玩家摆的顺序和我们计划的顺序不同 → 也必须零改动。
// （按下标比会误报成"要换"，然后每轮都白拖动一遍。）
const shuffled = [
  { name: "claw", rarity: "mythic" },
  { name: "rose", rarity: "rare" },
  { name: "sand", rarity: "common" },
  { name: "light", rarity: "epic" },
  { name: "stinger", rarity: "legendary" },
];
const reordered = chooseLoadout([
  { id: "b1", name: "rose", rarity: "rare" },
  { id: "b2", name: "claw", rarity: "mythic" },
  { id: "b3", name: "stinger", rarity: "legendary" },
  { id: "b4", name: "light", rarity: "epic" },
  { id: "b5", name: "sand", rarity: "common" },
], shuffled, { slots: 5 });
check("只是顺序不同 → 零改动", reordered.changes.length === 0, JSON.stringify(reordered.changes.map((c) => c.reason)));

const better = chooseLoadout([
  { id: "b1", name: "rose", rarity: "rare" },
  { id: "b2", name: "claw", rarity: "mythic" },
  { id: "b3", name: "stinger", rarity: "ultra" },     // 比当前的 legendary 高一阶
  { id: "b4", name: "light", rarity: "epic" },
  { id: "b5", name: "sand", rarity: "common" },
], cur, { slots: 5 });
check("稀有度提升 → 有改动", better.changes.length === 1, JSON.stringify(better.changes.map((c) => c.reason)));
check("换上来的确实是那张更高的 stinger", better.changes[0]?.to?.name === "stinger", JSON.stringify(better.changes));
check("改动说明了是稀有度提升", better.changes[0]?.reason.includes("稀有度提升"), better.changes[0]?.reason);

console.log("[7] 补保命卡也算值得改");
const allOffense = [
  { name: "stinger", rarity: "mythic" },
  { name: "light", rarity: "mythic" },
  { name: "claw", rarity: "epic" },
  { name: "sand", rarity: "rare" },
  { name: "peas", rarity: "common" },
];
const addGuard = chooseLoadout([
  { id: "b1", name: "starfish", rarity: "rare" },     // 低阶，但能保命
  { id: "b2", name: "stinger", rarity: "mythic" },
  { id: "b3", name: "light", rarity: "mythic" },
  { id: "b4", name: "claw", rarity: "epic" },
  { id: "b5", name: "sand", rarity: "rare" },
], allOffense, { slots: 5 });
check("全输出 → 会插入保命卡", addGuard.plan.some((p) => p.role === "heal"), JSON.stringify(addGuard.plan.map((p) => p.name)));
check("并给出『补保命卡』的理由",
  addGuard.changes.some((c) => c.reason === "补保命卡" || c.reason === "空位"),
  JSON.stringify(addGuard.changes.map((c) => c.reason)));

console.log("[8] 兜底");
// 背包一张都认不出来时，唯一安全的结论是"保持身上这套" —— 返回空计划等于把人脱光
const noBag = chooseLoadout([], cur);
check("背包认不出卡 → 保持现有搭配", noBag.plan.length === 5 && noBag.changes.length === 0, JSON.stringify(noBag.changes));
check("并说明是保持现状", noBag.reason.includes("保持"), noBag.reason);
check("空背包给出说明", chooseLoadout([]).reason.includes("没有可识别"), chooseLoadout([]).reason);
check("current 全是 null 也能算", chooseLoadout([{ id: "a", name: "rose", rarity: "rare" }], [null, null]).changes.length === 1);
check("没有名字的候选被丢掉", chooseLoadout([{ id: "x" }, { id: "y", name: "rose", rarity: "rare" }]).plan.length === 1);
check("slots=3 时只出 3 张",
  chooseLoadout(mixed, [], { slots: 3 }).plan.length === 3);

console.log("[9] 槽位坐标 → 像素框");
const fakeImg = { width: 1000, height: 500 };
const boxes = slotsToBoxes([[0.5, 0.5], [0.2, 0.8]], fakeImg, 64);
check("产出两个框", boxes.length === 2);
check("中心点正确", boxes[0][0] === 468 && boxes[0][1] === 218, JSON.stringify(boxes[0]));
check("框大小 = 64", boxes[0][2] - boxes[0][0] === 64);
check("边缘不会出负数", slotsToBoxes([[0.01, 0.01]], fakeImg, 64)[0].every((v) => v >= 0));

// ---------------------------------------------------------------- 安全闸
//
// 这一节比上面任何一节都重要：拖错卡**不可回滚**（把玩家的传说卡顶掉就没了），
// 而拖拽的依据是 VLM 的识别结果，一定会出错。所以这里要把"看不清就不动"钉死。
console.log("[10] 安全闸：看不清宁可不动，也不能拿玩家的好卡去赌");

const bag = [
  { index: 0, name: "stinger", rarity: "ultra" },
  { index: 1, name: "rose", rarity: "rare" },
  { index: 2, name: "peas", rarity: "common" },
];
const read = (name, rarity, empty = false) => (name ? { empty, name, rarity, role: roleOf(name) } : { empty, name: null, rarity: null, role: null });

// 空槽位 → 可以放心往里放
let pp = planToPicks([{ slot: 0, to: { name: "stinger", rarity: "ultra" }, reason: "空位" }], bag, [read(null, null, true)]);
check("空槽位 → 生成拖拽", pp.picks.length === 1 && pp.picks[0].from === 0 && pp.picks[0].to === 0, JSON.stringify(pp));

// 槽位上的卡认不出来 → 不动（最坏情况：把传说卡顶掉）
pp = planToPicks([{ slot: 0, to: { name: "stinger", rarity: "ultra" }, reason: "稀有度提升 rare → ultra" }], bag, [read(null, null)]);
check("原来那张认不出来 → 一项都不做", pp.picks.length === 0, JSON.stringify(pp.picks));
check("并且说明了原因", /认不出来/.test(pp.skipped[0]?.reason || ""), JSON.stringify(pp.skipped));

// 原来是哪张读出来了，但稀有度读不出来 → 不动（"-1 比谁都差"最容易误换）
pp = planToPicks([{ slot: 0, to: { name: "stinger", rarity: "ultra" }, reason: "稀有度提升 ? → ultra" }], bag, [read("claw", null)]);
check("读不出原卡稀有度 → 不做", pp.picks.length === 0, JSON.stringify(pp.picks));
check("原因写明了缺稀有度", /稀有度/.test(pp.skipped[0]?.reason || ""), JSON.stringify(pp.skipped));

// 但"补保命卡"是例外：原卡稀有度未知也值得换上治疗（这条是硬约束）
pp = planToPicks([{ slot: 0, to: { name: "rose", rarity: "rare" }, reason: "补保命卡" }], bag, [read("claw", null)]);
check("补保命卡不受稀有度未知影响", pp.picks.length === 1, JSON.stringify(pp.skipped));

// 背包里没有同一张 → 不动（否则不知道会拖出什么东西）
pp = planToPicks([{ slot: 0, to: { name: "light", rarity: "ultra" }, reason: "稀有度提升 rare → ultra" }], bag, [read(null, null, true)]);
check("背包里找不到目标卡 → 不做", pp.picks.length === 0, JSON.stringify(pp.picks));
check("原因写明找不到", /没找到/.test(pp.skipped[0]?.reason || ""), JSON.stringify(pp.skipped));

// 同名同阶必须精确对上：不能拿 common 的 peas 去冒充别的
pp = planToPicks([{ slot: 1, to: { name: "peas", rarity: "common" }, reason: "空位" }], bag, [read(null, null, true), read(null, null, true)]);
check("同名同阶精确定位到背包格", pp.picks[0]?.from === 2, JSON.stringify(pp.picks));

// 一次里同一格背包不能用两次
pp = planToPicks([
  { slot: 0, to: { name: "rose", rarity: "rare" }, reason: "补保命卡" },
  { slot: 1, to: { name: "rose", rarity: "rare" }, reason: "补保命卡" },
], bag, [read(null, null, true), read(null, null, true)]);
check("同一个背包格不会被拖两次", pp.picks.length === 1, JSON.stringify(pp.picks));
check("第二项说明了是被占用", /用掉|已经改过/.test(pp.skipped[0]?.reason || ""), JSON.stringify(pp.skipped));

// 同一个槽位被两条改动指向 → 只做第一条
pp = planToPicks([
  { slot: 0, to: { name: "rose", rarity: "rare" }, reason: "补保命卡" },
  { slot: 0, to: { name: "peas", rarity: "common" }, reason: "空位" },
], bag, [read(null, null, true)]);
check("同一槽位只改一次", pp.picks.length === 1, JSON.stringify(pp.picks));

// ---------------------------------------------------------------- 认卡
console.log("[11] 认卡：读不出名字 ≠ 格子是空的");
const tiny = { width: 8, height: 8, bpp: 3, colorType: 2, data: Buffer.alloc(8 * 8 * 3) };
const fakeVlm = (payload) => ({ call: async () => JSON.stringify(payload), extractJson: (t) => t });

let got = await identifyPetals(fakeVlm({ name: "rose", rarity: "rare" }), { model: "x" }, tiny, [[0, 0, 4, 4]]);
check("认出名字和稀有度", got[0]?.name === "rose" && got[0]?.rarity === "rare" && got[0]?.role === "heal", JSON.stringify(got));
check("有名字就不算空", got[0]?.empty === false);

got = await identifyPetals(fakeVlm({ name: null, rarity: null, empty: true }), { model: "x" }, tiny, [[0, 0, 4, 4]]);
check("明确说空 → empty", got[0]?.empty === true && got[0]?.name === null, JSON.stringify(got));

// 老格式/含糊回答：只给个 null 名字。**必须当成"有卡但看不清"**，
// 当成空位就会拿一张普通卡顶掉玩家的好卡。
got = await identifyPetals(fakeVlm({ name: null, rarity: null }), { model: "x" }, tiny, [[0, 0, 4, 4]]);
check("只给 null 名字 → 不算空", got[0]?.empty === false, JSON.stringify(got));

const boom = { call: async () => { throw new Error("network"); }, extractJson: (t) => t };
got = await identifyPetals(boom, { model: "x" }, tiny, [[0, 0, 4, 4], [0, 0, 4, 4]]);
check("VLM 抛异常 → null（不是 crash）", got.length === 2 && got.every((g) => g === null), JSON.stringify(got));

check("没有 VLM → 全部 null", (await identifyPetals(null, { model: "x" }, tiny, [[0, 0, 4, 4]])).every((g) => g === null));

// ---------------------------------------------------------------- 整条链路
//
// 这一节跑的是真会碰玩家资产的路径：开背包 → 认卡 → 算方案 → 拖拽。
// 用**真 PNG**（自己按像素画绿格子）当截图，把 core/page/VLM 全换成假的：
// 这样既能验证"拖了对的格子"，也能验证"该不拖的时候一次都不拖"。
console.log("[12] 端到端：真截图 + 假鼠标，验证拖的确实是该拖的那一格");

const { encodePng, decodePng } = await import("../../ego-browser-core/scripts/pixels.mjs");
const { autoEquip, RARITY_COLORS } = await import("./loadout.mjs");
const fs = await import("node:fs/promises");
const os = await import("node:os");
const path = await import("node:path");

// 1000x800 白底。**关键改动**：背包格、卡组格不再统一画绿，而是按"该格应当被识别出的稀有度"上色 ——
// 这一节要验收的就是"稀有度走像素底色"（loadout.mjs 的 RARITY_COLORS）：画什么颜色，识别就该报什么稀有度。
// 颜色顺序必须和下面 answers 的顺序对齐（deck 先 5 格、bag 后 3 格），否则识别出的稀有度会和 VLM 给的名字对不上。
const IMG_W = 1000, IMG_H = 800;
const shot = { width: IMG_W, height: IMG_H, bpp: 3, colorType: 2, data: Buffer.alloc(IMG_W * IMG_H * 3, 255) };
const TILE = 60;
function fillTile(tx, ty, rgb) {
  for (let y = ty; y < ty + TILE; y++)
    for (let x = tx; x < tx + TILE; x++) {
      const o = (y * IMG_W + x) * 3;
      shot.data[o] = rgb[0]; shot.data[o + 1] = rgb[1]; shot.data[o + 2] = rgb[2];
    }
}
// deck（卡组槽位，5 格）稀有度：rose=rare、sand=common×4 —— 与 answers[0..4] 一一对应
const deckRar = ["rare", "common", "common", "common", "common"];
// bag（背包，3 格）稀有度：stinger=mythic、claw=legendary、light=epic —— 与 answers[5..7] 一一对应
const bagRar = ["mythic", "legendary", "epic"];

const bagTiles = [[150, 660], [240, 660], [330, 660]];
const DECK = [[400, 730], [480, 730], [560, 730], [640, 730], [720, 730]];
DECK.forEach(([tx, ty], i) => fillTile(tx, ty, RARITY_COLORS[deckRar[i]]));
bagTiles.forEach(([tx, ty], i) => fillTile(tx, ty, RARITY_COLORS[bagRar[i]]));

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "loadout-test-"));
const shotPath = path.join(tmpDir, "shot.png");
await fs.writeFile(shotPath, encodePng(shot));

const LOADOUT = [[0.42, 0.86], [0.46, 0.86], [0.50, 0.86], [0.54, 0.86], [0.58, 0.86]];
const BAG_REGION = [120, 630, 420, 750];
// 故意只框住底部那一排（不含上方的背包格），模拟"模型圈的区域" —— 即使框得不完美，
// 后面的"按尺寸众数筛选"也会把混进来的小块剔掉。
const DECK_REGION = [380, 726, 800, 800];

// 注意：DEF 里**故意不再放 slotColor / slotBox** 这些"人工量出来的格子判据"。
// 现在"格子在哪儿"由 ego-ui-locate 现找（模型圈区域 + 像素定格子），
// 注册表里只留 openAt/closeAt 这种"按钮在哪"的提示，而且它们也只是提示。
const DEF = {
  backpack: { openAt: [0.021, 0.777], closeAt: [0.244, 0.6354], openWaitMs: 0 },
  ui: { loadoutSlots: LOADOUT },
  loadout: { slots: 5, minHeal: 1, maxUtility: 1, maxScan: 12, maxChanges: 3 },
};

/**
 * 假 VLM：**按提问内容分流**，而不是按调用顺序。
 *
 * 这是这次改造带来的必要变化：模型在流程里被问了四种不同的问题 ——
 *   ① "背包按钮在哪个框里"      → 回一个 box
 *   ② "底部那一排槽位在哪片区域" → 回一个 region
 *   ③ "背包里那片格子在哪片区域" → 回一个 region
 *   ④ "这个格子里是什么花瓣"     → 回 {name, rarity}（这张 crop 才是写死的答案序列）
 * 按顺序硬编码会在①上就把答案序列打乱，所以这里改成按提问分流。
 */
function smartVlm(answers) {
  let i = 0;
  return {
    call: async (_p, _b64, prompt) => {
      const t = String(prompt);
      if (t.includes('"region"')) {
        if (/卡组槽位/.test(t)) return JSON.stringify({ found: true, region: DECK_REGION, see: "屏幕底部有一排等距的槽位" });
        return JSON.stringify({ found: true, region: BAG_REGION, see: "背包里有一片方格" });
      }
      if (t.includes('"box"')) {
        if (/关闭/.test(t)) return JSON.stringify({ found: true, box: [230, 500, 265, 530], see: "右上角有个 ×" });
        return JSON.stringify({ found: true, box: [0, 590, 60, 650], see: "左下角有个背包图标" });
      }
      if (/面板\/弹窗/.test(t)) return JSON.stringify({ open: true, what: "背包面板" });
      // 「哪几张进主槽」—— 这里答 null，让链路走"退回纯代码排序"那条兜底路径
      if (t.includes('"primary"')) return JSON.stringify({ primary: null });
      return JSON.stringify(answers[i++] ?? { name: null, rarity: null });
    },
    extractJson: (t) => t,
  };
}
const seen = { clicks: [], drags: [] };
const fakeCore = {
  shot: async () => ({ screenshot: shotPath }),
  // 相对坐标 → 像素（真 core.at 就是这么干的；注册表里给的 openAt 是 0~1）
  at: async (page, fx, fy) => [Math.round(fx * IMG_W), Math.round(fy * IMG_H)],
  clickAt: async (page, fx, fy, label) => { seen.clicks.push({ fx, fy, label }); },
  dragAt: async (page, from, to, opts) => { seen.drags.push({ from, to }); return [from, to]; },
  dragEquipFast: async (page, from, to, opts) => { seen.drags.push({ from, to }); return [from, to]; },
};
// 开背包走的是"注册表坐标 → 直接点画布"，所以 fakePage 得有 mouse
const fakePage = {
  waitForTimeout: async () => {},
  mouse: {
    click: async (x, y, opts) => { seen.clicks.push({ x, y, label: (opts && opts.label) || "mouse.click" }); },
    move: async () => {}, down: async () => {}, up: async () => {},
  },
};

const curSlot = (name, rarity) => ({ name, rarity, empty: false, role: roleOf(name) });
const bagCard = (name, rarity) => ({ name, rarity, empty: false, role: roleOf(name) });

// 现役：1 号槽是稀有回血，2~5 号槽全是普通「sand」；背包里躺着 mythic stinger / legendary claw / epic light
const answers = [
  curSlot("rose", "rare"), curSlot("sand", "common"), curSlot("sand", "common"),
  curSlot("sand", "common"), curSlot("sand", "common"),
  bagCard("stinger", "mythic"), bagCard("claw", "legendary"), bagCard("light", "epic"),
];

// ① 预演：算出方案但一格都不拖
let eq = await autoEquip(fakePage, DEF, fakeCore, { key: "t", vlm: smartVlm(answers), provider: { model: "m" }, dryRun: true });
check("预演 → 认到 3 个背包花瓣", eq.log.some((l) => /背包可用花瓣 3\//.test(l)), JSON.stringify(eq.log));
check("预演 → 一次都没拖", seen.drags.length === 0, JSON.stringify(seen.drags));
check("预演 → 算出了要换的格子", eq.picks.length >= 1, JSON.stringify(eq.picks));
check("预演 → 关掉了背包", seen.clicks.some((c) => c.label === "关闭背包"), JSON.stringify(seen.clicks));
check("预演 → 计划里有 mythic 的 stinger", eq.plan.some((p) => p.includes("stinger")), JSON.stringify(eq.plan));

// ② 真换：只拖 picks 里那些格，而且是"从背包格拖到对应槽位"
seen.drags.length = 0;
eq = await autoEquip(fakePage, DEF, fakeCore, { key: "t", vlm: smartVlm(answers), provider: { model: "m" } });
check("真换 → 拖了若干次", seen.drags.length > 0, JSON.stringify(seen.drags));
check("真换 → 每个 pick 拖 1~3 次（含单步快拖重试）", seen.drags.length >= Math.min(eq.picks.length, 3) && seen.drags.length <= 3 * Math.min(eq.picks.length, 3), `drags=${seen.drags.length} picks=${eq.picks.length}`);
check("真换 → 目标槽位是卡组槽位坐标",
  seen.drags.every((d) => LOADOUT.some((s) => s[0] === d.to[0] && s[1] === d.to[1])), JSON.stringify(seen.drags));
check("真换 → 起点在背包格子附近",
  seen.drags.every((d) => bagTiles.some(([tx, ty]) => Math.abs(d.from[0] - (tx + 30) / IMG_W) < 0.01 && Math.abs(d.from[1] - (ty + 30) / IMG_H) < 0.01)),
  JSON.stringify(seen.drags));
check("真换 → 没有动 1 号槽（回血卡本来就对）",
  !eq.picks.some((p) => p.to === 0), JSON.stringify(eq.picks));

// ③ 读不出原卡名字 → 一次都不拖（这是最危险的情形：拖错就顶掉玩家的好卡）
//
// 应答序列现在是**三段**，别再只写两段（写了会静默串位）：
//   [0..4]  首轮认当前卡组的 5 个槽
//   [5..7]  「换大框 + 5 倍放大」补认（预算 idRetryCap=3，所以最多吃 3 条）
//   [8..10] 认背包里的 3 个花瓣
// 这里补认那 3 条**故意也给 null**：换了大框仍然认不出 → 这条用例才完整覆盖"安全方向"。
seen.drags.length = 0;
const blind = { empty: false, name: null, rarity: null };
eq = await autoEquip(fakePage, DEF, fakeCore, {
  key: "t",
  vlm: smartVlm([
    curSlot("rose", "rare"), blind, blind,
    blind, blind,
    blind, blind, blind,
    bagCard("stinger", "mythic"), bagCard("claw", "legendary"), bagCard("light", "epic"),
  ]),
  provider: { model: "m" },
});
check("原卡认不出来 → 一次都不拖", seen.drags.length === 0, JSON.stringify(seen.drags));
check("原卡认不出来 → 记下了被挡的项", eq.skipped.length > 0, JSON.stringify(eq.skipped));
check("原卡认不出来 → 说明了原因", /认不出来/.test(eq.reason) || eq.skipped.some((s) => /认不出来/.test(s.reason)), eq.reason);
check("认不出时**确实又问了模型一次**（换大框高倍）", eq.log.some((l) => /再让模型认一次/.test(l)), JSON.stringify(eq.log));
check("补认按 idRetryCap 封顶（4 个认不出，只补 3 个）", eq.modelReviews >= 3, String(eq.modelReviews));
check("补认失败也如实记账（0/3）", /0\/3 个认出来了/.test(eq.log.join("\n")), JSON.stringify(eq.log));

// ③b 补认**成功**的另一半 —— 这才是这层复核的价值所在。
//     第一次认不出的槽位会被一律当成"不动"（见 allowFill 的注释），而这个"不动"是**永久**的：
//     下一轮还是同一格、还是认不出，于是那格永远不参与决策，表现就是"装备一直不是最优解"。
//     所以补认成功之后，那个槽位必须重新进入决策，把该换的换掉。
seen.drags.length = 0;
eq = await autoEquip(fakePage, DEF, fakeCore, {
  key: "t",
  vlm: smartVlm([
    blind, curSlot("claw", "mythic"), curSlot("stinger", "legendary"),
    curSlot("light", "epic"), curSlot("rose", "rare"),
    curSlot("sand", "common"),                       // 补认：看清 1 号槽其实只是张普通「沙」
    bagCard("faster", "legendary"), bagCard("peas", "unusual"), bagCard("sand", "common"),
  ]),
  provider: { model: "m" },
});
check("补认成功 → 那个槽位重新进入决策（不再被永久冻结）", eq.picks.some((p) => p.to === 0), JSON.stringify(eq.picks));
check("补认成功 → 真的把普通「沙」换掉了", seen.drags.length > 0, JSON.stringify(seen.drags));
check("补认成功 → 账上记了复核次数", eq.modelReviews >= 1, String(eq.modelReviews));

// ④ 没有 VLM（比如没配 key）→ 连背包都不开
seen.clicks.length = 0;
eq = await autoEquip(fakePage, DEF, fakeCore, { key: "t" });
check("没有 VLM → 直接放弃", eq.attempted === false && eq.reason.includes("没有可用的 VLM"), eq.reason);
check("没有 VLM → 不开背包", seen.clicks.length === 0, JSON.stringify(seen.clicks));

// ⑤ 回归：模型说"这格是空的"时**默认不信**。
//    真机实测就是这么翻车的：它把 4 个「基本」全看成空格子，于是计划变成"往空格里放玫瑰"。
//    默认拒绝之后，这一轮应该一次都不拖。
seen.drags.length = 0;
const emptyClaim = [
  { empty: true, name: null, rarity: null }, { empty: true, name: null, rarity: null },
  { empty: true, name: null, rarity: null }, { empty: true, name: null, rarity: null },
  { empty: true, name: null, rarity: null },
  bagCard("stinger", "mythic"), bagCard("claw", "legendary"), bagCard("light", "epic"),
];
eq = await autoEquip(fakePage, DEF, fakeCore, { key: "t", vlm: smartVlm(emptyClaim), provider: { model: "m" } });
check("模型说是空位 → 默认一次都不拖", seen.drags.length === 0, JSON.stringify(seen.drags));
check("模型说是空位 → 日志里挑明了原因",
  eq.log.some((l) => /说是空的，没敢当真/.test(l)), JSON.stringify(eq.log));

// 显式允许（allowFill）才真的往"空位"里放 —— 给愿意先看几轮预演的玩家留的口子
seen.drags.length = 0;
eq = await autoEquip(fakePage, DEF, fakeCore, { key: "t", vlm: smartVlm(emptyClaim), provider: { model: "m" }, allowFill: true });
check("显式 allowFill → 才去填空位", seen.drags.length > 0, JSON.stringify(seen.drags));
check("allowFill 时目标就是空槽位", eq.picks.every((p) => p.to < 5), JSON.stringify(eq.picks));

// ⑥ 关键：**注册表里根本没量过卡组槽位坐标**时，也要能换装。
//    这是"把大部分操作交给模型"的直接验收：删掉 ui.loadoutSlots，整条链路必须还跑得通，
//    只不过槽位位置是现找的（模型圈区域 + 像素定每一格），而不是读注册表。
seen.drags.length = 0;
const DEF_NO_COORDS = {
  backpack: { openAt: [0.021, 0.777], closeAt: [0.244, 0.6354], openWaitMs: 0 },
  loadout: { slots: 5, minHeal: 1, maxUtility: 1, maxScan: 12, maxChanges: 3 },
};
eq = await autoEquip(fakePage, DEF_NO_COORDS, fakeCore, { key: "t", vlm: smartVlm(answers), provider: { model: "m" } });
check("⑥ 没量过坐标 → 槽位是现找的（slotSource=model）", eq.slotSource === "model", JSON.stringify({ s: eq.slotSource, why: eq.reason }));
check("⑥ 没量过坐标 → 照样能拖", seen.drags.length > 0, JSON.stringify({ drags: seen.drags, why: eq.reason }));
check("⑥ 拖的目标正是画面上那 5 个槽位（像素定出来的位置）",
  seen.drags.length > 0 && seen.drags.every((d) => DECK.some(([tx, ty]) =>
    Math.abs(d.to[0] - (tx + 30) / IMG_W) < 0.012 && Math.abs(d.to[1] - (ty + 30) / IMG_H) < 0.012)),
  JSON.stringify(seen.drags));
check("⑥ 与「量过坐标」时得到同一套结论（说明现找没有降低质量）",
  eq.picks.length > 0 && eq.plan.some((p) => p.includes("stinger")), JSON.stringify(eq.plan));

await fs.rm(tmpDir, { recursive: true, force: true });

console.log("[13] 回归：身上的保命卡不能被背包挤掉");
// 踩过的坑：候选池只算背包时，背包里没有更好的回血卡 → 保命卡的坑没人填，
// 于是"把 1 号槽的稀有回血换成传奇输出"被算成一次升级 —— 等于亲手拆掉自己的保命卡。
// 端到端测试第一次跑就是这个红的。身上的卡永远是合法选项。
const equipped = [
  { name: "rose", rarity: "rare" },
  { name: "sand", rarity: "common" },
  { name: "sand", rarity: "common" },
  { name: "sand", rarity: "common" },
  { name: "sand", rarity: "common" },
];
const noBetterHeal = chooseLoadout([
  { id: "b1", name: "stinger", rarity: "mythic" },
  { id: "b2", name: "claw", rarity: "legendary" },
], equipped, { slots: 5 });
check("计划里保住了 rose", noBetterHeal.plan.some((p) => p.name === "rose"), JSON.stringify(noBetterHeal.plan.map((p) => p.name)));
check("不碰 1 号槽", !noBetterHeal.changes.some((c) => c.slot === 0), JSON.stringify(noBetterHeal.changes.map((c) => c.slot)));
check("只把普通卡换下去", noBetterHeal.changes.every((c) => c.from?.name === "sand"), JSON.stringify(noBetterHeal.changes));

// 背包里真的有更好的回血卡时，仍然要换（硬约束不能被当成"永远不换"）
const betterHeal = chooseLoadout([{ id: "b1", name: "yucca", rarity: "mythic" }], equipped, { slots: 5 });
check("有更好的回血卡 → 计划换掉 rose", betterHeal.plan.some((p) => p.name === "yucca"), JSON.stringify(betterHeal.plan.map((p) => p.name)));
check("而且会给出改动", betterHeal.changes.some((c) => c.to?.name === "yucca"), JSON.stringify(betterHeal.changes.map((c) => c.reason)));

// 玩家自己摆的顺序和计划顺序不同，也不能因此判定"要换"
const shuffledCur = [
  { name: "sand", rarity: "common" },
  { name: "rose", rarity: "rare" },
  { name: "sand", rarity: "common" },
  { name: "sand", rarity: "common" },
  { name: "sand", rarity: "common" },
];
const sameSet = chooseLoadout([
  { id: "b1", name: "rose", rarity: "rare" },
  { id: "b2", name: "sand", rarity: "common" },
  { id: "b3", name: "sand", rarity: "common" },
  { id: "b4", name: "sand", rarity: "common" },
  { id: "b5", name: "sand", rarity: "common" },
], shuffledCur, { slots: 5 });
check("同一套卡只是位置不同 → 零改动", sameSet.changes.length === 0, JSON.stringify(sameSet.changes.map((c) => c.reason)));

console.log("[14] 回归：背包候选没带 id 也要能全部上场（选卡去重 bug）");
// 踩过的坑：autoEquip 推入背包候选时只给了 index、**没给 id**，
// chooseLoadout 按 id 去重 → 所有 id 都是 undefined → 第一张 heal 选中后 used={undefined}，
// 后面每一张都命中 used.has(undefined) 被当成"已用过"跳过 → 5 个槽只填了 1 张，
// 背包里的 mythic/legendary 一张都上不了，日志却报"计划上场 1 张"、毫无异常。
// 修复：池里 id 回退成 `bag:${index}`。这条用例刻意不传 id，专门钉住回退逻辑 ——
// 一旦把回退删掉，plan.length 会塌回 1，测试立刻红。
const bagNoId = [
  { index: 0, name: "rose", rarity: "rare" },       // 回血（保命卡）
  { index: 1, name: "stinger", rarity: "mythic" },   // 输出 / 神话
  { index: 2, name: "dandelion", rarity: "legendary" }, // 功能 / 传奇
  { index: 3, name: "peas", rarity: "epic" },        // 输出 / 史诗
  { index: 4, name: "rock", rarity: "rare" },        // 防御 / 稀有
];
const allBasic = [
  { name: "basic", rarity: "common" },
  { name: "basic", rarity: "common" },
  { name: "basic", rarity: "common" },
  { name: "basic", rarity: "common" },
  { name: "basic", rarity: "common" },
];
const allIn = chooseLoadout(bagNoId, allBasic, { slots: 5 });
const inNames = allIn.plan.map((p) => p.name);
check("没带 id 的背包卡也要填满 5 格（bug 会塌成 1 格）", allIn.plan.length === 5, `plan.length=${allIn.plan.length} ${JSON.stringify(inNames)}`);
check("5 张卡全在计划里", ["rose", "stinger", "dandelion", "peas", "rock"].every((n) => inNames.includes(n)), JSON.stringify(inNames));
check("保命卡 rose 没有因为去重 bug 被吃掉", allIn.plan.some((p) => p.name === "rose"), JSON.stringify(inNames));
check("神话 stinger 上场", allIn.plan.some((p) => p.name === "stinger"), JSON.stringify(inNames));
check("传奇 dandelion 上场", allIn.plan.some((p) => p.name === "dandelion"), JSON.stringify(inNames));
check("改动数=5（把身上 5 张基本卡全换掉）", allIn.changes.length === 5, `changes=${allIn.changes.length} ${JSON.stringify(allIn.changes.map((c) => c.reason))}`);
// 反向钉死：每一张的 id 都回退成了 bag:<index>，而不是 undefined
check("每张候选都拿到了唯一 id（无 undefined）", allIn.plan.every((p) => typeof p.id === "string" && p.id.startsWith("bag:")), JSON.stringify(allIn.plan.map((p) => p.id)));

// ---------------------------------------------------------------- [15] 稀有度：靠格子底色读（这次改造的核心）
console.log("[15] 回归：稀有度走像素底色，不再信模型回的 common");
{
  const { tileFillColor, rarityFromColor, identifyPetals } = await import("./loadout.mjs");

  // 造一张 64x64 的纯色图当"花瓣格子"，box 取整张。colorType/bpp 与 decodePng 输出一致。
  const mkTile = (rgb) => {
    const W = 64, H = 64;
    const img = { width: W, height: H, bpp: 3, colorType: 2, data: Buffer.alloc(W * H * 3, 255) };
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 3;
      img.data[o] = rgb[0]; img.data[o + 1] = rgb[1]; img.data[o + 2] = rgb[2];
    }
    return img;
  };
  const box = [0, 0, 64, 64];

  // ① 每个官方稀有度锚点都能被底色读出来 —— 这正是"换得上最高阶"的前提
  for (const [name, rgb] of Object.entries(RARITY_COLORS)) {
    const got = rarityFromColor(tileFillColor(mkTile(rgb), box)?.rgb);
    check(`底色 ${name} → 识别为 ${name}`, got === name, `got=${got}`);
  }

  // ② 面板底色（#6090d0）/ 空屏必须被排除：否则空槽位会被误判成稀有
  const panel = rarityFromColor(tileFillColor(mkTile([0x60, 0x90, 0xd0]), box)?.rgb);
  check("面板蓝 #6090d0 → 不认稀有度（null）", panel === null, `got=${panel}`);
  const white = rarityFromColor(tileFillColor(mkTile([255, 255, 255]), box)?.rgb);
  check("纯白背景 → 不认稀有度（null）", white === null, `got=${white}`);

  // ③ identifyPetals：模型回的稀有度与底色冲突时，**底色优先**（这正是修 bug 的关键）
  const blueTile = mkTile(RARITY_COLORS.rare);           // 靛蓝底 = rare
  const clashVlm = {
    call: async () => JSON.stringify({ name: "stinger", rarity: "mythic" }),
    extractJson: (t) => t,
  };
  const pet = await identifyPetals(clashVlm, { model: "m" }, blueTile, [box]);
  check("底色=rare、模型说=mythic → 取底色 rare", pet[0]?.rarity === "rare", JSON.stringify(pet[0]));
  check("raritySrc 标记为 color", pet[0]?.raritySrc === "color", JSON.stringify(pet[0]));
  check("名字仍来自模型（stinger）", pet[0]?.name === "stinger", JSON.stringify(pet[0]));

  // ④ 反过来：模型说 common、底色是 mythic → 取 mythic（修的就是"每格都读成 common"）
  const cyanTile = mkTile(RARITY_COLORS.mythic);
  const commonVlm = {
    call: async () => JSON.stringify({ name: "stinger", rarity: "common" }),
    extractJson: (t) => t,
  };
  const pet2 = await identifyPetals(commonVlm, { model: "m" }, cyanTile, [box]);
  check("底色=mythic、模型说=common → 取底色 mythic", pet2[0]?.rarity === "mythic", JSON.stringify(pet2[0]));
}

// ---------------------------------------------------------------- [16] 背包候选排序
console.log("[16] 回归：背包候选按底色稀有度排序（限量认名字时不能把高阶卡截在门外）");
{
  const { tileFillColor, rarityFromColor, rankBagTiles } = await import("./loadout.mjs");
  const W = 1000, H = 800;
  const img = { width: W, height: H, bpp: 3, colorType: 2, data: Buffer.alloc(W * H * 3, 255) };
  // 故意把"检测顺序"排成 common → unusual → legendary（高阶卡在最后），
  // 这正是真机会出现的顺序（检测顺序来自连通块尺寸/密度，与稀有度无关），
  // 不排序就会按这个顺序截断，legendary 直接进不了候选。
  const places = [[100, 100, RARITY_COLORS.common], [300, 100, RARITY_COLORS.unusual], [500, 100, RARITY_COLORS.legendary]];
  const tiles = [];
  for (const [tx, ty, rgb] of places) {
    for (let y = ty; y < ty + 60; y++) {
      for (let x = tx; x < tx + 60; x++) {
        const o = (y * W + x) * 3;
        img.data[o] = rgb[0]; img.data[o + 1] = rgb[1]; img.data[o + 2] = rgb[2];
      }
    }
    tiles.push({ rel: [(tx + 30) / W, (ty + 30) / H] });
  }
  tiles.push({ rel: [0.9, 0.9] });   // 该处是纯白底 → 读不出稀有度，必须排到最后

  const rarOf = (arr) => arr.map((t) => rarityFromColor(tileFillColor(img, slotsToBoxes([t.rel], img, 64)[0])?.rgb));
  const ranked = rankBagTiles(img, tiles, { boxSize: 64 });
  const rar = rarOf(ranked);

  check("排序后第一格是 legendary（原本排第三）", rar[0] === "legendary", JSON.stringify(rar));
  check("顺序 = legendary, unusual, common, 认不出的垫底", JSON.stringify(rar) === JSON.stringify(["legendary", "unusual", "common", null]), JSON.stringify(rar));
  check("排序不丢格子", ranked.length === tiles.length, `${ranked.length} vs ${tiles.length}`);
  check("只取前 2 格拿到的是最高阶那两张", rarOf(ranked.slice(0, 2)).join(",") === "legendary,unusual", JSON.stringify(rarOf(ranked.slice(0, 2))));
}

// ---- 可复用性：稀有度/角色规则必须能被注册表覆写，否则这套决策只能用在 florr 上 ----
// 换一个应用（别的游戏、或 auto model 的其他场景）时，只要在 def.loadout 里给一张表，
// 整套"自动装配"就该照搬过去，不必改一行代码。
console.log("[17] 可复用性：稀有度阶梯 / 角色词表 / 色板可被 def.loadout 覆写");
{
  // —— 一个假想的应用：稀有度只有三档，名字叫「铁/银/金」 ——
  const OTHER = {
    loadout: {
      rarities: ["iron", "silver", "gold"],
      rarityAlias: { 铁: "iron", 银: "silver", 金: "gold" },
      roleWords: { heal: ["药瓶"], defense: ["盾"], utility: ["靴"] },
      minHeal: 2,
      maxUtility: 0,
    },
  };
  const R = loadoutRules({}, OTHER);

  check("① 自定义稀有度阶梯能排序（金 > 银 > 铁）",
    rarityRank("金", R) > rarityRank("银", R) && rarityRank("银", R) > rarityRank("铁", R));
  check("② 不传 rules 时仍是 florr 阶梯（行为不变）",
    rarityRank("legendary") > rarityRank("common") && rarityRank("金") === -1);
  check("③ 自定义阶梯里 florr 的阶名应当认不出（不该串台）", rarityRank("mythic", R) === -1);

  check("④ 自定义角色词表生效：药瓶=heal、盾=defense、靴=utility",
    roleOf("大药瓶", R) === "heal" && roleOf("铁盾", R) === "defense" && roleOf("疾行靴", R) === "utility");
  check("⑤ 不传 rules 时角色判定仍是 florr 那套（玫瑰=heal）", roleOf("rose") === "heal");
  check("⑥ 自定义词表里没有的名字落回 offense", roleOf("长剑", R) === "offense");

  check("⑦ def.loadout 的 minHeal/maxUtility 被吃到", R.minHeal === 2 && R.maxUtility === 0);
  check("⑧ 没配时默认值不变（minHeal=1,maxUtility=1）",
    loadoutRules({}, {}).minHeal === 1 && loadoutRules({}, {}).maxUtility === 1);

  // 硬约束跟着走：自定义应用要 2 张保命卡，就真该留 2 张
  const plan = chooseLoadout(
    [
      { id: "b1", name: "长剑", rarity: "gold" },
      { id: "b2", name: "巨斧", rarity: "gold" },
      { id: "b3", name: "药瓶", rarity: "silver" },
      { id: "b4", name: "盾", rarity: "iron" },
      { id: "b5", name: "疾行靴", rarity: "gold" },
      { id: "b6", name: "匕首", rarity: "silver" },   // 多一张非功能卡，好让"功能卡限流"真的有得选
    ],
    [], { slots: 5, rules: R },
  );
  const roles = plan.plan.map((p) => roleOf(p.name, R));
  check("⑨ chooseLoadout 用上了自定义规则：保命卡留够 2 张",
    roles.filter((r) => r === "heal" || r === "defense").length >= 2, JSON.stringify(roles));
  check("⑩ maxUtility=0 时功能卡上不了场", !roles.includes("utility"), JSON.stringify(roles));
  check("⑩b 有得选时限流生效，空位用非功能卡补上", plan.plan.length === 5, JSON.stringify(plan.plan.map((p) => p.name)));

  // 色板覆写：另一个应用的格子底色应当按它自己的色板读
  const MY_COLORS = { low: [10, 10, 10], high: [250, 250, 250] };
  check("⑪ 自定义色板生效：近白 → high",
    rarityFromColor([248, 249, 250], { rarityColors: MY_COLORS }) === "high");
  check("⑫ 同一颜色在 florr 色板下读不出来（说明没串台）",
    rarityFromColor([248, 249, 250]) === null);
}

// ---------------------------------------------------------------------------
console.log("\n[18] 注册表不变量：卡组槽位数必须与槽位坐标数一致");
// 为什么专门钉这一条：florr 的卡组是**两排共 10 格**（上排 5 大槽 + 下排 5 小槽），
// 而 registry 曾经只给了上排 5 个坐标、loadout.slots 也写 5 —— 于是自动配装
// **只优化半副卡组**，下排 5 格永远没人管，表现就是"装备似乎不是最优解"。
// 而这个漏洞能躲过整套单测，正是因为没有任何一条约束把这两个数绑在一起。
// 这条不变量就是那个缺失的约束：以后加槽/减槽必须同时改两处。
try {
  const { registry, resolveGame } = await import("../../ego-game-registry/scripts/registry.mjs");
  const reg = await registry();
  const { def } = resolveGame(reg, "florr.io");
  const coords = def?.ui?.loadoutSlots || [];
  const nSlots = def?.loadout?.slots ?? coords.length;
  check(`loadout.slots(${nSlots}) === ui.loadoutSlots 坐标数(${coords.length})`, nSlots === coords.length,
    "两者不一致 → 配装只会管理前 N 格，其余格子无声无息地不被优化");
  check("florr 卡组是两排共 10 格（上排 5 大槽 + 下排 5 小槽）", coords.length === 10, `实际 ${coords.length}`);
  const ys = coords.map(([, y]) => y);
  check("槽位顺序是 row-major（上排 5 个在前、y 更小），与 readDeck 的下标一致",
    ys.length === 10 && ys.slice(0, 5).every((y) => y < ys[5]) && ys.slice(5).every((y) => y > ys[4]),
    JSON.stringify(ys));
} catch (err) {
  check("能读到注册表里的 florr 定义", false, String(err.message || err));
}

// ---------------------------------------------------------------------------
console.log("\n[19] 主槽 / 副槽：最强的卡必须落在主槽");
// 为什么专门钉这一条（玩家报的 bug）：florr 底部是**两排共 10 格**，上面一排 5 个大格子
// 才是主槽（会参战），下面一排 5 个带数字的小格子是副槽/备用栏（**完全不参战**）。
// 旧代码把 10 个槽位当成平铺列表，于是典型场景下最强的卡全被填进副槽：
//   主槽 5 格都被"已经在位"的旧卡按同名同阶对齐占住 → 副槽 5 格空着 →
//   leftover（背包里最强的那几张）按顺序填 spare，而 spare 是从下标 5 开始的。
const weak5 = ["basic", "rose", "peas", "rice", "sand"].map((n) => ({ name: n, rarity: "common" }));
const strong5 = [
  { id: "s1", name: "claw", rarity: "mythic" },
  { id: "s2", name: "stinger", rarity: "legendary" },
  { id: "s3", name: "light", rarity: "epic" },
  { id: "s4", name: "lightning", rarity: "rare" },
  { id: "s5", name: "dahlia", rarity: "rare" },
];
// 主槽 5 格装着旧卡，副槽 5 格空着
const deck10 = [...weak5.map((w) => ({ name: w.name, rarity: w.rarity })), null, null, null, null, null];
const r19 = chooseLoadout(strong5, deck10, { slots: 10, primary: 5 });
const a19 = assignSlots(r19.plan, deck10, { primary: 5 });
const inPrimary = a19.placed.slice(0, 5).map((p) => p && p.name);
const inSecondary = a19.placed.slice(5).map((p) => p && p.name);
check("最强的两张（mythic claw / legendary stinger）进了主槽",
  inPrimary.includes("claw") && inPrimary.includes("stinger"), JSON.stringify(inPrimary));
check("5 张高阶卡全部进了主槽", strong5.every((s) => inPrimary.includes(s.name)), JSON.stringify(inPrimary));
check("副槽一张高阶卡都没有", !strong5.some((s) => inSecondary.includes(s.name)), JSON.stringify(inSecondary));
check("主槽优先确实发生了对调", a19.primarySwaps === 5, String(a19.primarySwaps));
check("提出的改动覆盖全部 5 个主槽",
  a19.changes.filter((c) => c.slot < 5).length === 5, JSON.stringify(a19.changes.map((c) => c.slot)));
check("改动理由说清了是升级/补保命卡/主槽优先",
  a19.changes.slice(0, 5).every((c) => /稀有度提升|补保命卡/.test(c.reason)), JSON.stringify(a19.changes.map((c) => c.reason)));
// 幂等：把落位结果当成"已经装好"再算一遍，必须零改动（否则每轮都在搬卡）
const a19b = assignSlots(r19.plan, a19.placed.map((p) => ({ name: p.name, rarity: p.rarity })), { primary: 5 });
check("幂等：落位后再算一遍零改动", a19b.changes.length === 0, JSON.stringify(a19b.changes));
// primary >= 槽位数 = 不分主副 → 必须**完全**是老行为（这就是回归的对照面）
const a19c = assignSlots(r19.plan, deck10, { primary: 10 });
check("primary >= 槽位数时不生效（老行为：claw 落在下标 6）",
  a19c.primarySwaps === 0 && a19c.placed[6]?.name === "claw", JSON.stringify(a19c.placed.map((p) => p && p.name)));

// ---------------------------------------------------------------------------
console.log("\n[20] 主槽归属交给大模型（含校验与兜底）");
const plan20 = r19.plan;
check("编号合法 → 采纳", JSON.stringify(normalizePriority([0, 1, 2, 3, 4], plan20, { primary: 5 })) === "[0,1,2,3,4]");
check("个数不对 → 拒绝（绝不部分采纳）", normalizePriority([0, 1, 2], plan20, { primary: 5 }) === null);
check("有重复 → 拒绝", normalizePriority([0, 0, 1, 2, 3], plan20, { primary: 5 }) === null);
check("越界 → 拒绝", normalizePriority([0, 1, 2, 3, 99], plan20, { primary: 5 }) === null);
check("不是数组 / null → 拒绝", normalizePriority(null, plan20, { primary: 5 }) === null);
check("给名字也能认（模型有时会写花瓣名）",
  JSON.stringify(normalizePriority(["claw", "stinger", "light", "lightning", "dahlia"], plan20, { primary: 5 })) === "[1,2,3,4,0]",
  JSON.stringify(normalizePriority(["claw", "stinger", "light", "lightning", "dahlia"], plan20, { primary: 5 })));
const ord20 = orderPicks(plan20, [5, 6, 7, 8, 9]);
check("orderPicks：点名的排到最前（= 进主槽）", ord20.slice(0, 5).every((p, i) => p === plan20[5 + i]));
check("orderPicks：其余保持原顺序跟在后面", ord20.slice(5).every((p, i) => p === plan20[i]));
// 硬规则兜底：副槽里的回血**不生效**，所以"模型把唯一的治疗卡放副槽"必须被强制纠正
const guardLess = enforceGuardInPrimary(orderPicks(plan20, [1, 2, 3, 7, 8]), { primary: 5 });
check("模型把保命卡全放副槽 → 强制留一张在主槽", guardLess.forced === true);
check("强制后主槽里确实有回血/防御",
  guardLess.plan.slice(0, 5).some((p) => p.role === "heal" || p.role === "defense"),
  JSON.stringify(guardLess.plan.slice(0, 5).map((p) => `${p.name}/${p.role}`)));
check("模型本来就留了保命卡 → 不干预",
  enforceGuardInPrimary(orderPicks(plan20, [0, 1, 2, 3, 4]), { primary: 5 }).forced === false);

// 真调一次模型（用假 VLM）：① 给合法名单 → 采纳；② 给垃圾 → 退回纯代码
const fakeVlm20 = (reply) => ({ call: async () => JSON.stringify(reply), extractJson: (t) => t });
const box20 = slotsBBox(LOADOUT, shot, 80, 48);
check("slotsBBox 框住了整排槽位（含留白）", box20 && box20[2] > box20[0] && box20[3] > box20[1], JSON.stringify(box20));
const sp20 = await reviewSlotPriority(fakeVlm20({ primary: [5, 6, 7, 8, 9] }), { model: "x" }, shot, box20, plan20, { primary: 5 });
check("模型给了合法名单 → source=model", sp20.source === "model" && JSON.stringify(sp20.order) === "[5,6,7,8,9]", JSON.stringify(sp20));
const sp20b = await reviewSlotPriority(fakeVlm20({ primary: [0, 0, 1, 2, 3] }), { model: "x" }, shot, box20, plan20, { primary: 5 });
check("模型给了重复编号 → 退回纯代码", sp20b.source === "code" && sp20b.order === null, JSON.stringify(sp20b));
const sp20c = await reviewSlotPriority(fakeVlm20({ primary: null }), { model: "x" }, shot, box20, plan20, { primary: 5 });
check("模型答 null → 退回纯代码（不把『没答』当成反对）", sp20c.source === "code" && sp20c.order === null);
const sp20d = await reviewSlotPriority({ call: async () => { throw new Error("network"); }, extractJson: (t) => t }, { model: "x" }, shot, box20, plan20, { primary: 5 });
check("模型超时/抛异常 → 退回纯代码", sp20d.source === "code" && sp20d.order === null);
check("没有主副之分（primary >= 张数）→ 根本不问模型",
  (await reviewSlotPriority(fakeVlm20({ primary: [0, 1] }), { model: "x" }, shot, box20, plan20, { primary: 10 })).order === null);

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
