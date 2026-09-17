// dsh-doctor.mjs —— 装好之后的**一致性体检**（规范面 A/B/C 的运维侧）。
//
// 为什么需要它：dsh 的加载链路是「清单 → node_modules 实体 → cordis.patch.yml 启用条目
// → 运行中进程」四段，任何一段断了都**不会报错**，只是静默地不生效。历史事故正是在这里：
//   · Loader 条目还在，但它指向的 node_modules 目录已被清空 → 面板无声消失；
//   · demo-panel 注销失败，127.0.0.1:9000 残留在回环白名单里 → 谁也不敢删；
//   · patch 改对了，但运行中的进程没刷新 → 配置「看起来对」却不生效。
// `dsh doctor` 把这四段逐一对齐，把静默故障变成可见的 FAIL/WARN。
//
// 只读：本模块不写任何文件、不改任何设置。唯一的外部动作是 `--runtime` 时的 settings.get。

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { listManifests } from "./dsh-capabilities.mjs";
import * as reg from "./dsh-register-lib.mjs";

const HOME = homedir();
const NODE_MODULES = join(HOME, ".dsh/profiles/web/node_modules");

// ─────────────────────── 解析 cordis.patch.yml（YAML-lite，无依赖） ───────────────────────

/**
 * 解析 Loader 条目。只关心三件事：id、name、是否被禁用。
 * 兼容两种写法：
 *   1) 顶层条目     `- id: obsidian` + 缩进 2 的 `disabled: true`
 *   2) insert 子条目 `- insert:` 下缩进 4 的 `    - id: florr-dashboard` + `      name: …`
 * @returns {Array<{id:string,name:string,disabled:boolean,nested:boolean,line:number}>}
 */
export function parseLoaderEntries(text) {
  const lines = text.split("\n");
  const out = [];
  let cur = null;
  const flush = () => {
    if (cur) out.push(cur);
    cur = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(/^([ \t]*)- id:\s*([A-Za-z0-9_.@/+-]+)\s*$/);
    if (m) {
      flush();
      const indent = m[1].length;
      cur = { id: m[2], name: m[2], disabled: false, nested: indent > 0, line: i + 1, badKeys: [] };
      continue;
    }
    if (!cur) continue;
    if (line.trim() === "") continue;
    const indent = line.match(/^([ \t]*)/)[1].length;
    // 回到顶层（或更浅的缩进）遇到非空格开头 → 当前条目结束
    if (indent <= (cur.nested ? 4 : 0) && /^\S/.test(line)) {
      flush();
      continue;
    }
    if (/^\s*name:\s*\S/.test(line)) {
      const mm = line.match(/^\s*name:\s*(\S+)/);
      if (mm) cur.name = mm[1];
    }
    if (/^\s*disabled:\s*true\s*$/i.test(line)) cur.disabled = true;
    // `enable:` 是**无效键**（Loader 只认 `disabled: true`）。写 `enable: false` 以为能禁用
    // 是历史事故的成因（见本文件第 797 行注释），所以只要出现就点出来。
    if (/^\s*enable:\s*/i.test(line)) cur.badKeys.push("enable");
  }
  flush();
  return out;
}

/** 解析 browserAllowedLoopback 的回环白名单（实现已归口 register-lib，此处转出保持 API 稳定）。 */
export const parseLoopbackHosts = reg.parseLoopbackHosts;

/** 列出某目录下的文件数（判空用）。目录不存在返回 -1。 */
function countFiles(dir) {
  if (!existsSync(dir)) return -1;
  let n = 0;
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name));
      else n++;
    }
  };
  try {
    walk(dir);
  } catch {
    return -1;
  }
  return n;
}

// ─────────────────────── 体检 ───────────────────────

const OK = "ok";
const WARN = "warn";
const FAIL = "fail";

/**
 * 运行全部检查。
 * @param {{runtime?:boolean, nmDir?:string, patchText?:string}} opts
 * @returns {Promise<{checks:Array, counts:{ok:number,warn:number,fail:number}, exitCode:number}>}
 */
