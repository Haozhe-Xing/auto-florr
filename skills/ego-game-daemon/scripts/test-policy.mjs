// ego-game-daemon / test-policy.mjs —— 注入提示词的「游戏策略」文本的回归护栏。
//
// 为什么要有：`ego-game-registry/games.json` 里每个游戏的 `policy` 会被**原样拼进每一步的
// 决策提示词**（见 decide.mjs 的 `def.policy` 分支）。它里面任何一条事实错误都会直接、持续地
// 改变模型行为 —— 而且**不报错、不告警、看板全绿**，只能靠事后翻日志才看得出来。
//
// 2026-09-30 就踩着一次：
//   policy 写着「死亡会把等级和花瓣清零，所以恋战 = 白玩」，RL 的死亡惩罚也据此定成 γ=4。
//   实测（2000 条命）「死亡→下一条命首次读到的等级」比值中位数 = 1.000，99 次里 48 次完全相同
//   （连续死 4 次的那几局等级一直是 26/26/26/26）；官方 Wiki（Flower 页）亦写明
//   "dropping no petals upon death in PVE"。**两条都不成立** —— 整个"恋战=白玩"的保守倾向
//   都是这条错误前提传染出来的。
//
// 这个文件只做一件事：把「policy 里不许再出现那条被推翻的前提」钉死。
// 跑法：node test-policy.mjs

import fs from "node:fs";

const REGISTRY = new URL("../../ego-game-registry/games.json", import.meta.url);

