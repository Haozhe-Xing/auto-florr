// 🔴 2026-10-03：被测模块就在本文件**同一个目录**里，直接相对导入即可。
//    原来拼 ~/.workbuddy/skills/... 的绝对路径，WorkBuddy 不在就 import 不到。
const { parseAction, extractJson } = await import(new URL("./decide.mjs", import.meta.url).href);

let pass = 0;
let fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass += 1; console.log("  ✅ " + name); }
  else { fail += 1; console.log("  ❌ " + name + "  " + extra); }
};

// 1) 真实导致崩溃的形态：嵌套 stats 对象 + 多行
const nested = `{
  "screen": "ingame",
  "aim": [0.5, 0.5],
  "hold": 1500,
  "startAt": null,
  "clickAt": null,
  "stats": {
    "level": 2,
    "deathCause": null
  },
  "note": "攻击附近的敌人"
}`;
try {
  const a = parseAction(nested);
  ok("嵌套 stats 能解析", a.screen === "ingame" && a.stats.level === 2 && a.stats.deathCause === undefined, JSON.stringify(a));
} catch (e) { ok("嵌套 stats 能解析", false, String(e.message)); }

// 2) 带 ```json 围栏
try {
  const a = parseAction("```json\n" + nested + "\n```");
  ok("代码块围栏能解析", a.stats.level === 2);
} catch (e) { ok("代码块围栏能解析", false, String(e.message)); }

// 3) 尾逗号
try {
  const a = parseAction('{"screen":"dead","aim":[0.5,0.5],"hold":0,"stats":{"level":3,"deathCause":"工蚁",},"note":"死了",}');
  ok("尾逗号能解析", a.screen === "dead" && a.stats.deathCause === "工蚁");
} catch (e) { ok("尾逗号能解析", false, String(e.message)); }

// 4) 旧格式（没有 stats）仍要兼容
try {
  const a = parseAction('{"screen":"menu","aim":[0.5,0.5],"hold":0,"startAt":[0.53,0.51],"clickAt":null,"note":"菜单"}');
  ok("无 stats 的旧格式仍兼容", a.screen === "menu" && a.startAt[0] === 0.53 && Object.keys(a.stats).length === 0);
} catch (e) { ok("无 stats 的旧格式仍兼容", false, String(e.message)); }

// 5) note 里含花括号/引号，不能把括号数错
try {
  const a = parseAction('{"screen":"ingame","aim":[0.5,0.5],"hold":0,"clickAt":null,"note":"看到 { 和 } 还有 \\" 引号","stats":{"level":1}}');
  ok("字符串里的花括号不干扰配对", a.stats.level === 1);
} catch (e) { ok("字符串里的花括号不干扰配对", false, String(e.message)); }

// 6) 前后有废话
try {
  const a = parseAction("好的，这是结果：\n" + nested + "\n希望有帮助");
  ok("前后有闲聊文字也能抠出", a.stats.level === 2);
} catch (e) { ok("前后有闲聊文字也能抠出", false, String(e.message)); }

// 7) 脏 stats 要被丢掉（宁缺勿错）
try {
  const a = parseAction('{"screen":"ingame","aim":[0.5,0.5],"hold":0,"stats":{"level":"null","hp":null,"kills":7},"note":""}');
  ok("脏指标被过滤", a.stats.level === undefined && a.stats.hp === undefined && a.stats.kills === 7, JSON.stringify(a.stats));
} catch (e) { ok("脏指标被过滤", false, String(e.message)); }

// 8) 危险预判字段：正常解析
try {
  const a = parseAction('{"screen":"ingame","aim":[0.2,0.8],"hold":1500,"clickAt":null,"danger":0.85,"threat":"蜈蚣","stats":{"level":5},"note":"跑"}');
  ok("danger/threat 正常解析", a.danger === 0.85 && a.threat === "蜈蚣", JSON.stringify({ d: a.danger, t: a.threat }));
} catch (e) { ok("danger/threat 正常解析", false, String(e.message)); }

// 9) 向后兼容：老模型不返回 danger —— 必须当"安全"，绝不能反过来误判成危险
//    （否则避险逻辑会一直触发，角色站着不打了）
try {
  const a = parseAction('{"screen":"ingame","aim":[0.5,0.5],"hold":1500,"clickAt":null,"stats":{"level":2},"note":"打"}');
  ok("缺 danger 时不算危险（向后兼容）", a.danger === 0 && a.threat === "", JSON.stringify({ d: a.danger, t: a.threat }));
} catch (e) { ok("缺 danger 时不算危险（向后兼容）", false, String(e.message)); }

// 10) danger 越界 / 非数字：收敛到 0..1，非数字归 0
try {
  const a1 = parseAction('{"screen":"ingame","hold":0,"danger":5,"note":""}');
  const a2 = parseAction('{"screen":"ingame","hold":0,"danger":-2,"note":""}');
  const a3 = parseAction('{"screen":"ingame","hold":0,"danger":"high","note":""}');
  ok("danger 越界/非数字被收敛", a1.danger === 1 && a2.danger === 0 && a3.danger === 0,
     `5->${a1.danger} -2->${a2.danger} "high"->${a3.danger}`);
} catch (e) { ok("danger 越界/非数字被收敛", false, String(e.message)); }