export async function runDoctor(opts = {}) {
  const nmDir = opts.nmDir || NODE_MODULES;
  const patchText = opts.patchText !== undefined ? opts.patchText : reg.readPatch();
  const manifests = listManifests();
  const checks = [];
  // detail 既接受字符串也接受数组，统一归一化（否则字符串会被当数组按下标取字符）
  const add = (level, title, detail = []) =>
    checks.push({ level, title, detail: Array.isArray(detail) ? detail : [detail] });

  // ① 清单合规
  const bad = [];
  for (const { dir, manifest } of manifests) {
    const v = reg.validateManifest(manifest, dir);
    if (!v.ok) bad.push(`${manifest.name || dir}：${v.errors.join("；")}`);
  }
  if (manifests.length === 0) add(WARN, "清单合规", ["没有发现任何 dsh.plugin.json"]);
  else if (bad.length) add(FAIL, "清单合规", bad);
  else add(OK, "清单合规", `${manifests.length} 个清单全部通过`);

  // ② 条目解析
  const entries = parseLoaderEntries(patchText);
  const enabled = entries.filter((e) => !e.disabled);
  const disabled = entries.filter((e) => e.disabled);
  if (!existsSync(join(HOME, ".dsh/profiles/web/cordis.patch.yml"))) {
    add(FAIL, "Loader 条目", ["cordis.patch.yml 不存在"]);
  } else if (entries.length === 0) {
    add(WARN, "Loader 条目", ["解析到 0 个条目（文件存在但没读到 `- id:`）"]);
  } else {
    add(OK, "Loader 条目", `共 ${entries.length} 个（启用 ${enabled.length} / 禁用 ${disabled.length}）`);
  }

  // ③ 条目 → 包实体（这次事故的正主）
  //
  // 关键区分：`- insert:` 里的子条目**显式声明了 name**（要装的包名），必须能在
  // node_modules 找到实体 —— 这是高置信检查，florr-dashboard 被清空就是栽在这。
  // 而顶层 `- id:` 的 id 是「Loader 条目 id」，未必等于包名：可能是内置/捆绑插件
  // （dsh-context-console），也可能是别名（web-ui-better-sidebar → 包 dsh-better-sidebar）。
  // 对这类条目只做尽力解析并汇总，**不判故障**，否则会把正常的捆绑插件全报成红的。
  const managed = new Set();
  for (const { manifest } of manifests) {
    const le = manifest.install?.loaderEntry;
    if (le?.id) managed.add(le.id);
  }
  const dangling = [];
  const emptyDirs = [];
  let topTotal = 0;
  let topResolved = 0;
  for (const e of enabled) {
    const mustResolve = e.nested || managed.has(e.id);
    const dir = join(nmDir, e.name);
    const exists = existsSync(dir);
    if (mustResolve) {
      if (!exists) {
        dangling.push(`第 ${e.line} 行 id=${e.id} → 找不到包 ${e.name}/（条目还在，包没了）`);
      } else if (countFiles(dir) === 0) {
        emptyDirs.push(`${e.name}/ 是空目录（曾被清空？条目第 ${e.line} 行）`);
      }
      continue;
    }
    topTotal++;
    if (exists) topResolved++;
  }
  if (dangling.length || emptyDirs.length) {
    add(FAIL, "条目 → 包实体", [...dangling, ...emptyDirs]);
  } else {
    const must = enabled.filter((e) => e.nested || managed.has(e.id)).length;
    add(OK, "条目 → 包实体", [
      `${must} 个「显式声明包名」的条目均有实体`,
      topTotal
        ? `另有 ${topTotal} 个顶层条目：${topResolved} 个在本 node_modules 解析到，${topTotal - topResolved} 个未解析（内置/捆绑或别名，非故障）`
        : "",
    ].filter(Boolean));
  }

  // ③b 无效键 `enable:`（写了不生效，是历史事故成因）
  const badKeyEntries = entries.filter((e) => e.badKeys?.length);
  if (badKeyEntries.length) {
    add(WARN, "无效键 enable:", [
      ...badKeyEntries.map(
        (e) => `第 ${e.line} 行 id=${e.id} 用了 \`enable:\` —— 当前值是 true 时无害，但 Loader 只认 \`disabled: true\`，将来写 false 以为能禁用会静默失效`
      ),
    ]);
  } else {
    add(OK, "无效键 enable:", "无");
  }

  // ④ 入口文件存在（entry / ui.clientEntry）
  const missingEntry = [];
  for (const { dir, manifest, root } of manifests) {
    if (root !== nmDir) continue; // 只管真正被加载的 node_modules 侧
    const rels = [];
    const ent = manifest.entry?.name || manifest.name;
    if (manifest.type === "client-plugin" && manifest.ui?.clientEntry) {
      rels.push(manifest.ui.clientEntry);
    }
    for (const r of rels) {
      if (!existsSync(join(dir, r))) missingEntry.push(`${ent}：清单声明的入口缺失 ${r}`);
    }
  }
  if (missingEntry.length) add(FAIL, "声明入口存在", missingEntry);
  else add(OK, "声明入口存在", "所有 client-plugin 声明的 clientEntry 都在");

  // ⑤ 装上但未启用
  const notEnabled = [];
  for (const { manifest, root } of manifests) {
    if (root !== nmDir) continue;
    const want = manifest.install?.loaderEntry;
    if (!want) continue;
    const hit = enabled.find((e) => e.id === want.id && (e.name === want.name || e.name === manifest.name));
    if (!hit) notEnabled.push(`${manifest.name}：node_modules 里有实体，但 cordis.patch.yml 无启用条目`);
  }
  if (notEnabled.length) add(WARN, "装上但未启用", notEnabled);
  else add(OK, "装上但未启用", "无孤儿包");

  // ⑥ 回环白名单残留
  const hosts = parseLoopbackHosts(patchText);
  const claimed = new Set();
  for (const { manifest } of manifests) {
    for (const h of manifest.ui?.loopbackWhitelist || []) claimed.add(h);
  }
  const orphans = hosts.filter((h) => !claimed.has(h));
  if (orphans.length) {
    add(WARN, "回环白名单", [
      `无插件认领：${orphans.join(", ")}（历史注销失败的残留，建议清掉）`,
      `认领情况：${hosts.map((h) => `${h}${claimed.has(h) ? " ✓" : " ✗"}`).join("  ")}`,
    ]);
  } else {
    add(OK, "回环白名单", hosts.length ? hosts.join(", ") : "（空）");
  }

  // ⑦ 自复制隐患：install.copyTo === 插件自身目录
  //
  // 区分两种情形：清单就在 node_modules 里（= 已正确安装，copyTo 指向 node_modules 天经地义），
  // 与清单在**源目录**里而 copyTo 也指向该源目录（= 配置错误：`dsh register` 会变成空操作，
  // 且历史版本会先删后拷把源清空）。只有后者才是隐患。
  const selfCopy = [];
  let installedOk = 0;
  for (const { dir, manifest } of manifests) {
    const to = manifest.install?.copyTo;
    if (!to) continue;
    const dest = resolve(to.replace(/^~/, HOME));
    if (dest !== resolve(dir)) continue;
    if (resolve(dir).startsWith(nmDir + "/")) installedOk++;
    else selfCopy.push(`${manifest.name}：copyTo 指向自身（${dest}）—— 注册将变空操作，且会先删后拷清空源目录`);
  }
  if (selfCopy.length) add(WARN, "自复制隐患", selfCopy);
  else add(OK, "自复制隐患", installedOk ? `无（${installedOk} 个插件已装在该位置，copyTo 指向 node_modules 属正常）` : "无 copyTo 指向自身的插件");

  // ⑧ 运行时一致性（可选，只读）
  if (opts.runtime) {
    const rt = await reg.inspectRuntime();
    if (!rt.ok) {
      add(WARN, "运行时一致性", [rt.reason, "（未连上不算故障：dsh 没在跑或刚重启）"]);
    } else {
      const live = String(rt.settings.browserAllowedLoopback || "");
      const liveHosts = live
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const onlyPatch = hosts.filter((h) => !liveHosts.includes(h));
      const onlyLive = liveHosts.filter((h) => !hosts.includes(h));
      if (onlyPatch.length || onlyLive.length) {
        add(WARN, "运行时一致性", [
          `patch 与运行中进程不一致（端点 ${rt.base}）`,
          onlyPatch.length ? `  仅 patch 有：${onlyPatch.join(", ")} → 需重打运行时常量` : "",
          onlyLive.length ? `  仅运行时 有：${onlyLive.join(", ")}` : "",
        ].filter(Boolean));
      } else {
        add(OK, "运行时一致性", `运行中进程白名单与 patch 一致：${liveHosts.join(", ") || "（空）"}`);
      }
    }
  }

  const counts = {
    ok: checks.filter((c) => c.level === OK).length,
    warn: checks.filter((c) => c.level === WARN).length,
    fail: checks.filter((c) => c.level === FAIL).length,
  };
  return { checks, counts, exitCode: counts.fail ? 1 : 0 };
}

const ICON = { ok: "✓", warn: "!", fail: "✗" };

/** 渲染成人类可读文本。 */
export function formatDoctor(result) {
  const lines = [];
  const width = Math.max(...result.checks.map((c) => c.title.length));
  for (const c of result.checks) {
    lines.push(`  ${ICON[c.level]} ${c.title.padEnd(width)}  ${c.detail[0] || ""}`);
    for (const d of c.detail.slice(1)) lines.push(`    ${" ".repeat(width)}  ${d}`);
  }
  const { ok, warn, fail } = result.counts;
  lines.push("");
  lines.push(
    fail
      ? `体检未通过：${fail} 个故障 / ${warn} 个警告`
      : warn
        ? `体检通过（有 ${warn} 个警告，见上）`
        : "体检通过，一切一致 ✓"
  );
  return lines.join("\n");
}
