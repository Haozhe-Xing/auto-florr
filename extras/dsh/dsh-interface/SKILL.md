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

## 测试

```bash
node ~/.dsh/skills/dsh-interface/scripts/test-dsh.mjs   # 20 项离线断言，全过
```

## 设计文档

`/Users/claw/WorkBuddy/2026-09-13-15-36-12/dsh-interface-spec.md` —— 五个接口面（Manifest / Skill / Client-Plugin / Capability / Game-def）的完整规范。