// 11) threat 是对象/数组时不许变成 "[object Object]"
try {
  const a = parseAction('{"screen":"ingame","hold":0,"danger":0.9,"threat":{"a":1},"note":""}');
  ok("threat 非字符串被丢弃", a.threat === "" && a.danger === 0.9, JSON.stringify(a.threat));
} catch (e) { ok("threat 非字符串被丢弃", false, String(e.message)); }

// 12) 危险时 hold 仍受 0..3000 约束（避险靠 daemon 置 0，解析层只保证不越界）
try {
  const a = parseAction('{"screen":"ingame","hold":99999,"danger":0.9,"threat":"瓢虫群","note":""}');
  ok("危险时 hold 仍被夹到 3000", a.hold === 3000, String(a.hold));
} catch (e) { ok("危险时 hold 仍被夹到 3000", false, String(e.message)); }

// 13) 界面语言 `lang`（2026-09-23 事故后新增）
//     背景：florr 的界面语言存在 localStorage.florrio_lang，被外部改成 pt_BR 后整副卡组成葡语名，
//     而 loadout.mjs::ROLE_WORDS 只认中文+英文 → 所有卡退化成 offense → minHeal 被静默架空。
//     所以给模型一个"要改语言"的出口，但**只收规范值**，认不出的写法一律 null（宁可不改）。
const langCases = [
  ['{"screen":"ingame","aim":[0.5,0.5],"hold":0,"lang":"zh_CN"}', "zh_CN", "规范值"],
  ['{"screen":"ingame","aim":[0.5,0.5],"hold":0,"lang":"zh-CN"}', "zh_CN", "小模型写 zh-CN"],
  ['{"screen":"ingame","aim":[0.5,0.5],"hold":0,"lang":"zh"}', "zh_CN", "小模型只写 zh"],
  ['{"screen":"ingame","aim":[0.5,0.5],"hold":0,"lang":"中文"}', "zh_CN", "小模型写中文"],
  ['{"screen":"ingame","aim":[0.5,0.5],"hold":0,"lang":"english"}', "en", "小模型写 english"],
  ['{"screen":"ingame","aim":[0.5,0.5],"hold":0,"lang":"en-US"}', "en", "en-US"],
  ['{"screen":"ingame","aim":[0.5,0.5],"hold":0,"lang":"de_DE"}', null, "不认识的语种必须丢"],
  ['{"screen":"ingame","aim":[0.5,0.5],"hold":0,"lang":"null"}', null, "字符串 null 要当没填"],
  ['{"screen":"ingame","aim":[0.5,0.5],"hold":0,"lang":null}', null, "显式 null"],
  ['{"screen":"ingame","aim":[0.5,0.5],"hold":0}', null, "缺字段（老格式/兼容）"],
];
for (const [raw, want, why] of langCases) {
  try {
    const a = parseAction(raw);
    ok(`lang ${why} → ${want === null ? "null" : want}`, a.lang === want, `得到 ${JSON.stringify(a.lang)}`);
  } catch (e) { ok(`lang ${why}`, false, String(e.message)); }
}

// 14) 拾取目标 `pickup`（2026-09-23 玩家要求"拾取卡牌优先"后新增）
//     本作是**走上去自动拾取**，所以 pickup 只是一个"这一步在捡什么"的**声明**，
//     目前不改行为。于是它必须像坐标类字段一样：越界要夹、垃圾要丢、缺字段要 null，
//     绝不能因为一个手抖的坐标把角色指挥到危险的方向上。
const pickupCases = [
  ['{"screen":"ingame","aim":[0.3,0.4],"hold":0,"pickup":[0.31,0.42]}', [0.31, 0.42], "正常坐标"],
  ['{"screen":"ingame","aim":[0.3,0.4],"hold":0,"pickup":[1.9,-0.5]}', [1, 0], "越界要夹到 0..1"],
  ['{"screen":"ingame","aim":[0.3,0.4],"hold":0,"pickup":null}', null, "显式 null（此刻不捡）"],
  ['{"screen":"ingame","aim":[0.3,0.4],"hold":0}', null, "缺字段（老格式/兼容）"],
  ['{"screen":"ingame","aim":[0.3,0.4],"hold":0,"pickup":"0.3,0.4"}', null, "字符串 → 丢"],
  ['{"screen":"ingame","aim":[0.3,0.4],"hold":0,"pickup":[0.3]}', null, "只有一个数 → 丢"],
  ['{"screen":"ingame","aim":[0.3,0.4],"hold":0,"pickup":{}}', null, "对象 → 丢"],
  ['{"screen":"ingame","aim":[0.3,0.4],"hold":0,"pickup":["a","b"]}', [0, 0], "非数字 → 夹成 0（不崩）"],
];
for (const [raw, want, why] of pickupCases) {
  try {
    const a = parseAction(raw);
    const got = a.pickup;
    const same = want === null ? got === null : Array.isArray(got) && got[0] === want[0] && got[1] === want[1];
    ok(`pickup ${why}`, same, `得到 ${JSON.stringify(got)}`);
  } catch (e) { ok(`pickup ${why}`, false, String(e.message)); }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);