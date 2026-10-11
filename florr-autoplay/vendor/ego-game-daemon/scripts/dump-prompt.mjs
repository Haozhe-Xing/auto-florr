// ego-game-daemon / dump-prompt.mjs —— 把**生产提示词全文**打出来（可选存盘）。
//
// 为什么需要它（2026-09-22 补）：
//   提示词原来是**每步现拼、从不落盘**的（`daemon.mjs` 里没有 dump 逻辑）。于是"我改的
//   prompt 到底长什么样"只能靠读源码在脑子里拼 —— 而提示词是由 `buildPrompt(def, opts)`
//   按 registry 的字段**条件拼接**的，同一段代码在**空 def** 和**真 def** 下产物完全不同
//   （实测 3197 字符/62 行 vs 4332 字符/70 行）。只看源码根本不知道线上跑的是哪一版。
//
//   ⚠️ 踩过的坑：`resolveGame(reg, name)` 返回的是 **`{key, def}` 包装**，
//     直接拿 `wrap.menuStartAt` 是 `undefined`（会以为注册表没填），必须取内层 `wrap.def`。
//
// 用法：
//   node dump-prompt.mjs                      # 打 florr.io 的提示词到 stdout
//   node dump-prompt.mjs --out /tmp/p.txt     # 同时存盘
//   node dump-prompt.mjs --game <key>
//   node dump-prompt.mjs --strategy farm --knowledge off    # 复现"某一步"的完整提示词

const SELF = decodeURIComponent(import.meta.url.replace(/^file:\/\//, ""));
const SCRIPTS_DIR = SELF.slice(0, SELF.lastIndexOf("/"));
const SKILL_DIR = SCRIPTS_DIR.slice(0, SCRIPTS_DIR.lastIndexOf("/"));
const SKILLS_ROOT = SKILL_DIR.slice(0, SKILL_DIR.lastIndexOf("/"));

const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };

const { registry, resolveGame } = await import(`${SKILLS_ROOT}/ego-game-registry/scripts/registry.mjs`);
const { buildPrompt } = await import(`${SKILLS_ROOT}/ego-vlm-decide/scripts/decide.mjs`);

const want = opt("--game", "florr.io");
const reg = await registry();
const resolved = resolveGame(reg, want);
// ⚠️ resolveGame 返回 {key, def} 包装 —— 取内层才是真定义
const key = resolved?.key || want;
const def = resolved?.def || resolved || {};

const opts = {};
const st = opt("--strategy", "");
if (st) opts.strategy = st;

const prompt = buildPrompt(def, opts);
console.log(`# 游戏: ${key}`);
console.log(`# def 字段: ${Object.keys(def).join(", ") || "(空)"}`);
console.log(`# menuStartAt = ${JSON.stringify(def.menuStartAt)}`);
console.log(`# 长度: ${prompt.length} 字符 / ${prompt.split("\n").length} 行`);
console.log(`# 注意: 这是**不带** knowledge / strategy 的基础版；线上每一步会再追加这两块`);
console.log("─".repeat(60));
console.log(prompt);

const out = opt("--out", "");
if (out) {
  const fs = await import("node:fs");
  fs.writeFileSync(out, prompt, "utf8");
  console.error(`\n[已写入] ${out}`);
}
