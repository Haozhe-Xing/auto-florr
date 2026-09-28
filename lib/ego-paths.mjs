// ego-paths.mjs —— 全项目唯一的「路径真相来源」（Node 侧）。
//
// 为什么需要它：早期脚本一律拼 `${HOME}/.workbuddy/skills/...`，等于把仓库**钉死在
// WorkBuddy 的安装目录**上 —— 换一台机器、或者根本没装 WorkBuddy，这些脚本就会
// 在 import 那一步直接炸掉。现在仓库自带 `skills/` 与 `florr-runs/`，按下面的优先级
// 解析之后，仓库自己就能跑：
//
//   1) 环境变量显式指定：EGO_SKILLS_DIR / EGO_RUNS_DIR
//   2) 仓库内自带目录：<repo>/skills、<repo>/florr-runs
//   3) 遗留 ~/.workbuddy/... —— 只为兼容既有数据，**不是运行依赖**
//
// 用法：
//   import { SKILLS_DIR, RUNS_DIR, importSkill } from "../lib/ego-paths.mjs";
//   const P = await importSkill("ego-browser-core", "pixels.mjs");
import { fileURLToPath } from "node:url";
import path from "node:path";
import fs from "node:fs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** 仓库根目录（本文件位于 <repo>/lib/ 下） */
export const REPO_ROOT = path.resolve(HERE, "..");

const HOME = process.env.HOME || "";

/** 返回第一个真实存在的目录；都不存在则返回最后一个（保持旧行为，让报错更直观） */
function firstExisting(...cands) {
  for (const c of cands) {
    if (c && fs.existsSync(c)) return c;
  }
  return cands[cands.length - 1];
}

/** 能力层（skills）目录 —— 代码依赖，默认指向仓库自带的那份 */
export const SKILLS_DIR = process.env.EGO_SKILLS_DIR
  ? path.resolve(process.env.EGO_SKILLS_DIR)
  : firstExisting(
      path.join(REPO_ROOT, "skills"),
      path.join(HOME, ".workbuddy/skills"),
    );

/** 运行数据目录（截图 / 日志 / state）—— 优先仓库内，兼容遗留 */
export const RUNS_DIR = process.env.EGO_RUNS_DIR
  ? path.resolve(process.env.EGO_RUNS_DIR)
  : firstExisting(
      path.join(REPO_ROOT, "florr-runs"),
      path.join(HOME, ".workbuddy/ego-game-runs"),
    );

/** 某个 skill 的 scripts 目录 */
export const skillDir = (name) => path.join(SKILLS_DIR, name, "scripts");

/** 便捷：import 仓库自带的某个 skill 模块（绝对路径，动态 import 稳） */
export const importSkill = (name, module) =>
  import(path.join(skillDir(name), module));

export { HOME };
