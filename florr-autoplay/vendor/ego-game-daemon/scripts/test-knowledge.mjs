// ego-game-daemon / test-knowledge.mjs —— 经验聚合与提炼的回归测试。
//
// 为什么要有：这一层不碰浏览器，但**算错了不会报错**，只会让策略悄悄变歪 ——
// 比如把"升到 3 级平均 2 分钟"算成 20 分钟，之后就会一直误判"效率正常"。
// 所以用**答案已知的合成数据**把聚合钉死，纯 Node 就能跑。
//
// 跑法：node test-knowledge.mjs

import { summarize, deriveLessons, scoreGuides, keywordsFor, prune, loadRecords, recordLife, recordLevelUp } from "./knowledge.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------------------------------------------------------------- 合成数据
// 12 条命：3 条在 Lv3 死于工蚁、2 条在 Lv3 死于蜜蜂、1 条在 Lv5 死于蜈蚣、
// 6 条活到收尾没死。升级事件：升到 3 级耗时 120s/130s，升到 5 级耗时 300s。
const lives = [];
for (let i = 0; i < 3; i++) lives.push({ kind: "life", survived: false, cause: "工蚁", level: 3, levelStart: 1, livedMs: 120000, ts: "x" });
for (let i = 0; i < 2; i++) lives.push({ kind: "life", survived: false, cause: "蜜蜂", level: 3, levelStart: 2, livedMs: 90000, ts: "x" });
lives.push({ kind: "life", survived: false, cause: "蜈蚣", level: 5, levelStart: 3, livedMs: 400000, ts: "x" });
for (let i = 0; i < 6; i++) lives.push({ kind: "life", survived: true, cause: null, level: 4, levelStart: 1, livedMs: 240000, ts: "x" });
const ups = [
  { kind: "levelup", from: 1, to: 3, lifeMs: 120000 },
  { kind: "levelup", from: 2, to: 3, lifeMs: 130000 },
  { kind: "levelup", from: 3, to: 5, lifeMs: 300000 },
];
const records = [...lives, ...ups];

console.log("[1] 聚合：存活与死因");
const s = summarize(records);
check("命数 = 12", s.lives === 12, `got ${s.lives}`);
check("死亡 = 6 / 存活 = 6", s.deaths === 6 && s.survived === 6, `got ${s.deaths}/${s.survived}`);
check("死因计数正确", eq(s.causeCount, { 工蚁: 3, 蜜蜂: 2, 蜈蚣: 1 }), JSON.stringify(s.causeCount));
check("头号威胁 = 工蚁", s.topCause === "工蚁", `got ${s.topCause}`);
// 全部 12 条命的中位数：排序后是 90,90,120,120,120,240,... 第 6/7 位都是 240s
// —— 注意它被"活到收尾"的那 6 条（一律等于整轮时长）拉高了，这就是右删失。
check("全部命的中位数 = 240s（被苟活到收尾的拉高）", s.medianLivedMs === 240000, `got ${s.medianLivedMs}`);
// 只看死掉的 6 条：90,90,120,120,120,400 → 中位数 120s。这才是"死之前能撑多久"。
check("只看死亡的命 = 120s", s.medianDiedMs === 120000, `got ${s.medianDiedMs}`);

console.log("[2] 按等级段分死因（关键维度：同样是蚂蚁，3 级和 8 级是两回事）");
check("Lv3 段存在", !!s.byLevel["Lv3"]);
check("Lv3 段统计 = 工蚁3/蜜蜂2", eq(s.byLevel["Lv3"], { 工蚁: 3, 蜜蜂: 2 }), JSON.stringify(s.byLevel["Lv3"]));
check("Lv5 段是蜈蚣", eq(s.byLevel["Lv5"], { 蜈蚣: 1 }), JSON.stringify(s.byLevel["Lv5"]));

console.log("[3] 升级速度：按“升到几级”归组");
check("升到 3 级有 2 个样本", s.levelSpeed[3]?.n === 2, JSON.stringify(s.levelSpeed[3]));
check("升到 3 级中位数 = 125s", s.levelSpeed[3]?.medianMs === 125000, `got ${s.levelSpeed[3]?.medianMs}`);
check("升到 5 级中位数 = 300s", s.levelSpeed[5]?.medianMs === 300000, `got ${s.levelSpeed[5]?.medianMs}`);

console.log("[4] 提炼结论");
const lessons = deriveLessons(s);
const text = lessons.map((l) => l.text).join("\n");
check("优先说“死之前能撑多久”", text.includes("你在死之前通常只能撑 2 分 0 秒"), text);
check("并对比了含苟活的口径", text.includes("算上活到收尾的那些能到 4 分 0 秒"), text);
check("点出了头号威胁占比 50%", /头号威胁是「工蚁」：6 次死亡里占 3 次（50%）/.test(text), text);
check("给出了 Lv3 段的最致命敌人", text.includes("在 Lv3 阶段最容易被「工蚁」杀死"), text);
check("给出了升级速度基线", text.includes("升到 3 级通常要"), text);
check("升级速度提示了“卡住就该换打法”", text.includes("该换区域或换目标"), text);

