// ego-game-daemon / test-zones.mjs —— 地图/区域目录（zones.mjs）的回归测试。
//
// 为什么要有：区域目录是"给决策模型的参考系"——归一化把 OCR 噪声折错、或者等级适配判反
// （把"等级过高打不了怪"判成"适配"），都不会报错，只会让 bot 一直在错的区域空转/送死。
// 所以用答案已知的数据把它钉死。纯 Node 可跑，进 regress-gate。
//
// 跑法：node test-zones.mjs

import {
  ZONE_CATALOG, ZONE_TIER_RANK, ZONE_BY_ID,
  zoneById, normalizeZoneName, zoneStatus, zonesForLevel, nextUnlock,
  buildZoneBlock, buildZoneHint,
} from "./zones.mjs";

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}

console.log("[1] 目录完整性（id 唯一 / 必要字段 / tier 合法）");
check("目录非空且含花园", ZONE_CATALOG.length >= 10 && ZONE_BY_ID.has("garden"));
{
  const ids = ZONE_CATALOG.map((z) => z.id);
  check("id 唯一", new Set(ids).size === ids.length);
  check("每个区域都有 name / aliases / 合法 tier",
    ZONE_CATALOG.every((z) => z.name && Array.isArray(z.aliases) && z.aliases.length > 0
      && Object.prototype.hasOwnProperty.call(ZONE_TIER_RANK, z.tier)));
  check("attackMax 是数字或 null（不能是 undefined）",
    ZONE_CATALOG.every((z) => z.attackMax === null || Number.isFinite(z.attackMax)));
  check("recMin 是数字或 null", ZONE_CATALOG.every((z) => z.recMin === null || Number.isFinite(z.recMin)));
  check("花园的引擎级攻击上限 = 14（Wiki：15 级锁）", ZONE_BY_ID.get("garden").attackMax === 14);
  check("沙漠的引擎级攻击上限 = 29（Wiki：30 级锁）", ZONE_BY_ID.get("desert").attackMax === 29);
}
check("zoneById 未知 id → null", zoneById("nope") === null);

console.log("[2] normalizeZoneName —— 把自由文本 / OCR 变体折成目录 id");
check("中文精确：花园 → garden", normalizeZoneName("花园") === "garden");
check("英文精确：Garden / garden → garden", normalizeZoneName("Garden") === "garden" && normalizeZoneName("garden") === "garden");
check("副本：下水道 → sewers", normalizeZoneName("下水道") === "sewers");
check("副本：蚂蚁地狱 → anthell", normalizeZoneName("蚂蚁地狱") === "anthell");
check("沙漠 / 海洋 / 丛林 / 工厂", normalizeZoneName("沙漠") === "desert" && normalizeZoneName("海洋") === "ocean"
  && normalizeZoneName("丛林") === "jungle" && normalizeZoneName("工厂") === "factory");
// 真 ledger 里出现过的葡/法/西语 OCR 变体 —— 全是同一个「花园」
for (const v of ["Jardim", "Jardin", "Jardi", "jardin", "Jardn", "Jardii", "Jardoo", "Jardio", "Jardinière", "Jarti", "jardi", "Jardim.", "花园"]) {
  check(`OCR 变体 ${v} → garden`, normalizeZoneName(v) === "garden", String(normalizeZoneName(v)));
}
check("带尾巴的中文：练习场 001 → training", normalizeZoneName("练习场 001") === "training");
check("匿名记账名 区域#3 → null", normalizeZoneName("区域#3") === null && normalizeZoneName("区域1") === null);
check("空 / null / 未知 / 无 → null",
  normalizeZoneName("") === null && normalizeZoneName(null) === null
  && normalizeZoneName("null") === null && normalizeZoneName("未知") === null && normalizeZoneName("无") === null);
check("认不出的自由文本 → null（不硬塞最像的）", normalizeZoneName("水晶室") === null && normalizeZoneName("瓢虫") === null);
check("冥界 / 地狱 → hel", normalizeZoneName("冥界") === "hel" && normalizeZoneName("地狱") === "hel");
check("蚂蚁地狱不会被「地狱」抢走（先精确后宽松）", normalizeZoneName("蚂蚁地狱") === "anthell");

