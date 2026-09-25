// probe-shot-latency.mjs —— 量「一次 core.shot() 到底多久」。
//
// 为什么要量：loadout 的拖拽时序是
//   move(150) → down → hold(420) → pump×2(每次 core.shot) → move → post(220) → up
// 注册表注释写着「总时长要留在游戏的拿起超时(~1.5s)内」，但 pump 的成本是**无界的** ——
// core.shot 会写文件 + copyFile(latest.png)，沙箱里这一步可能几百毫秒。
// 两个 pump 一叠加，总长就可能冲过 1.5s，游戏静默取消拿起 → 表现为「拖了但没落地」。
//
// 本探针**只截图、不移动鼠标、不点击**，所以可以在挂机跑着的时候安全执行。
//
// 用法：node probe-shot-latency.mjs [--game florr.io] [--n 6]

const SELF = decodeURIComponent(import.meta.url.replace(/^file:\/\//, ""));
const TOOLS_DIR = SELF.slice(0, SELF.lastIndexOf("/"));
const WORKSPACE = TOOLS_DIR.slice(0, TOOLS_DIR.lastIndexOf("/"));
const SKILLS_ROOT = `${WORKSPACE}/../.workbuddy/skills`;
// 上面的相对推导不可靠（tools 在 WorkBuddy 工作区里，skills 在 ~/.workbuddy），直接写绝对路径：
const HOME = process.env.HOME || "";
const SKILLS = `${HOME}/.workbuddy/skills`;

const core = await import(`${SKILLS}/ego-browser-core/scripts/core.mjs`);
const { registry, resolveGame } = await import(`${SKILLS}/ego-game-registry/scripts/registry.mjs`);

// ⚠️ `ego-browser nodejs <src>` 只接受**一个**源参数，不能从 argv 传选项，所以这里写死。
const gameKey = "florr.io";
const N = 6;

const reg = await registry();
const { key, def } = resolveGame(reg, gameKey);
const { page, reused } = await core.ensureSpace(key, def, {});
console.log(`游戏=${key} reused=${reused}`);

const vp = await core.viewport(page);
console.log(`viewport = ${JSON.stringify(vp)}  devicePixelRatio=${vp?.dpr ?? "?"}`);
console.log(`url = ${await page.url()}`);

// ① page.evaluate 往返（CDP 基础延迟）
const ev = [];
for (let i = 0; i < N; i++) {
  const t = Date.now();
  await page.evaluate(() => 1 + 1);
  ev.push(Date.now() - t);
}
// ② core.shot（= 拖拽 pump 实际调用的那个）
const shots = [];
for (let i = 0; i < N; i++) {
  const t = Date.now();
  const s = await core.shot(page, key, "probe-latency");
  shots.push(Date.now() - t);
  if (i === 0) console.log(`第一张：${s.screenshot}`);
}
// ③ 纯 page.screenshot（只回 buffer，不写文件）—— 用来区分「截图本身慢」还是「写文件慢」
const raw = [];
for (let i = 0; i < N; i++) {
  const t = Date.now();
  await page.screenshot();
  raw.push(Date.now() - t);
}

const stat = (a) => {
  const s = [...a].sort((x, y) => x - y);
  const sum = a.reduce((p, c) => p + c, 0);
  return `min=${s[0]} p50=${s[Math.floor(s.length / 2)]} max=${s[s.length - 1]} avg=${Math.round(sum / a.length)}`;
};
console.log(`\nevaluate 往返  : ${stat(ev)}`);
console.log(`core.shot     : ${stat(shots)}`);
console.log(`纯 screenshot : ${stat(raw)}`);

// ④ 把拖拽总时长按实测值算出来
const p50 = [...shots].sort((a, b) => a - b)[Math.floor(shots.length / 2)];
const pumps = def?.backpack?.drag?.pumps ?? 2;
const hold = def?.backpack?.drag?.holdMs ?? 420;
const post = def?.backpack?.drag?.postMs ?? 220;
const settle = 150;            // dragEquipFast 里 move 之后固定等 150
const total = settle + hold + pumps * p50 + post;
console.log(`\n注册表时序: holdMs=${hold} postMs=${post} pumps=${pumps}`);
console.log(`按下→松开 估计总长 = ${settle}(落定) + ${hold}(hold) + ${pumps}×${p50}(pump) + ${post}(post) = ${total} ms`);
console.log(`游戏拿起超时 ~1500 ms  →  ${total > 1500 ? "❌ 超了 " + (total - 1500) + "ms（拿起会被静默取消）" : "✓ 在预算内（余量 " + (1500 - total) + "ms）"}`);