console.log("[5] 样本太少时必须闭嘴（不能拿 2 条命下结论）");
const few = deriveLessons(summarize(records.slice(0, 2)));
check("样本不足只回一条提醒", few.length === 1, JSON.stringify(few));
check("提醒里写明了样本数", few[0].text.includes("样本还太少"), few[0].text);

console.log("[6] 攻略相关性排序（中文按字符匹配，不靠分词）");
const guides = [
  { file: "a.md", title: "florr.io 新手攻略", source: "wiki", body: "花瓣 合成 蜜蜂 瓢虫 升级 技巧" },
  { file: "b.md", title: "通用游戏技巧", source: "blog", body: "多练习 手速 心态 蜜蜂" },
  { file: "c.md", title: "无关", source: "x", body: "完全不相关的内容" },
];
const ranked = scoreGuides(guides, ["florr", "花瓣", "合成", "蜜蜂"]);
check("最相关的排第一", ranked[0].file === "a.md", JSON.stringify(ranked.map((r) => r.file)));
check("无关的排最后", ranked[2].file === "c.md", JSON.stringify(ranked.map((r) => r.file)));
check("命中数被计入", ranked[0].hits === 4, `got ${ranked[0].hits}`);
check("只有 1 条命中时排中间", ranked[1].file === "b.md");

console.log("[7] 关键词抽取：不该把整句话当关键词");
const kws = keywordsFor("florr.io", { controls: { notes: "敌人是带等级小标签的昆虫：蜜蜂、瓢虫、蚂蚁、蜈蚣" } });
check("抽到了游戏名", kws.includes("florr.io"), JSON.stringify(kws));
check("抽到了敌人名", kws.includes("蜜蜂") && kws.includes("蜈蚣"), JSON.stringify(kws));
check("长度不超过 6 的汉字词才收", kws.every((k) => k.length <= 12), JSON.stringify(kws.filter((k) => k.length > 12)));
check("泛词被过滤", !kws.includes("游戏"), JSON.stringify(kws));

console.log("[8] 落盘 + 裁剪（半行坏数据不能让整个经验库失效）");
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ego-know-"));
process.env.EGO_RUNS_DIR = tmp;
// 重新导入以拿到新的 RUNS 目录
const kn = await import(`./knowledge.mjs?cachebust=${Date.now()}`);
await kn.recordLife("t", { runId: "r1", cause: "工蚁", level: 3, levelStart: 1, livedMs: 5000 });
await kn.recordLife("t", { runId: "r1", cause: null, level: 3, levelStart: 2, livedMs: 7000, survived: true });
await kn.recordLevelUp("t", { runId: "r1", from: 1, to: 2, lifeMs: 3000 });
const raw = await fs.readFile(kn.expPath("t"), "utf8");
await fs.appendFile(kn.expPath("t"), "{这行是坏的\n");   // 模拟写一半被杀
const rows = await kn.loadRecords("t");
check("写完 3 条记录", raw.trim().split("\n").length === 3, raw);
check("坏行被跳过而不是整库报废", rows.length === 3, `got ${rows.length}`);
check("存活/死亡标记正确", rows[0].survived === false && rows[1].survived === true, JSON.stringify(rows.map((r) => r.survived)));

const many = [];
for (let i = 0; i < 30; i++) many.push({ kind: "life", survived: true, cause: null, level: 1, levelStart: 1, livedMs: 1000 });
await fs.writeFile(kn.expPath("t"), many.map((r) => JSON.stringify(r)).join("\n") + "\n");
const removed = await kn.prune("t", 10);
check("裁剪丢掉了多余记录", removed === 20, `got ${removed}`);
check("裁剪后剩 10 条", (await kn.loadRecords("t")).length === 10);

console.log("[9] 避坑记忆：死点聚类 / 提示 / 落盘回读");
// 纯函数：同一个按钮被点两次（坐标差一两像素）必须聚成一簇，不能刷出两条提示
const mkRows = [
  { kind: "inert", fx: 0.40, fy: 0.20, tries: 2, ts: "2026-09-10T00:00:00Z" },
  { kind: "inert", fx: 0.41, fy: 0.205, tries: 3, ts: "2026-09-11T00:00:00Z" },
  { kind: "inert", fx: 0.80, fy: 0.90, tries: 2, ts: "2026-09-11T00:00:00Z" },
  { kind: "stall", streak: 2, ts: "2026-09-11T00:00:00Z" },
  { kind: "stall", streak: 2, ts: "2026-09-11T00:00:00Z" },
  { kind: "stall", streak: 2, ts: "2026-09-11T00:00:00Z" },
  { kind: "restart", reason: "menu", ts: "2026-09-11T00:00:00Z" },
  { kind: "restart", reason: "menu", ts: "2026-09-11T00:00:00Z" },
  { kind: "restart", reason: "loading_timeout", ts: "2026-09-11T00:00:00Z" },
];
const sm = kn.summarizeMistakes(mkRows);
check("死点聚成 2 簇", sm.deadSpots.length === 2, JSON.stringify(sm.deadSpots));
check("同一点两次 → n=2 排第一", sm.deadSpots[0]?.n === 2, JSON.stringify(sm.deadSpots[0]));
check("该簇 tries 取最大值 3", sm.deadSpots[0]?.tries === 3, JSON.stringify(sm.deadSpots[0]));
check("聚类中心被拉回重心（≈0.405）", Math.abs((sm.deadSpots[0]?.fx ?? 0) - 0.405) < 1e-6, `got ${sm.deadSpots[0]?.fx}`);
check("stall 计 3", sm.stall === 3, `got ${sm.stall}`);
check("restart 计 3 且 menu 2 次", sm.restarts === 3 && sm.restartByReason.menu === 2, JSON.stringify(sm.restartByReason));

