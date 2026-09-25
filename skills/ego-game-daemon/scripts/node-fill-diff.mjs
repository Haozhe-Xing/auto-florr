// ego-game-daemon / node-fill-diff.mjs —— **帧对差分**诊断工具：回答"同一个坐标，按压前后变了什么"。
//
// 为什么这个工具值得单独存在（2026-09-21 破案的关键手法）：
// 判断"天赋节点的哪一档能按"这类**因果问题**时，"哪一类看起来更像未投资"式的静态比较
// 反复把方向搞反（先后错过两次，见 SKILL.md「反复升级取消」那节）。真正一锤定音的是
// **对同一坐标做前后帧差分**：
//   `1789869373693-talent-open` → `1789869377145-talent-after`
//   节点 (417,566) 由 `[142,233,112]`(chroma 121 亮绿) 变成 `[116,143,108]`(chroma 35 暗绿)，
//   而同一次事件里点数 15→18→20 **上涨** ⇒ 「按发亮的节点 = 退点 + 变暗」⇒ 发亮 = 已投资。
//
// 用法：
//   node node-fill-diff.mjs <A.png> <B.png>
//   node node-fill-diff.mjs <A.png> <B.png> --all       # 连"没变的"也打出来
// 两帧都可以是绝对路径，或 `~/.workbuddy/ego-game-runs/florr.io/` 下的文件名。
//
// 输出：在 A 的候选节点坐标上比较填充色，只列出**真的变了**的那些（chroma 差 >= 8）。
// 一眼就能看出"这一按把哪一格从哪一档推到了哪一档"。

import fs from "node:fs";
import path from "node:path";
import { decodePng } from "../../ego-browser-core/scripts/pixels.mjs";
import { nodeFill, findNodeBlobs } from "./talents.mjs";

const RUNS = (process.env.HOME || "") + "/.workbuddy/ego-game-runs/florr.io";
const REG = JSON.parse(fs.readFileSync(new URL("../../ego-game-registry/games.json", import.meta.url), "utf8"));
const T = REG.games["florr.io"].talents, N = T.node;
const opts = { vividMin: T.nodeVividMin ?? 20, investedMax: T.nodeVividMax ?? 80 };

const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const showAll = process.argv.includes("--all");
if (args.length < 2) {
  console.error("用法: node node-fill-diff.mjs <A.png> <B.png> [--all]");
  process.exit(2);
}
const resolve = (p) => (p.includes("/") ? p : path.join(RUNS, p));
const [pa, pb] = args.map(resolve);
for (const p of [pa, pb]) {
  if (!fs.existsSync(p)) { console.error("找不到:", p); process.exit(2); }
}

const A = decodePng(fs.readFileSync(pa));
const B = decodePng(fs.readFileSync(pb));
if (A.width !== B.width) {
  console.error(`分辨率不同（${A.width} vs ${B.width}）→ 坐标对不上，差分无意义`);
  process.exit(2);
}

const show = (x) => (x.fill ? `[${x.fill.map((v) => String(v).padStart(3)).join(",")}] c=${String(x.chroma).padStart(3)} ${x.state}` : "(量不出)");
console.log(`A = ${path.basename(pa)}`);
console.log(`B = ${path.basename(pb)}`);

const blobs = findNodeBlobs(A, N).map((t) => ({ ...t, ...nodeFill(A, t, opts) }));
const by = (s) => blobs.filter((x) => x.state === s).length;
console.log(`A 的候选 ${blobs.length} 个：锁定 ${by("locked")} / 可投 ${by("fresh")} / 已投资 ${by("invested")}\n`);

let changed = 0;
for (const t of blobs) {
  const fa = nodeFill(A, { cx: t.cx, cy: t.cy, w: t.w, h: t.h }, opts);
  const fb = nodeFill(B, { cx: t.cx, cy: t.cy, w: t.w, h: t.h }, opts);
  const same = JSON.stringify(fa.fill) === JSON.stringify(fb.fill);
  // 只看**档位**变没变。填充色有微小差异但仍在同一档的（例如整块面板被点按高光压暗
  // 一瞬、108→53 这类，chroma 都是 0）**不算换档** —— 它们不影响"该不该按"的结论。
  const crossed = fa.state !== fb.state;
  if (!crossed && !showAll) continue;
  if (crossed) changed++;
  const tag = crossed ? "★换档" : " 同档";
  console.log(`  ${tag}  (${String(t.cx).padStart(4)},${String(t.cy).padStart(4)})  ${show(fa)}   →   ${show(fb)}`);
}
console.log(changed
  ? `\n共 ${changed} 个节点换了档。对照同一次事件的点数变化一起看，就能定出"哪一档能按"。`
  : `\n没有任何节点换档（这一按"什么都没发生"）。`);
