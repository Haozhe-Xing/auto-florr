// ego-game-daemon / test-bfstandard.mjs —— 「用 betterflorr 作为标准」的口径回归测试。
//
// 为什么要有：标准写在注释里没人照着做，写进代码 + 钉上单测才算数。这里钉的是三件
// 从 betterflorr 真代码里抄回来的事实：
//   ① 等级读数的取法 = **锚点 'Lvl' + 紧跟抽数**，抽不到就 null（不猜）；
//      比它原实现多了两道：位数卡死（挡 'Lvl1234'→123）、单调不降（挡"升了级读数倒退"）。
//   ② 服务端协议**没有** level / rarity / inventory / xp 字段 —— 别再去协议里翻，
//      也别把"协议没这个字段"当成 bug 去修。
//   ③ `preventMultiLoginStatus` 是唯一能自动发现"被另一路顶号"的协议消息。
//
// 跑法：node test-bfstandard.mjs（纯 Node，无模型、无浏览器、不碰运行时）

import {
  LEVEL_ANCHOR, LEVEL_NUM_RE, SERVER_MESSAGE_TYPES, PROTOCOL_FIELDS_UNAVAILABLE,
  parseLevelFromText, parseLevelFromPieces, classifyServerMessage, onlinePeople, multiLoginCheck,
} from "./bfstandard.mjs";

let pass = 0, fail = 0;
const check = (name, cond, extra = "") => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra ? "  " + extra : ""}`); }
};

console.log("\n== betterflorr 标准：等级读数（锚点 + 抽数） ==");

{
  check("① 锚点后紧跟数字 → 抽出来", parseLevelFromText("Lvl12") === 12);
  check("① 锚点后允许一个空格", parseLevelFromText("Lvl 7") === 7);
  check("① 不带锚点的文本一律 null（不猜）",
    parseLevelFromText("78") === null && parseLevelFromText("蘑菇 12") === null);
  check("① 有锚点但后面没数字 → null（betterflorr 会撞上这类文本）",
    parseLevelFromText("Lvl") === null && parseLevelFromText("Lvl 级") === null);
  check("① 'Lvl1234' 必须拒掉 123 位（betterflorr 的 /\\d{1,3}/ 会截成 123）",
    parseLevelFromText("Lvl1234") === null);
  check("① 千位以上（4 位数）也拒掉，等级上限 999", parseLevelFromText("Lvl1000") === null);
  check("① 抽到 0 不是有效等级（等级从 1 起）", parseLevelFromText("Lvl0") === null);

  // 🔴 这条是 betterflorr 原实现的行为留档：它 `text.includes("Lvl")` 后任意位置抽数
  check("① 对照：betterflorr 原实现 'Lvlabc12' 也会抽到 12（这就是我们收紧的原因）",
    LEVEL_NUM_RE.exec("Lvlabc12") !== null);

  check("① 锚点常量逐字等于 betterflorr 的 includes(\"Lvl\")", LEVEL_ANCHOR === "Lvl");
}

console.log("\n== betterflorr 标准：等级只涨不跌（修它 `!playerLevel` 锁死一次就再不更新） ==");

{
  check("② 一串 fillText 文本里认出最后一个有效等级",
    parseLevelFromPieces(["采集 3", "Lvl28", "血量 100"]) === 28);
  check("② 升级后取到新值（原实现锁死在连接后第一次）",
    parseLevelFromPieces(["Lvl28", "Lvl29"], { prev: 28 }) === 29);
  check("② 读数倒退（假值）→ 丢，保留上一次",
    parseLevelFromPieces(["Lvl29", "Lvl27"], { prev: 29 }) === 29);
  check("② 一路都是垃圾值 → null，不硬凑",
    parseLevelFromPieces(["血量 100", "地图 花园"]) === null);
  check("② 空流 → null", parseLevelFromPieces([]) === null);
}

console.log("\n== betterflorr 标准：服务端协议到底有什么 / 没有什么 ==");

{
  // ① 协议里认过的消息类型，逐条对照抄回来的名单
  const seen = ["onlineppl", "chatter", "settime", "supersupersuper2",
    "backservercode", "preventMultiLoginStatus", "needupdate", "online"];
  check("③ 协议消息类型清单与插件分支逐条对齐",
    seen.every((t) => SERVER_MESSAGE_TYPES.includes(t)));
  check("③ 名单里没有 level/rarity/inventory/xp（协议给不了）",
    !SERVER_MESSAGE_TYPES.some((t) => /level|rarity|invent|xp/i.test(t)));

  const keys = Object.keys(PROTOCOL_FIELDS_UNAVAILABLE);
  check("③ 协议给不了等级，已留档", keys.includes("level"), keys.join(","));
  check("③ 协议给不了稀有度（byRarity 漂移的根因留档）", keys.includes("rarity"));
  check("③ 协议给不了背包（swept=0 时只能读到局部的根因留档）", keys.includes("inventory"));
  check("③ 协议给不了经验进度（只能从 HUD 经验条读）", keys.includes("xp"));

  // ② 分类
  const online = classifyServerMessage(JSON.stringify({ type: "onlineppl", content: { us: 120, eu: 88 } }));
  check("③ 分类在线人数消息", online.ok && online.type === "onlineppl");
  const chat = classifyServerMessage(JSON.stringify({ type: "chatter", content: { name: "a", chat: "hi" } }));
  check("③ 分类聊天消息", chat.ok && chat.type === "chatter");
  const bad = classifyServerMessage("{ oops");
  check("③ 非 JSON → ok=false 且 why 说清原因", !bad.ok && bad.why === "not-json");
  const unk = classifyServerMessage(JSON.stringify({ type: "zzz" }));
  check("③ 协议里没见过的类型 → ok=false（不明吞）", !unk.ok && unk.why === "unknown-type");
  const empty = classifyServerMessage("   ");
  check("③ 空帧 → ok=false, why=empty", !empty.ok && empty.why === "empty");

  // ③ 在线人数
  const p = onlinePeople({ type: "onlineppl", content: { us: 120, eu: 88, as: 61 } });
  check("③ 在线人数按区拆开读出来", p && p.us === 120 && p.eu === 88 && p.as === 61 && p.idk === null);
  check("③ 在线人数消息的其它类型 → null（不硬凑）", onlinePeople({ type: "chatter" }) === null);
  check("③ '在线 200人' 这种文案不是协议消息，抽不出区号",
    onlinePeople({ type: "onlineppl", content: { us: "120人" } }).us === null);
}

console.log("\n== betterflorr 标准：被顶号的自检口（对应「不要开两个 florr」） ==");

{
  const rejected = classifyServerMessage(JSON.stringify({
    type: "preventMultiLoginStatus", content: { allowed: false, reason: "另一处登录" },
  }));
  const r1 = multiLoginCheck(rejected);
  check("④ 服务端说拒绝 → rejected=true 且带原因", r1.rejected && /另一处登录/.test(r1.reason));

  const allowed = classifyServerMessage(JSON.stringify({
    type: "preventMultiLoginStatus", content: { allowed: true },
  }));
  check("④ 服务端说允许 → rejected=false", multiLoginCheck(allowed).rejected === false);

  const other = multiLoginCheck(classifyServerMessage(JSON.stringify({ type: "chatter" })));
  check("④ 不是这条消息 → 不误报（免得正常轮次一直红）", other.rejected === false);
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