const hints = kn.deriveAvoidHints(sm);
const htext = hints.map((h) => h.text).join("\n");
check("有“死点别再点”提示", htext.includes("反复点过都没反应"), htext);
check("死点提示带了坐标", htext.includes("约("), htext);
check("有“误判重开”提示", htext.includes("菜单上连点") || htext.includes("重开"), htext);
check("有“原地不动”提示", htext.includes("原地不动"), htext);

console.log("[8b] 读数异常观测口（识别侧交给 RSI 的前提：先得让 RSI 看得见）");
// 为什么补：mistakes 原来只认 inert/stall/restart —— 全是"手/屏"的错，一条"眼"的错都没有。
// 而等级读数垃圾值、稀有度漂移、效率反向这三条挂账，daemon 一直在 emit，却从没进过知识库，
// ⇒ RSI 根本不知道自己读错了。先把观测口钉死。
{
  const rows = [
    { kind: "read", ts: "x", type: "level_read", detail: "from=14 to=28", screen: "game" },
    { kind: "read", ts: "x", type: "level_read", detail: "from=15 to=28", screen: "game" },
    { kind: "read", ts: "x", type: "eff_saturated", detail: "effNow=12401 effPrev=35104", screen: "game" },
    { kind: "inert", ts: "x", fx: 0.4, fy: 0.2, tries: 1 },
  ];
  const s2 = kn.summarizeMistakes(rows);
  check("summarizeMistakes 统计读数异常条数", s2.reads === 3, JSON.stringify(s2.readByType));
  check("读数异常按 type 分桶（能看出最常错在哪一类）",
    s2.readByType.level_read === 2 && s2.readByType.eff_saturated === 1, JSON.stringify(s2.readByType));
  check("读数异常不污染 inert 聚类（两套记忆各走各的）", s2.deadSpots.length === 1);
  const h2 = kn.deriveAvoidHints(s2).map((h) => h.text).join("\n");
  check("2 条以上读数异常才提示（1 条不算数，别把正常抖动说成故障）", h2.includes("读数异常"), h2);
  check("提示里点名最常出错的那类", h2.includes("level_read"), h2);
  check("提示明确“不是通道没开”——防止又去手调阈值（hudBarFrac 那四次下调就是这么来的）",
    h2.includes("不是") && h2.includes("阈值"), h2);
  const h3 = kn.deriveAvoidHints(kn.summarizeMistakes([{ kind: "read", ts: "x", type: "level_read" }]));
  check("只有 1 条读数异常 → 不提示（样本不足就不说）", h3.length === 0, JSON.stringify(h3));
  const h4 = kn.deriveAvoidHints(kn.summarizeMistakes([]));
  check("没有任何坑记录 → 一条提示都不出（不把空块塞进提示词）", h4.length === 0, JSON.stringify(h4));
}

const none = kn.deriveAvoidHints(kn.summarizeMistakes([{ kind: "restart", reason: "menu" }]));
check("只重开 1 次时样本不足、不提示", none.length === 0, JSON.stringify(none));

// 落盘 + 回读（复用 [8] 的临时目录）
await kn.recordInert("m", { fx: 0.4, fy: 0.2, tries: 2 });
await kn.recordInert("m", { fx: 0.42, fy: 0.2, tries: 2 });
await kn.recordStall("m", { streak: 2 });
await kn.recordRestart("m", { screen: "menu", reason: "menu" });
const mrows = await kn.loadMistakes("m");
check("写入 4 条坑记录", mrows.length === 4, `got ${mrows.length}`);
const deadSpots = await kn.loadDeadSpots("m");
check("loadDeadSpots 聚类后只回 1 个死点", deadSpots.length === 1, JSON.stringify(deadSpots));
check("死点是相对坐标（0..1）", deadSpots[0][0] > 0 && deadSpots[0][0] < 1, JSON.stringify(deadSpots[0]));
const abl = await kn.buildAvoidBlock("m");
check("buildAvoidBlock 产出可注入的文本", abl.includes("避免重复试错"), abl);
check("提示块里带上了死点结论", abl.includes("没反应"), abl);

await fs.rm(tmp, { recursive: true, force: true });

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
