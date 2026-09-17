// dsh-scaffold.mjs —— `dsh new` 的脚手架逻辑（规范面 A/B/C/D/E 的「填空式」落地）。
//
// 设计目标：让新增一个接口合规的 dsh 插件变成「填名字 + 回车」。模板把之前踩过的坑
// （客户端入口必须是 window.__ModuleLoader__.load({id, factory})、factory(require) 拿模块、
// 返回 {exports:{apply}}）直接固化，避免后人再写错。
//
// 默认落点：~/.dsh/skills/<name>（source 目录）；client-plugin 的 install.copyTo 指向
// ~/.dsh/profiles/web/node_modules/<name>，交给 `dsh register` 复制过去。

import { writeFileSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, dirname } from "node:path";

const HOME = homedir();

const VALID_TYPES = ["skill", "client-plugin", "provider", "game"];

function render(tmpl, vars) {
  return tmpl.replace(/__([A-Z0-9_]+)__/g, (_, k) => (vars[k] ?? ""));
}

function titleCase(name) {
  return name
    .replace(/^dsh-/, "")
    .replace(/[-_]/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function tabId(name) {
  return name.replace(/^dsh-/, "").replace(/[^a-z0-9-]/gi, "-").toLowerCase();
}

// ───────────────────────────── 模板 ─────────────────────────────

const CLIENT_JS = `// __NAME__ — client (renderer) side.
//
// 注册一个固定侧边栏 tab（__TITLE__），在 <iframe> 里渲染 __URL__。
// 必须与 dsh 原生契约一致：window.__ModuleLoader__.load({id, factory})，
// factory(require) 从 inject 拿模块，返回 {exports:{apply}}。
window.__ModuleLoader__.load({
    id: "__NAME__",
    factory: (require) => {
        var module = { exports: {} };
        var exports = module.exports;
        Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
        //#region src/client/index.js
        var React = require("react");
        var inject = ["betterSidebar"];
        var DASHBOARD_URL = "__URL__";

        function apply(ctx) {
            if (!ctx || !ctx.betterSidebar || typeof ctx.betterSidebar.registerTab !== "function") return;
            ctx.betterSidebar.registerTab({
                id: "__TABID__",
                title: "__TITLE__",
                single: true,
                order: 50,
                component: function (props) {
                    return React.createElement("iframe", {
                        src: DASHBOARD_URL,
                        sandbox: "allow-scripts allow-same-origin",
                        style: { width: "100%", height: "100%", border: "0", background: "#fff", display: "block" }
                    });
                }
            });
        }

        var name = "__NAME__";
        //#endregion
        exports.apply = apply;
        exports.inject = inject;
        exports.name = name;
        return module.exports;
    }
});
`;

const CLIENT_INDEX_JS = `// __NAME__ 的模块入口（可选）。客户端插件实际由 lib/client.js 经 __ModuleLoader__ 加载，
// 此处仅保留一个可被其它模块 import 的最小导出。
export function apply() {}
`;

const CLIENT_PKG = {
  name: "__NAME__",
  version: "0.1.0",
  private: true,
  type: "module",
  main: "./lib/index.js",
  exports: { ".": "./lib/index.js", "./client": "./lib/client.js" },
  dsh: { client: { platform: "web", inject: [] } },
};

function clientManifest(name, opts) {
  const tid = tabId(name);
  const url = opts.url || "http://127.0.0.1:8799/";
  return {
    name,
    description: opts.description || `${name} 侧边栏客户端插件（由 dsh new 生成）`,
    version: "0.1.0",
    entry: { name, inject: ["betterSidebar"] },
    type: "client-plugin",
    ui: {
      clientEntry: "lib/client.js",
      tab: { id: tid, title: opts.title || titleCase(name), url, compactInSidebar: true },
      loopbackWhitelist: [url.replace(/\/$/, "").replace(/^https?:\/\//, "")],
    },
    install: {
      copyTo: join(HOME, ".dsh/profiles/web/node_modules", name),
      loaderEntry: { id: tid, name },
    },
    requires: { dsh: ">=1.0", services: ["betterSidebar"], peerPlugins: [] },
  };
}

function providerManifest(name, opts) {
  const cap = opts.cap || name.replace(/^dsh-/, "").replace(/-/g, "-");
  const capName = opts.cap || name.replace(/^dsh-/, "").replace(/-/g, "");
  return {
    name,
    description: opts.description || `${name} 能力提供方（由 dsh new 生成）`,
    version: "0.1.0",
    type: "provider",
    provides: [capName],
    exports: { [capName]: `scripts/${name}.mjs#create${capName[0].toUpperCase()}${capName.slice(1)}` },
    requires: { dsh: ">=1.0", services: [], peerPlugins: [] },
  };
}

const PROVIDER_IMPL = `// __NAME__ —— 能力提供方（规范面 D）。
// 通过 dsh-capabilities 的 getCapability("__CAP__") 被任意消费者拿到，无需知道实现位置。
export function create__CAPCAP__(config = {}, opts = {}) {
  // TODO: 实现能力逻辑。返回的对象即 getCapability 的返回值。
  return {
    run: async (...args) => {
      throw new Error("create__CAPCAP__: 未实现");
    },
    map: (x) => x,
  };
}
`;

function skillManifest(name, opts) {
  return {
    name,
    description: opts.description || `${name} 技能（由 dsh new 生成）`,
    version: "0.1.0",
    type: "skill",
    requires: { dsh: ">=1.0", services: [], peerPlugins: [] },
  };
}

const SKILL_MD = `---
name: __NAME__
description: __DESC__
---

# __NAME__

（由 \`dsh new skill __NAME__\` 生成，按需补全。）
`;

function gameDef(name, opts) {
  const tid = tabId(name);
  return {
    id: tid,
    name: opts.title || titleCase(name),
    version: "0.1.0",
    ui: {
      topRow: {
        入口: { x: 0.5, y: 0.15, label: "入口" },
      },
      noClickKeys: ["shop", "store", "quit", "exit", "商店", "退出"],
      noClickNames: [],
    },
    talents: { enabled: true },
  };
}

// ───────────────────────────── 主入口 ─────────────────────────────

/**
 * 生成插件骨架。
 * @param {string} type   skill | client-plugin | provider | game
 * @param {string} name   插件名（client-plugin/provider 建议 dsh- 前缀）
 * @param {object} opts   { dir?, description?, title?, url?, cap? }
 * @returns {{dir:string, files:string[]}}
 */
export function scaffold(type, name, opts = {}) {
  if (!VALID_TYPES.includes(type)) {
    throw new Error(`未知类型：${type}（允许 ${VALID_TYPES.join(" / ")}）`);
  }
  if (!name) throw new Error("缺少插件名");

  const target = opts.dir ? resolve(opts.dir) : join(HOME, ".dsh/skills", name);
  if (existsSync(target) && readFileSync) {
    // 仅当目录非空且含 dsh.plugin.json 时拒绝覆盖，避免误清空
    const clash = join(target, "dsh.plugin.json");
    if (existsSync(clash)) throw new Error(`目标已存在 dsh.plugin.json：${clash}（换个名字或先删）`);
  }

  const files = [];
  const write = (rel, content) => {
    const p = join(target, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, typeof content === "string" ? content : JSON.stringify(content, null, 2) + "\n");
    files.push(p);
  };

  if (type === "client-plugin") {
    const m = clientManifest(name, opts);
    write("dsh.plugin.json", m);
    write("package.json", CLIENT_PKG);
    const vars = {
      NAME: name,
      TITLE: m.ui.tab.title,
      TABID: m.ui.tab.id,
      URL: m.ui.tab.url,
    };
    write("lib/client.js", render(CLIENT_JS, vars));
    write("lib/index.js", render(CLIENT_INDEX_JS, vars));
  } else if (type === "provider") {
    const m = providerManifest(name, opts);
    const capName = m.provides[0];
    const Cap = capName[0].toUpperCase() + capName.slice(1);
    write("dsh.plugin.json", m);
    write(
      `scripts/${name}.mjs`,
      render(PROVIDER_IMPL, { NAME: name, CAP: capName, CAPCAP: Cap })
    );
  } else if (type === "skill") {
    const m = skillManifest(name, opts);
    write("dsh.plugin.json", m);
    write("SKILL.md", render(SKILL_MD, { NAME: name, DESC: m.description }));
  } else if (type === "game") {
    const m = gameDef(name, opts);
    write("games.json", m);
    write(
      "dsh.plugin.json",
      {
        name,
        description: opts.description || `${name} 游戏注册表 def（由 dsh new 生成）`,
        version: "0.1.0",
        type: "game",
        provides: ["game-def"],
        exports: { "game-def": "games.json" },
        requires: { dsh: ">=1.0", services: [], peerPlugins: [] },
      }
    );
  }

  return { dir: target, files };
}

export { VALID_TYPES };
