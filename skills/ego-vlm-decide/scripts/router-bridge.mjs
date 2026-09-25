// ego-vlm-decide / router-bridge.mjs —— 把 dsh 的 auto-model 调度器"软接"进决策层。
//
// 为什么做成**软依赖**：
//   调度器的真值在 ~/.dsh/skills/auto-model/（用户要求"真正的实现放在 dsh"），
//   但 ego-vlm-decide 是个独立插件，必须能在没有 dsh 的机器上照常跑。
//   所以这里只负责"找得到就接，找不到返回 null"，调用方退回原来的单点直连。
//
// 接上之后带来的三件事（原来都没有）：
//   ① 主模型卡住/超时/报错 → 自动换下一个模型重试，不再让整步决策挂掉；
//   ② 每个模型有并发上限，批量调用不会把网关打爆；
//   ③ 失败的模型进指数退避冷却，不会每次都先撞一遍南墙。

import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const SELF = decodeURIComponent(import.meta.url.replace(/^file:\/\//, ""));
const SCRIPTS_DIR = SELF.slice(0, SELF.lastIndexOf("/"));
const SKILL_DIR = SCRIPTS_DIR.slice(0, SCRIPTS_DIR.lastIndexOf("/"));
const HOME = process.env.HOME || "";

// 调度器实现：dsh 那份是唯一真值，其次才是技能目录里的自带副本。
const ROUTER_CANDIDATES = [
  `${HOME}/.dsh/skills/auto-model/scripts/router.mjs`,
  `${SCRIPTS_DIR}/router.mjs`,
];

// 模型池配置：优先 dsh 的（分了并发/权重/超时），退回本技能自带的 providers.json。
const CFG_CANDIDATES = [
  `${HOME}/.dsh/skills/auto-model/providers.json`,
  `${SKILL_DIR}/providers.json`,
];

async function firstExisting(paths, load) {
  for (const p of paths) {
    try {
      const v = await load(p);
      if (v) return { value: v, path: p };
    } catch {
      /* 换下一个候选 */
    }
  }
  return null;
}

let _cache; // undefined = 还没试过；null = 试过但没接上（别每次都去 import 一遍）

async function load() {
  if (_cache !== undefined) return _cache;

  // 新路径：走 dsh 能力注册表（dsh-interface 的 getCapability）。
  // 找到 model-router 能力 → 直接拿到 createRouter，无需硬编码路径。
  // dsh-interface 没装 / 能力解析失败时整段抛错，落入下方老路径，向后兼容。
  try {
    const capMod = await import(
      pathToFileURL(`${HOME}/.dsh/skills/dsh-interface/scripts/dsh-capabilities.mjs`).href
    );
    const createRouter = await capMod.getCapability("model-router");
    if (createRouter) {
      const cfg = await firstExisting(
        CFG_CANDIDATES,
        async (p) => JSON.parse(await readFile(p, "utf8"))
      );
      if (cfg) {
        // 线上走的就是这一条（日志里 routerPath = "dsh-capabilities:model-router"）。
        // mode 是**配置里的原值**（当前 providers.json 写的是 speed），只在配置缺 mode 时兜底 quality。
        // 为什么这样也安全：池里只有一个模型时三种 mode 完全等价。**加第二个模型前先看
        // auto-model/SKILL.md 的 ⚠️ —— speed 会把 ewma=null 的新模型当成"无限慢"永久雪藏。**
        const mode = cfg.value?.router?.mode || "quality";
        const router = createRouter(cfg.value, { mode });
        _cache = { router, mode, routerPath: "dsh-capabilities:model-router", cfgPath: cfg.path };
        return _cache;
      }
    }
  } catch {
    /* dsh-interface 未安装 → 退回老路径 */
  }

  // 老路径：按路径软查找（兼容未装 dsh-interface 的情况）
  const mod = await firstExisting(ROUTER_CANDIDATES, (p) => import(pathToFileURL(p).href));
  if (!mod) {
    _cache = null;
    return _cache;
  }
  const cfg = await firstExisting(CFG_CANDIDATES, async (p) => JSON.parse(await readFile(p, "utf8")));
  if (!cfg) {
    _cache = null;
    return _cache;
  }

  // 决策类调用是"画质敏感"的：理想是 quality 模式，否则全空闲时会退化成比延迟，
  // 又快又弱的小模型会永远中选（真机踩过，见 router.mjs 里 pick 的注释）。
  // ⚠️ 但这里只是**把配置里的值原样透传**：真正的取值由 providers.json 的 router.mode 决定
  //    （当前是 `speed`；池里只有一个模型时三种 mode 无差别，所以一直没暴露）。
  //    `|| "quality"` 只在配置**缺 mode** 时兜底。改动 mode 前先看 auto-model/SKILL.md 的 ⚠️。
  const mode = cfg.value?.router?.mode || "quality";
  const router = mod.value.createRouter(cfg.value, { mode });

  _cache = { router, mode, routerPath: mod.path, cfgPath: cfg.path };
  return _cache;
}

/** 拿到调度器；没有就返回 null。 */
export async function getRouter() {
  return (await load())?.router || null;
}

/**
 * 给调用方看的接线情况 —— 挂机日志会打出来，
 * 这样"到底有没有真的用上调度器"不用靠猜。
 */
export async function info() {
  const c = await load();
  if (!c) return { ok: false, reason: "没找到 dsh auto-model 调度器，走单点直连" };
  return {
    ok: true,
    mode: c.mode,
    routerPath: c.routerPath,
    cfgPath: c.cfgPath,
    attempts: c.router.defaults.attempts,
    pool: c.router.pool.map((e) => ({
      key: e.key, model: e.model, weight: e.weight,
      maxConcurrency: e.maxConcurrency, timeoutMs: e.timeoutMs,
    })),
  };
}

/** 把调度器给的池成员拼成一个能直接发请求的 provider。 */
export function providerFor(entry, fallback) {
  return {
    api: entry.api || fallback?.api,
    model: entry.model || fallback?.model,
    maxTokens: entry.maxTokens ?? fallback?.maxTokens,
    key: process.env.LOCAL_API_KEY || fallback?.key || "",
  };
}

/** 实时健康度，便于排查"是不是一直在用备胎"。 */
export async function stats() {
  const r = await getRouter();
  return r ? r.stats() : null;
}
