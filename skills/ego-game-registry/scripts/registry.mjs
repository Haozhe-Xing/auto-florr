// ego-game-registry —— 游戏定义与控制模型的唯一来源（纯数据 + 查询）。
//
// 职责边界：只回答"这个游戏是什么、怎么操作"，不碰浏览器、不做决策。
// 换游戏 = 改 games.json，不用动任何代码。

const SELF = decodeURIComponent(import.meta.url.replace(/^file:\/\//, ""));
const SCRIPTS_DIR = SELF.slice(0, SELF.lastIndexOf("/"));
export const SKILL_DIR = SCRIPTS_DIR.slice(0, SCRIPTS_DIR.lastIndexOf("/"));
export const GAMES_PATH = `${SKILL_DIR}/games.json`;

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

export async function registry() {
  return readJson(GAMES_PATH, { games: {} });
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
