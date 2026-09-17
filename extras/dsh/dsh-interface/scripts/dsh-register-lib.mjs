// dsh-register-lib.mjs —— dsh register 的共享逻辑（规范面 A/C + 原子注册）。
//
// 关键设计（均从现有 install.sh / _allow_loopback.py 实测机制归纳，不再靠猜）：
//   1) Loader 条目是「已启用 Loader 条目」才被 client-modules 服务，仅放 node_modules 不生效。
//      所以注册 = 在 cordis.patch.yml 里写入一个 `- insert:` 块（幂等：内容已存在就不动）。
//   2) 改配置文件只对「下次重启」生效；运行中的进程必须打 settings.update API 才即时生效。
//   3) 内嵌浏览器默认拦一切本机地址，必须加 browserAllowedLoopback 白名单。
//   4) 所有写操作前自动备份 cordis.patch.yml（.bak-<时间戳>），且整段逻辑尽量幂等。
//
// 全部 IO 都用同步 API，便于在单条命令里确定地完成「改前备份 → 改 → 打 API → 自检」。

import {
  readFileSync,
  writeFileSync,
  existsSync,
  copyFileSync,
  mkdirSync,
  rmSync,
  readdirSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { execFile } from "node:child_process";

const HOME = homedir();
const PATCH = join(HOME, ".dsh/profiles/web/cordis.patch.yml");
const DSH_LOG = join(HOME, ".dsh/dsh.stdout.log");
const NO_PROXY = ["--noproxy", "*"];

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ───────────────────────────── 1. 校验 ─────────────────────────────

const VALID_TYPES = new Set(["skill", "client-plugin", "provider", "game"]);

export function validateManifest(m, dir = "") {
  const errors = [];
  if (!m || typeof m !== "object") return { ok: false, errors: ["清单不是对象"] };
  // 兼容 dsh 原生清单：身份字段是 name（我的扩展约定也接受 id 作为别名）
  if (!m.name && !m.id) errors.push("缺少 name（或 id）");
  // type 是接口扩展字段；原生 dsh 清单（仅 name/description/version/entry）无 type 也合法，
  // 只是无法被 `dsh register` 全流程托管（register 会按「暂无需注册动作」跳过）。
  if (m.type && !VALID_TYPES.has(m.type)) errors.push(`type 非法：${m.type}（允许 ${[...VALID_TYPES].join("/")}）`);

  if (m.type === "client-plugin") {
    const ui = m.ui || {};
    if (!ui.tab || !ui.tab.id || !ui.tab.url) errors.push("client-plugin 需要 ui.tab.{id,url}");
    if (!ui.clientEntry) errors.push("client-plugin 需要 ui.clientEntry");
    // inject 放在 ui.inject（我的扩展）或 entry.inject（dsh 原生）都行，二者至少其一为数组
    if (!Array.isArray(ui.inject) && !Array.isArray(m.entry?.inject))
      errors.push("ui.inject 或 entry.inject 必须是数组（即使为空 []）");
    if (!m.install || !m.install.loaderEntry || !m.install.loaderEntry.id)
      errors.push("client-plugin 需要 install.loaderEntry.{id,name}");
  }
  if (m.type === "provider") {
    if (!Array.isArray(m.provides) || !m.provides.length) errors.push("provider 需要 provides[]");
    if (!m.exports || typeof m.exports !== "object") errors.push("provider 需要 exports{}");
  }
  // 路径展开校验（copyTo 指向的目录应当存在，或 install 时再建）
  return { ok: errors.length === 0, errors };
}

// ─────────────────────── 2. cordis.patch.yml 合并 ───────────────────────

function buildLoaderSnippet(entry) {
  // 与现有 install.sh 写入的 `- insert:` 块同构，dsh client-modules 据此服务包。
  return `- insert:\n    - id: ${entry.id}\n      name: ${entry.name}`;
}

/**
 * 幂等写入 Loader 条目：若文本里已包含该条目（按 id + name 识别，忽略缩进/注释）就原样返回（不改）。
 * 否则追加一个带 dsh-register 标记的受管块，便于 unregister 精准摘除。
 * 注意：install.sh 写的块 `- insert:` 是 2 空格缩进，不能做整段字符串精确匹配，
 *       所以用「- id: <id> … name: <name>」正则识别，避免重复插入。
 * @returns { text, changed }
 */
export function ensureLoaderEntry(text, id, entry) {
  const re = new RegExp(
    `- id:\\s*${escapeRe(entry.id)}\\b[\\s\\S]*?name:\\s*${escapeRe(entry.name)}\\b`
  );
  if (re.test(text)) return { text, changed: false };
  const inner = buildLoaderSnippet(entry);
  const block =
    `\n# >>> dsh-register: ${id} >>>\n${inner}\n# <<< dsh-register: ${id} <<<\n`;
  return { text: text.replace(/\n*$/, "") + block, changed: true };
}

/** 摘除某插件的 Loader 条目（受管块优先，否则摘除包含该 inner 的孤立块）。 */
export function removeLoaderEntry(text, id, entry) {
  const inner = buildLoaderSnippet(entry);
  // 1) 受管块
  const re = new RegExp(
    `# >>> dsh-register: ${escapeRe(id)} >>>[\\s\\S]*?# <<< dsh-register: ${escapeRe(id)} <<<\\n?`,
    "g"
  );
  let out = text.replace(re, "");
  if (out !== text) return { text: out, changed: true };
  // 2) 孤立 inner（如 install.sh 写的那种，没有 dsh-register 标记）—— 删掉整段 `- insert:` 块
  const re3 = new RegExp(`[ \\t]*- insert:[\\s\\S]*?- id: ${escapeRe(id)}[\\s\\S]*?name: ${escapeRe(entry.name)}\\n?`, "g");
  out = text.replace(re3, "");
  return { text: out, changed: out !== text };
}

/**
 * 确保 browserAllowedLoopback 含指定 host（多个用逗号合并）。镜像 _allow_loopback.py 的正则。
 * @returns { text, changed }
 */
export function ensureLoopback(text, hosts) {
  let changed = false;
  for (const host of hosts) {
    if (new RegExp(`\\b${escapeRe(host)}\\b`).test(text)) continue;
    changed = true;
    const m = text.match(/^([ \t]*)browserAllowedLoopback:[ \t]*"?([^"\n]*?)"?[ \t]*$/m);
    if (m) {
      const indent = m[1];
      const val = m[2];
      const parts = val.split(",").map((s) => s.trim()).filter(Boolean);
      parts.push(host);
      text =
        text.slice(0, m.index) +
        `${indent}browserAllowedLoopback: "${parts.join(", ")}"` +
        text.slice(m.index + m[0].length);
    } else {
      text = text.replace(
        /\n*$/,
        `\n\n- id: web-ui-better-sidebar\n  config:\n    browserAllowedLoopback: "${host}"\n`
      );
    }
  }
  return { text, changed };
}