let pass = 0, fail = 0;
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name} ${extra}`); }
}

// —— 被推翻的前提：任何 policy 里都不许再出现这些说法 ——
// 清零      ：死亡把等级/花瓣清零（实测等级保留、PVE 不掉花瓣）
// 白玩      ：「恋战 = 白玩」这种把死亡说成一票否决的措辞
// 第一优先级是活着 ：把"活着"抬到压过一切的位置 —— 死亡既然只损失时间，它就不是第一优先级
const FORBIDDEN = [
  { re: /清零/, why: "死亡清零（等级/花瓣）—— 实测等级保留、PVE 不掉花瓣" },
  { re: /白玩/, why: "「恋战 = 白玩」—— 把死亡说成一票否决" },
  { re: /第一优先级是活着/, why: "把「活着」抬到压过一切 —— 死亡只损失时间，不是第一优先级" },
];

// —— 回归要求：florr.io 的 policy 必须把「死亡的真实代价」讲清楚 ——
const REQUIRED = [
  { re: /不掉[\s\S]{0,12}等级|等级[\s\S]{0,12}不掉/, why: "必须说明死亡不掉等级（否则又会滑回过度保守）" },
  { re: /不掉[\s\S]{0,8}花瓣/, why: "必须说明 PVE 死亡不掉花瓣" },
  { re: /46\s*秒/, why: "必须给出实测的死亡代价量级（停车 ~46 秒）" },
];

console.log("[1] games.json 可读、结构完整");
let reg = null;
try { reg = JSON.parse(fs.readFileSync(REGISTRY, "utf8")); } catch (e) { reg = null; }
check("games.json 能被 JSON.parse", reg !== null, String(reg));
check("有 games 表", !!(reg && reg.games && typeof reg.games === "object"), typeof reg?.games);

const games = (reg && reg.games) || {};
const keys = Object.keys(games);
check("至少注册了一个游戏", keys.length >= 1, String(keys.length));
check("florr.io 在注册表里", !!games["florr.io"], keys.join(","));

console.log("[2] 所有游戏的 policy 都不得包含被推翻的前提");
for (const k of keys) {
  const p = games[k]?.policy;
  if (typeof p !== "string") { check(`${k}: policy 缺失或非字符串（跳过内容检查）`, p === undefined, typeof p); continue; }
  for (const f of FORBIDDEN) {
    check(`${k}: policy 不含「${f.re.source}」（${f.why}）`, !f.re.test(p),
      (p.match(f.re) ? `命中：…${p.slice(Math.max(0, p.search(f.re) - 20), p.search(f.re) + 20)}…` : ""));
  }
}

console.log("[3] florr.io 的 policy 讲清了死亡的真实代价（本次修正的正面要求）");
const fp = games["florr.io"]?.policy || "";
check("policy 存在且够长（是一条完整策略而非占位）", fp.length > 200, String(fp.length));
for (const r of REQUIRED) {
  check(`policy 满足：${r.why}`, r.re.test(fp), `${r.re} 未命中`);
}
// 反面：不能一边说不掉等级、一边又把"保命"写成第一优先级
check("policy 不再把\"活着\"写成压过一切的第一优先级", !/第一优先级是活着/.test(fp));
check("policy 明确反对\"因怕死而缩手\"（否则等于换了措辞的旧行为）",
  /怕死/.test(fp) && /缩手/.test(fp), fp.slice(0, 80));

console.log("[4] 旧口径的残留痕迹（写死 γ=4 的地方）");
const RL_SRC = new URL("./rl.mjs", import.meta.url);
const rlSrc = fs.readFileSync(RL_SRC, "utf8");
check("rl.mjs 不再把 γ=4 当默认值（4 只出现在 DEATH_GAMMA_LEGACY 常量里）",
  !/gamma\s*:\s*w\.gamma\s*:\s*4/.test(rlSrc) && /DEATH_GAMMA_LEGACY\s*=\s*4/.test(rlSrc));
check("rl.mjs 用时间口径 deathGamma 折算（而不是常数）", /export function deathGamma\(/.test(rlSrc));
// 面板也曾经写死 γ=4：线上实际用 0.066，面板却显示"− 4·死亡"，比不显示更糟（看着像对的口径）。
const DASH_SRC = new URL("./dashboard.py", import.meta.url);
const dashSrc = fs.readFileSync(DASH_SRC, "utf8");
check("dashboard.py 不再写死 gamma: 4（改为读事件里 daemon 实际用的 gamma）",
  !/"gamma"\s*:\s*4/.test(dashSrc) && !/gamma:\s*4\s*\}/.test(dashSrc));
check("dashboard.py 透传事件里的 gamma 字段", /_lr_gamma/.test(dashSrc) && /"gamma":\s*_lr_gamma/.test(dashSrc));

console.log("[5] 效率流量纲对齐 + 离群拒绝的部署护栏（2026-10-01）");
// 背景：Δeff 未归一时，一次扫描观测比一条命大 1~2 个数量级，把 Q 拖到 19 分；
// 一次 3.37e33 的离群读数又把 Q.cautious 打成 −6.74e32。回归方式是"能跑但学错"，
// 不会报错，所以这里做源码级断言，防止有人把归一/拒绝悄悄摘掉。
check("rl.mjs 用 effToLevels 把 Δeff 归一成级当量（不是直接 β·Δeff）",
  /export function effToLevels\(/.test(rlSrc) && /effToLevels\(effGain/.test(rlSrc));
check("rl.mjs 里 lifeReward 的 eg 来自 effToLevels（而不是原始 Δeff）",
  /const eg = effToLevels\(/.test(rlSrc));
check("rl.mjs 有离群拒绝函数 effDeltaOk + 量级上限常量",
  /export function effDeltaOk\(/.test(rlSrc) && /export const EFF_DELTA_MAX\s*=/.test(rlSrc));
check("rl.mjs 有 Q 表清洗/口径迁移（sanitizeQ / migrateQ / RL_SCHEMA）",
  /export function sanitizeQ\(/.test(rlSrc) && /export function migrateQ\(/.test(rlSrc) && /export const RL_SCHEMA\s*=/.test(rlSrc));
const DAEMON_SRC = new URL("./daemon.mjs", import.meta.url);
const daemonSrc = fs.readFileSync(DAEMON_SRC, "utf8");
check("daemon.mjs 在扫描计奖前调用 effDeltaOk（物理可能性门）",
  /rl\.effDeltaOk\(/.test(daemonSrc));
check("daemon.mjs 丢弃离群观测时落 rl_scan_rejected 事件（可观测）",
  /"rl_scan_rejected"/.test(daemonSrc));
check("daemon.mjs 丢弃离群观测后仍推进基线 rlLastEff（自愈，不会永久锁死）",
  /rl_scan_rejected[\s\S]{0,1500}?rlLastEff\s*=\s*effNow/.test(daemonSrc));
check("daemon.mjs 载入 rl.json 时走 migrateQ（口径迁移/清洗），而不是直接 JSON.parse 就用",
  /rl\.migrateQ\(/.test(daemonSrc) && /rl_q_sanitized/.test(daemonSrc));
// ── TDZ 护栏：闸门全绿、daemon 却起不来 ──────────────────────────────────────
// 2026-10-01 真踩过：在 rl 初始化里 eager `await emit(...)`，而 `emit` 要到函数后半段才
// `const emit = async` —— JS 的 TDZ 让整轮启动直接抛
// `ReferenceError: Cannot access 'emit' before initialization`，日志只有一行、进程 code 1。
// 这类错误 `node --check` 查不出来、单测也跑不到（要真起进程），只能靠源码级顺序断言兜。
{
  const lines = daemonSrc.split("\n");
  const declLine = lines.findIndex((l) => /const emit = async/.test(l));
  check("daemon.mjs 里能找到 emit 的定义（护栏前提）", declLine > 0, String(declLine));
  // 只看**立即执行**的调用：runDaemon 函数体这一层（花括号深度 0）。
  // 深在别的函数/箭头函数里的 `await emit(...)`（比如 rlOnLifeEnd、ui_layout_provider）
  // 是"定义后被调用"的正常写法，不能误判。所以逐行维护花括号深度。
  const depthAt = (arr) => {
    const out = []; let d = 0;
    for (const l of arr) {
      out.push(d);
      const s = l.replace(/\/\/.*$/, "");                 // 粗略去掉行尾注释
      for (const ch of s) { if (ch === "{") d++; else if (ch === "}") d--; }
    }
    return out;
  };
  const depths = depthAt(lines);
  // ⚠️ 深度要**相对 runDaemon 函数体**算：整份文件的累计深度到函数体里已经是 1（或更多），
  //    拿绝对 0 去比会一条都抓不到 —— 这个护栏的第一版就是这么写成"永远绿"的。
  const fnLine = lines.findIndex((l) => /async function runDaemon/.test(l));
  const baseDepth = fnLine >= 0 ? depths[fnLine] + 1 : 1;
  check("能定位 runDaemon 函数体（护栏前提）", fnLine > 0, `line=${fnLine} baseDepth=${baseDepth}`);
  const eager = lines.slice(0, declLine)
    .map((l, k) => ({ l, k, d: depths[k] }))
    // 注释里会**提到** `await emit(...)`（本护栏的说明本身就写了），不能当代码抓
    .filter((x) => x.d === baseDepth && /await emit\(/.test(x.l) && !/^\s*(\/\/|\*|\/\*)/.test(x.l));
  check("emit 定义之前没有**立即执行**的 await emit(...)（否则 TDZ 崩在启动，日志只有一行）",
    eager.length === 0, eager.map((x) => `第${x.k + 1}行: ${x.l.trim().slice(0, 70)}`).join(" | "));
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
if (fail) { console.log("❌ test-policy 有失败"); process.exit(1); }
console.log("✅ test-policy 全部通过");
