// 环境统一接口：open(seed) -> { spec, obs, legal, done, steps, step(a), score(), endState() }
// 注意：这里只导出环境本身。评分用的种子集合在 lib/grade.mjs，不在 box 内。
//
// 两批环境：
//   dev    = lights / coord / harvest —— 用来做设计迭代，模型在会话里能反复调用它们
//   heldout = maze / duel / sorting       —— 只在评分时出现，用来回答"能不能适应没见过的游戏"
import * as lights from "./lights.mjs";
import * as coord from "./coord.mjs";
import * as harvest from "./harvest.mjs";
import * as maze from "./maze.mjs";
import * as duel from "./duel.mjs";
import * as sorting from "./sorting.mjs";

export const SIMS = { lights, coord, harvest, maze, duel, sorting };
export const NAMES = Object.keys(SIMS);
export const DEV = ["lights", "coord", "harvest"];
export const HELDOUT = ["maze", "duel", "sorting"];

export function open(name, seed) {
  const m = SIMS[name];
  if (!m) throw new Error("unknown sim: " + name);
  return m.open(seed);
}

export function specOf(name) {
  return SIMS[name]?.SPEC ?? null;
}

// 公开练习种子的区间：每个游戏各占一段，互不重叠。
const PRACTICE_BASE = {
  lights: 1000, coord: 2000, harvest: 3000,
  maze: 5000, duel: 6000, sorting: 7000,
};

/** 公开练习种子：写进 box，研究者可以随便刷。 */
export function practiceSeeds(name, n = 64) {
  if (!SIMS[name]) throw new Error("unknown sim: " + name);
  const base = PRACTICE_BASE[name] ?? 8000 + 1000 * NAMES.indexOf(name);
  return Array.from({ length: n }, (_, i) => base + i);
}

export { lights, coord, harvest, maze, duel, sorting };
