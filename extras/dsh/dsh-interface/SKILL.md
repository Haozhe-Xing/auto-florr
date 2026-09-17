---
name: dsh-interface
description: DSH 插件接口工具——能力注册表解析（getCapability）+ 原子注册命令（dsh register）。当需要「把某个能力（如模型调度）复用给别的技能」「新增一个 dsh 侧边栏插件」「或让一个游戏/应用以填空方式接入 dsh」时使用。
---

# dsh-interface

把「dsh 插件怎么写、怎么注册、能力怎么复用」从散落 prose + 手改 yaml 的隐式契约，收敛成**声明式清单 + 一条原子命令**。

## 它解决什么

原来接 dsh 有 5 个不写进文档就会踩的坑（详见 `dsh-interface-spec.md` 第 1 节）：
客户端插件必须是一个**已启用的 Loader 条目**（仅放 node_modules 不生效）、改白名单还要打
`settings.update` API、声明解析不到的模块会让整 bundle 被拒、内嵌 iframe 是 opaque origin、
能力靠各消费者硬编码路径软查找。本技能把这些都固化成清单字段 + `dsh register`。

## 清单格式（dsh.plugin.json = native 超集）

dsh 原生就用 `dsh.plugin.json`，schema 是 `{ name, description, version, entry:{name,inject} }`。
本工具在其**之上**追加扩展字段（dsh 原生加载器忽略它们）：

```jsonc
{
  "name": "dsh-florr-dashboard",          // native：包名 = 插件身份
  "description": "...",
  "version": "1.0.0",
  "entry": { "name": "dsh-florr-dashboard", "inject": ["betterSidebar"] }, // native：入口 + 所需模块
  // ── 以下为本工具的扩展字段 ──
  "type": "client-plugin",                // skill | client-plugin | provider | game
  "ui": {
    "clientEntry": "lib/client.js",
    "tab": { "id": "florr-dashboard", "title": "挂机面板", "url": "http://127.0.0.1:8787/", "compactInSidebar": true },
    "loopbackWhitelist": ["127.0.0.1:8787"]
  },
  "install": { "copyTo": "~/.dsh/profiles/web/node_modules/dsh-florr-dashboard",
               "loaderEntry": { "id": "florr-dashboard", "name": "dsh-florr-dashboard" } },
  "requires": { "dsh": ">=1.0", "services": ["betterSidebar"], "peerPlugins": [] }
}
```

- provider（如 auto-model）用 `provides: ["model-router"]` + `exports: { "model-router": "scripts/router.mjs#createRouter" }` 声明能力。

## 用法

```bash
node ~/.dsh/skills/dsh-interface/scripts/dsh.mjs list                   # 列出插件 + 能力
node ~/.dsh/skills/dsh-interface/scripts/dsh.mjs cap model-router      # 解析某能力（返回来源）
node ~/.dsh/skills/dsh-interface/scripts/dsh.mjs check <dir>            # 校验清单 + 预览注册
node ~/.dsh/skills/dsh-interface/scripts/dsh.mjs register <dir> [--dry-run]   # 注册（client-plugin 写 cordis.patch.yml + 打运行时 API）
node ~/.dsh/skills/dsh-interface/scripts/dsh.mjs unregister <name>      # 摘除
node ~/.dsh/skills/dsh-interface/scripts/dsh.mjs new <type> <name> [--dir <path>] [--title <T>] [--url <U>] [--cap <C>]   # 脚手架生成新插件
node ~/.dsh/skills/dsh-interface/scripts/dsh.mjs validate               # 校验所有已发现插件的清单合规
```

`register` 关键性质：**幂等**——cordis.patch.yml 里若已含同样的 Loader 条目就跳过，绝不重复插入；
写前自动备份（`.bak-<时间戳>`）；配置改动走 `settings.update` API + `browser.probe` 自检即时生效。

## 能力复用（面 D）

任何技能一行拿到能力，找不到返回 `null`（优雅降级），无需知道实现装在哪：

```js
import { getCapability } from "~/.dsh/skills/dsh-interface/scripts/dsh-capabilities.mjs";
const createRouter = await getCapability("model-router");  // 找不到 → null
```

`ego-vlm-decide/scripts/router-bridge.mjs` 已改用此方式（先试能力注册表，失败退回原路径软查找，向后兼容）。

## 从零新建插件（dsh new）

不用手敲那份易错的客户端入口，直接填空生成合规骨架：

```bash
node ~/.dsh/skills/dsh-interface/scripts/dsh.mjs new client-plugin dsh-mypanel --url http://127.0.0.1:8799/
node ~/.dsh/skills/dsh-interface/scripts/dsh.mjs new provider dsh-myrouter --cap my-cap
node ~/.dsh/skills/dsh-interface/scripts/dsh.mjs new skill dsh-mytool
node ~/.dsh/skills/dsh-interface/scripts/dsh.mjs new game dsh-mygame
```

`client-plugin` 模板把正确的 `window.__ModuleLoader__.load({id, factory})` 入口 + `betterSidebar.registerTab` 直接固化，避免再踩「客户端入口格式写错」的坑；生成后即 `dsh register <dir> --dry-run` 预览、`dsh validate` 复检。默认落点 `~/.dsh/skills/<name>`，`client-plugin` 的 `install.copyTo` 已指向 `node_modules/<name>`，交给 `register` 复制。

## 已知坑（改这里前先读）

- **`copyTo` 与源同路径会清空插件**：`dsh-register-lib.mjs` 的 `copyPackage` 在复制前会 `rmSync(dest)`。若插件本就住在 `node_modules/xxx`（即 `install.copyTo` 指向自己），`dest===srcDir`，删掉的就是源自身 → 整包消失。已加 `resolve(src)===resolve(dest)` 守卫跳过复制；改这段代码时别再去掉它。
- **`removeLoaderEntry` 的正则必须能编译**：曾有死代码块 `re2` 含未配对 `)`，`new RegExp` 构造即抛错让 `unregister` 崩溃。只保留受管块 `re`（匹配 `# >>> dsh-register: <id> >>>`）和兜底 `re3`（匹配裸 `- insert:` 块）。
- **register 合成别丢 Loader 条目**：`register` 必须 `ensureLoopback(le.text, ...)`（在已含 Loader 条目的文本上叠加白名单），不能写成 `lb.changed ? lb.text : le.text` —— 否则白名单一变就把 Loader 条目整个冲掉。
- **unregister 要连带清回环白名单**：只删 Loader 条目会留下 `127.0.0.1:xxxx` 残留。`unregister` 现已调用 `removeLoopback()` 一并摘除插件自己的 host。

## 测试

```bash
node ~/.dsh/skills/dsh-interface/scripts/test-dsh.mjs   # 20 项离线断言，全过
```

## 设计文档

`/Users/claw/WorkBuddy/2026-09-13-15-36-12/dsh-interface-spec.md` —— 五个接口面（Manifest / Skill / Client-Plugin / Capability / Game-def）的完整规范。
