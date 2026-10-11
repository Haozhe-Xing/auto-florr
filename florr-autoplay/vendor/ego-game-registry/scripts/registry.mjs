// ego-game-registry —— 游戏定义与控制模型的唯一来源（纯数据 + 查询）。
//
// 职责边界：只回答"这个游戏是什么、怎么操作"，不碰浏览器、不做决策。
// 换游戏 = 改 games.json，不用动任何代码。

const SELF = decodeURIComponent(import.meta.url.replace(/^file:\/\//, ""));
const SCRIPTS_DIR = SELF.slice(0, SELF.lastIndexOf("/"));
export const SKILL_DIR = SCRIPTS_DIR.slice(0, SCRIPTS_DIR.lastIndexOf("/"));
export const GAMES_PATH = `${SKILL_DIR}/games.json`;

// 运行时覆盖层：医生（dsh 自愈）的修复**只写这一层**，绝不改 games.json 源码。
//
// 为什么必须有这一层：自愈是"在线改参数"，而在线改参数最怕两件事 ——
//   1) 改坏了没法还原（源码被污染，只能靠 git 或记忆去猜原来是什么）；
//   2) 多个修复互相打架，最后谁也不知道当前值是谁设的。
// 覆盖层把"源码里的权威值"和"运行时试出来的实验值"彻底分开：
//   games.json 是 baseline，overrides.json 是 delta，回滚 = 删掉对应的键。
// 没设环境变量时默认指向 skill 目录下的 overrides.json；文件不存在就是空覆盖，零副作用。
export const OVERRIDES_PATH =
  process.env.DSH_REGISTRY_OVERRIDES || `${SKILL_DIR}/overrides.json`;

export async function fs() {
  return import("node:fs/promises");
}

async function readJson(path, fallback) {
  try {
    return JSON.parse(await (await fs()).readFile(path, "utf8"));
  } catch {
    return fallback;
  }
}

/** 只对**普通对象**递归合并；数组/标量按"覆盖层赢"整体替换。
 *  为什么数组不合并：games.json 里的数组是**有序步骤序列**（entry[].steps 之类），
 *  按下标合并会把"插入一步"和"改一步"混成一团，语义完全不可控。
 *  医生要改步骤序列就必须整段给出 —— 反而更好审计。 */
function deepMerge(base, over) {
  if (!over || typeof over !== "object" || Array.isArray(over)) return over === undefined ? base : over;
  const out = Array.isArray(base) ? base.slice() : { ...(base || {}) };
  for (const [k, v] of Object.entries(over)) {
    if (v === null) { delete out[k]; continue; }   // null = 显式删除这个键（回滚用）
    const b = out[k];
    out[k] = b && typeof b === "object" && !Array.isArray(b) && v && typeof v === "object" && !Array.isArray(v)
      ? deepMerge(b, v)
      : v;
  }
  return out;
}

/** 读注册表：games.json（baseline）＋ overrides.json（运行时 delta）。 */
export async function registry() {
  const base = await readJson(GAMES_PATH, { games: {} });
  const over = await readJson(OVERRIDES_PATH, null);
  if (!over) return base;
  // 覆盖层可以只写 {"games": {...}}，也可以顶层就是 {florr.io: {...}}（少套一层，写起来省事）
  const gamesOver = over.games || over;
  return { ...base, games: deepMerge(base.games || {}, gamesOver || {}) };
}

/** 精确 → 忽略大小写 → 包含匹配 → 直接是 URL。都失败就抛错并列出已知游戏。 */
export function resolveGame(reg, name) {
  const games = reg.games || {};
  const want = String(name || "").trim();

  const exact = games[want];
  if (exact) return { key: want, def: exact };

  const lower = want.toLowerCase();
  const ci = Object.keys(games).find((k) => k.toLowerCase() === lower);
  if (ci) return { key: ci, def: games[ci] };

  const partial = Object.keys(games).find((k) => k.toLowerCase().includes(lower));
  if (partial) return { key: partial, def: games[partial] };

  if (/^https?:\/\//i.test(want)) {
    return {
      key: want,
      def: { url: want, canvas: true, loadMs: 15000, entry: [], controls: {}, provisional: true },
    };
  }

  throw new Error(`未知游戏 "${want}"。已知：${Object.keys(games).join(", ")}；或直接给 URL。`);
}

/** 便捷：按名字直接拿到定义（内部会读注册表）。 */
export async function game(name) {
  const reg = await registry();
  return resolveGame(reg, name);
}

/** 列出所有已注册游戏，便于诊断。 */
export async function list() {
  const reg = await registry();
  const { STATE_PATH } = await import(`${siblingRoot()}/ego-browser-core/scripts/core.mjs`);
  const state = await readJson(STATE_PATH, {});
  return {
    games: Object.keys(reg.games || {}),
    gamesPath: GAMES_PATH,
    state,
  };
}

function siblingRoot() {
  return SKILL_DIR.slice(0, SKILL_DIR.lastIndexOf("/"));
}