/**
 * 从 browserAllowedLoopback 里摘掉指定 host（逗号列表逆向合并）。
 * 若摘掉后列表为空则整行删除。配合 unregister 使用，避免白名单残留。
 * @returns { text, changed }
 */
export function removeLoopback(text, hosts) {
  let changed = false;
  for (const host of hosts) {
    if (!new RegExp(`\\b${escapeRe(host)}\\b`).test(text)) continue;
    changed = true;
    const m = text.match(/^([ \t]*)browserAllowedLoopback:[ \t]*"?([^"\n]*?)"?[ \t]*$/m);
    if (!m) continue;
    const indent = m[1];
    const val = m[2];
    const parts = val.split(",").map((s) => s.trim()).filter((s) => s && s !== host);
    if (parts.length === 0) {
      text = text.replace(/^[ \t]*browserAllowedLoopback:.*\n?/m, "");
    } else {
      text =
        text.slice(0, m.index) +
        `${indent}browserAllowedLoopback: "${parts.join(", ")}"` +
        text.slice(m.index + m[0].length);
    }
  }
  return { text, changed };
}

// ─────────────────────── 3. 运行时 API（settings.update / probe） ───────────────────────

function readDshToken() {
  if (!existsSync(DSH_LOG)) return null;
  const hits = [
    ...readFileSync(DSH_LOG, "utf8").matchAll(
      /dsh web:\s*(http:\/\/\S+?)\?token=([A-Za-z0-9_\-]+)/g
    ),
  ];
  return hits.length ? { base: hits[hits.length - 1][1], token: hits[hits.length - 1][2] } : null;
}

function apiCall(base, token, method, payload, timeout = 8) {
  return new Promise((resolve, reject) => {
    execFile(
      "curl",
      [
        "-sS",
        ...NO_PROXY,
        "-m",
        String(timeout),
        "-X",
        "POST",
        `${base.replace(/\/$/, "")}/sidebar/api/${method}`,
        "-H",
        "Content-Type: application/json",
        "-H",
        `Authorization: Bearer ${token}`,
        "-d",
        JSON.stringify(payload),
      ],
      (err, stdout) => {
        if (err) return reject(err);
        try {
          resolve(JSON.parse(stdout));
        } catch {
          resolve({ raw: stdout });
        }
      }
    );
  });
}

