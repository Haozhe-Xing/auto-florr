// test-noworkbuddy.mjs —— dsh 通道「不许再依赖 WorkBuddy 目录」的常驻哨兵（2026-10-03 新增）。
//
// 为什么值得单测：**这种依赖是静默的**。
//   ~/.workbuddy/skills 在装过 WorkBuddy 的机器上**一直存在**，所以写死它的代码在本地
//   全绿 —— 但它指向的是 WorkBuddy 那份**旧副本**：测的是旧代码、跑的是旧产物，
//   而"看起来一切正常"。等哪天 WorkBuddy 搬走/删掉，同一行代码立刻变成
//   "找不到模块"或"回落到空目录"，且报错看不出跟 WorkBuddy 有关（2026-10-02 实测）。
//
// 判据（只卡**真代码**）：
//   · 扫 ~/.dsh/skills 全部 .sh / .mjs / .py，跳过 *.bak* 快照
//   · 剥掉注释后再匹配 workbuddy：行首/空白后的 # 或 // 才算注释
//     （`"#fff"` 这种颜色字面量、`http://` 这种 URL 都不算，避免把真依赖误判成注释）
//   · 一行里剥完注释还剩 workbuddy ⇒ 红
//
// 文档（.md / SKILL.md）里的 `~/.workbuddy/...` 只是示例命令，不卡：
//   它们是给人照抄的，且 vendor 下的 SKILL.md 本来就是别处同步过来的原文。

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOME = os.homedir();
const ROOT = process.env.DSH_SKILLS_ROOT || path.join(HOME, ".dsh/skills");
const CODE_EXT = new Set([".sh", ".mjs", ".py"]);
// ⚠️ 必须是**路径形态**的 workbuddy（前面带 `.` 或 `/`），不能只匹配单词：
//    套件名 `test-noworkbuddy` 本身含 "workbuddy"，宽松匹配会把自己的名字判成依赖
//    （2026-10-03 当场踩到）。路径形态之外提到这个词（说明文字/套件名）都不算。
const PAT = /(\.workbuddy|\/workbuddy)/i;

let pass = 0;
let fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass += 1; console.log(`  ✓ ${name}`); }
  else { fail += 1; console.log(`  ✗ ${name}  ${extra}`); }
};

// 剥注释：只认"行首或空白之后的" # 或 //，颜色字面量和 URL 里的不算
// .mjs 还要剥 /** … */ 块注释的续行（` * …`）—— 不剥的话 JSDoc 里提到的旧路径会被当成真代码
const stripComment = (line, ext) => {
  if (ext === ".sh" || ext === ".py") return line.replace(/(^|\s)#.*$/, "$1");
  if (ext === ".mjs") {
    if (/^\s*(\/\*|\*)/.test(line)) return "";
    return line.replace(/(^|\s)\/\/.*$/, "$1");
  }
  return line;
};

const walk = (dir, out = []) => {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!e.name.includes(".bak")) walk(p, out); continue; }
    if (e.name.includes(".bak")) continue;              // 备份快照不算现役
    if (!CODE_EXT.has(path.extname(e.name))) continue;  // 只卡可执行代码
    out.push(p);
  }
  return out;
};

console.log("== dsh 通道不许再依赖 WorkBuddy 目录（真代码层面）==");
ok(fs.existsSync(ROOT), `扫描根存在：${ROOT}`);

const files = walk(ROOT);
// 扫描根写错 ⇒ 扫到 0 个文件 ⇒ 全绿 ⇒ 哨兵静默失效。所以必须卡"扫到了东西"。
ok(files.length >= 30, `确实扫到了现役代码文件（${files.length} 个）—— 防止扫描根写错导致静默通过`);

// 白名单：哨兵自己必然含 "workbuddy" 这个词（正则、提示文案、自检用的假样本）。
// 不把自己算进去 —— 否则它一诞生就把自己判红，等真出现依赖时这条又会被当噪声忽略掉。
const ALLOW = new Set(["test-noworkbuddy.mjs"]);

const hits = [];
for (const f of files) {
  if (ALLOW.has(path.basename(f))) continue;
  const ext = path.extname(f);
  const lines = fs.readFileSync(f, "utf8").split("\n");
  lines.forEach((raw, i) => {
    if (!PAT.test(raw)) return;
    if (PAT.test(stripComment(raw, ext))) {
      hits.push(`${path.relative(ROOT, f)}:${i + 1}  ${raw.trim().slice(0, 110)}`);
    }
  });
}

ok(hits.length === 0, `dsh 树里没有真代码层面的 WorkBuddy 路径（${hits.length} 处）`,
  hits.length ? "\n      " + hits.slice(0, 12).join("\n      ") : "");

// 反向对照：哨兵本身必须是活的 —— 故意造一行含 workbuddy 的代码，它得抓出来
{
  const probe = "const S = \"" + HOME + "/.workbuddy/skills\";";
  ok(PAT.test(stripComment(probe, ".mjs")), "哨兵自检：真代码里的 WorkBuddy 路径抓得出来");
  const asComment = "const S = \"x\"; // 不再拼 ~/.workbuddy/skills";
  ok(!PAT.test(stripComment(asComment, ".mjs")), "哨兵自检：行尾注释里提到不算（不误报）");
}

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
if (fail > 0) { console.log("❌ dsh 仍在代码层面依赖 WorkBuddy 目录"); process.exit(1); }
console.log("✅ dsh 通道对 WorkBuddy 零代码依赖");
