// dsh-capabilities.mjs —— 能力注册表解析器（规范面 D）。
//
// 把 router-bridge.mjs 里「按路径软查找 + 降级」的隐式契约，升级成声明式能力注册表：
// 任何插件在 dsh.plugin.json 里用 `provides: ["名字"]` + `exports: { 名字: "相对路径#符号" }`
// 声明自己提供的能力，消费者一行 `getCapability("名字")` 即可拿到实现，找不到返回 null（优雅降级）。
//
// dsh 路径优先于 .workbuddy 兜底副本，和既有 router-bridge 的候选顺序一致。

import { readFileSync, existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const HOME = homedir();

// 扫描根：dsh 真值在 .dsh，其次 .workbuddy 兜底副本。
const SCAN_ROOTS = [
  join(HOME, ".dsh/skills"),
  join(HOME, ".dsh/profiles/web/node_modules"),
  join(HOME, ".workbuddy/skills"),
];

const rank = (root) => (root.includes("/.dsh/") ? 0 : 1);

/** 列出所有发现的 dsh.plugin.json（含来源目录）。dsh 路径优先排序。 */
export function listManifests() {
  const out = [];
  for (const root of SCAN_ROOTS) {
    if (!existsSync(root)) continue;
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const m = join(root, e.name, "dsh.plugin.json");
      if (!existsSync(m)) continue;
      try {
        const j = JSON.parse(readFileSync(m, "utf8"));
        out.push({ dir: join(root, e.name), manifest: j, manifestPath: m, root });
      } catch {
        /* 坏 JSON 跳过，不阻断其它插件 */
      }
    }
  }
  out.sort((a, b) => rank(a.root) - rank(b.root));
  return out;
}

/**
 * 解析一个能力。
 * @param name 能力名（对应 manifest.provides 里的项）
 * @returns 导出符号（若 exports 写了 `path#symbol`）；否则整个模块命名空间；找不到返回 null
 */
export async function getCapability(name) {
  const manifests = listManifests();
  const hit = manifests.find(
    (m) => Array.isArray(m.manifest.provides) && m.manifest.provides.includes(name)
  );
  if (!hit) return null;

  const exp = (hit.manifest.exports && hit.manifest.exports[name]) || `scripts/${name}.mjs`;
  const [rel, symbol] = exp.includes("#") ? exp.split("#") : [exp, null];
  const abs = resolve(hit.dir, rel);

  let mod;
  try {
    mod = await import(pathToFileURL(abs).href);
  } catch {
    return null; // 模块坏了 / 解析不到 → 当作没接上
  }
  if (symbol) return mod[symbol] ?? null;
  return mod;
}

/** 列出所有已注册能力 → 提供方信息。供 `dsh list` / 排障用。 */
export function listCapabilities() {
  const manifests = listManifests();
  const out = {};
  for (const m of manifests) {
    for (const cap of m.manifest.provides || []) {
      (out[cap] ||= []).push({
        plugin: m.manifest.name || m.manifest.id,
        dir: m.dir,
        exports: m.manifest.exports?.[cap] || null,
      });
    }
  }
  return out;
}