/** 解析 cordis.patch.yml 里的 browserAllowedLoopback 整串 → host 数组。 */
export function parseLoopbackHosts(text) {
  const m = text.match(/^[ \t]*browserAllowedLoopback:[ \t]*"?([^"\n]*?)"?[ \t]*$/m);
  if (!m) return [];
  return m[1]
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 把回环白名单**整体**同步到运行中的 dsh。
 *
 * ⚠️ 关键语义：`browserAllowedLoopback` 是**一个键存整串**（"a, b"），所以
 * `settings.update { patch: { browserAllowedLoopback: 单个host } }` 的效果是**整体替换**而非追加。
 * 早期实现按 host 逐个 update，导致后一个把前一个冲掉——体检当场抓到：
 * patch 里是 127.0.0.1:8787（面板端口），运行态却变成了测试残留的 127.0.0.1:8799，
 * 面板因此被侧边栏浏览器静默拦截。故此处一次性写入完整列表。
 *
 * @param {string[]} hosts 期望的**完整**白名单（传 [] 表示清空该键）
 * @param {{probe?:boolean}} opts probe:false 表示只写不探测
 */
export async function applyLoopbackRuntime(hosts, opts = {}) {
  const ep = readDshToken();
  if (!ep) return { ok: false, synced: false, reason: "没找到运行中的 dsh（看 ~/.dsh/dsh.stdout.log）", results: [] };
  const want = (hosts || []).filter(Boolean);
  try {
    await apiCall(ep.base, ep.token, "settings.update", {
      patch: { browserAllowedLoopback: want.join(", ") },
    });
  } catch (e) {
    return { ok: false, synced: false, reason: String(e?.message || e).split("\n")[0], results: [] };
  }
  if (opts.probe === false) return { ok: true, synced: true, results: want.map((host) => ({ host })) };
  const results = [];
  for (const host of want) {
    try {
      const probe = await apiCall(ep.base, ep.token, "browser.probe", { url: `http://${host}/` });
      results.push({ host, reachable: !!(probe?.ok && probe?.value?.reachable) });
    } catch (e) {
      results.push({ host, reachable: false, error: String(e?.message || e).split("\n")[0] });
    }
  }
  return { ok: results.every((o) => o.reachable), synced: true, results };
}

/**
 * 只读：读取**运行中** dsh 的当前设置。体检专用——绝不产生副作用。
 * 失败（没在跑 / 超时）不算致命，返回 ok:false + reason 供上层降级成警告。
 */
export async function inspectRuntime(timeout = 5) {
  const ep = readDshToken();
  if (!ep) {
    return { ok: false, reason: "没找到运行中的 dsh（~/.dsh/dsh.stdout.log 无 `dsh web: …?token=…`）" };
  }
  try {
    const cur = await apiCall(ep.base, ep.token, "settings.get", {}, timeout);
    const settings = cur?.value?.value || cur?.value || {};
    return { ok: true, base: ep.base, settings };
  } catch (e) {
    return { ok: false, base: ep.base, reason: String(e?.message || e).split("\n")[0] };
  }
}

// ─────────────────────── 4. 文件写 + 备份 ───────────────────────

export function backupPatch() {
  if (!existsSync(PATCH)) return null;
  const bak = `${PATCH}.bak-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  copyFileSync(PATCH, bak);
  return bak;
}

export function readPatch() {
  return existsSync(PATCH) ? readFileSync(PATCH, "utf8") : "";
}

export function writePatch(text) {
  mkdirSync(dirname(PATCH), { recursive: true });
  writeFileSync(PATCH, text);
}

/** 复制插件包到 node_modules（install.copyTo）。已存在则整体覆盖。 */
export function copyPackage(srcDir, copyTo) {
  const dest = copyTo.replace(/^~/, HOME);
  if (!existsSync(srcDir)) throw new Error(`源目录不存在：${srcDir}`);
  // 自复制保护：源与目标解析到同一路径时直接跳过。否则下面 rmSync(dest)
  // 会先删掉 dest（也就是 srcDir 自身），再 copy 一个已不存在的源 → 整个插件被清空。
  if (resolve(srcDir) === resolve(dest)) {
    return dest;
  }
  if (existsSync(dest)) rmSync(dest, { recursive: true, force: true });
  mkdirSync(dirname(dest), { recursive: true });
  copyDirRecursive(srcDir, dest);
  return dest;
}

function copyDirRecursive(src, dest) {
  mkdirSync(dest, { recursive: true });
  for (const e of readdirSync(src, { withFileTypes: true })) {
    const s = join(src, e.name);
    const d = join(dest, e.name);
    if (e.isDirectory()) copyDirRecursive(s, d);
    else if (e.isFile()) copyFileSync(s, d);
  }
}
