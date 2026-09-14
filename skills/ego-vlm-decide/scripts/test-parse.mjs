const { parseAction, extractJson } = await import(
  "/Users/claw/.workbuddy/skills/ego-vlm-decide/scripts/decide.mjs"
);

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

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