console.log("[3] zoneStatus —— 等级适配 / 等级过高 / 未解锁");
check("27 级的花园 = 等级过高（>14 打不了怪）", zoneStatus(27, "garden") === "overleveled");
check("10 级的花园 = 适配", zoneStatus(10, "garden") === "fit");
check("27 级的沙漠 = 适配（<=29）", zoneStatus(27, "desert") === "fit");
check("35 级的沙漠 = 等级过高（>29）", zoneStatus(35, "desert") === "overleveled");
check("5 级的蚂蚁地狱 = 未解锁（建议 10）", zoneStatus(5, "anthell") === "locked");
check("27 级的冥界 = 未解锁（建议 40）", zoneStatus(27, "hel") === "locked");
check("等级缺失 → unknown", zoneStatus(null, "garden") === "unknown");
check("未知 id → unknown", zoneStatus(27, "nope") === "unknown");

console.log("[4] zonesForLevel —— 27 级的分堆");
{
  const r = zonesForLevel(27);
  const fitIds = r.fit.map((z) => z.id);
  check("沙漠 / 海洋 / 丛林 在 fit", fitIds.includes("desert") && fitIds.includes("ocean") && fitIds.includes("jungle"));
  check("花园 / 训练场 在 overleveled", r.overleveled.map((z) => z.id).includes("garden")
    && r.overleveled.map((z) => z.id).includes("training"));
  check("白蚁地狱 / 黑蚁地狱 / 冥界 在 locked",
    ["termitehell", "blackanthell", "hel"].every((id) => r.locked.map((z) => z.id).includes(id)));
  check("三堆互不重叠且总数 == 目录长度",
    (r.fit.length + r.overleveled.length + r.locked.length + r.unknown.length) === ZONE_CATALOG.length);
}

console.log("[5] nextUnlock —— 下一片可解锁的新地图");
{
  const nu = nextUnlock(27);
  check("27 级 → 白蚁地狱（建议 35，差 8 级）", nu && nu.id === "termitehell" && nu.recMin === 35 && nu.gap === 8, JSON.stringify(nu));
  check("低等级（3 级）→ 蚂蚁地狱/下水道（建议 10，差 7）", nextUnlock(3).recMin === 10 && nextUnlock(3).gap === 7);
  check("高等级（100 级）→ 全解锁，null", nextUnlock(100) === null);
  check("等级缺失 → null", nextUnlock(null) === null);
}

console.log("[6] buildZoneBlock —— 注入决策模型的区域块");
{
  const blk = buildZoneBlock({ level: 27, currentRaw: "花园" });
  check("非空且含标题", blk.includes("【地图 / 区域】"));
  check("点明当前区域 + 等级过高打不了怪", blk.includes("花园") && blk.includes("打不了怪") && blk.includes("上限 14"));
  check("列出适合去的区域（沙漠/海洋/丛林）", blk.includes("沙漠(15+)") && blk.includes("海洋(20+)") && blk.includes("丛林(25+)"));
  check("列出未解锁区域（白蚁地狱 需35）", blk.includes("白蚁地狱(需35)"));
  check("点明下一片新地图 + 还差几级", blk.includes("下一片可解锁") && blk.includes("再升 8 级"));
  check("给出各区域必攒花瓣参考", blk.includes("各区域必攒花瓣"));
  check("等级缺失 → 空串（不编造）", buildZoneBlock({ level: null }) === "");
  const noCur = buildZoneBlock({ level: 27 });
  check("无当前位置也不报错、仍给出可去/未解锁", noCur.includes("适合去") && noCur.includes("还没解锁"));
  check("行数被 maxLines 限制", buildZoneBlock({ level: 27, currentRaw: "花园", maxLines: 12 }).split("\n").length <= 12);
}

console.log("[7] buildZoneHint —— 注入操控模型（3B）的短提示");
{
  check("等级过高：说明画面变暗不是死亡", buildZoneHint({ level: 27, currentRaw: "花园" }).includes("不是死亡"));
  check("适配：一句话带过", buildZoneHint({ level: 10, currentRaw: "花园" }).includes("等级适配"));
  check("未解锁：提示保命为先", buildZoneHint({ level: 5, currentRaw: "蚂蚁地狱" }).includes("保命为先"));
  check("认不出区域 → 空串", buildZoneHint({ level: 27, currentRaw: "水晶室" }) === "");
  check("区域名为空 → 空串", buildZoneHint({ level: 27, currentRaw: null }) === "");
}

console.log(`\n${fail === 0 ? "✅" : "❌"} test-zones: ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
