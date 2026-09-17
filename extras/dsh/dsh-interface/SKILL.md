---
name: dsh-interface
description: DSH 插件接口工具——能力注册表解析（getCapability）+ 原子注册命令（dsh register）+ 一致性体检（dsh doctor）。当需要「把某个能力（如模型调度）复用给别的技能」「新增一个 dsh 侧边栏插件」「让一个游戏/应用以填空方式接入 dsh」「或排查 dsh 插件装上了却不生效」时使用。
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
node ~/.dsh/skills/dsh-interface/scripts/dsh.mjs doctor [--runtime] [--json]   # 整体一致性体检（只读）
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

## 体检（dsh doctor）

dsh 的加载链路是四段：**清单 → node_modules 实体 → cordis.patch.yml 启用条目 → 运行中进程**。
任何一段断了 dsh 都**不报错**，只是静默地不生效。`doctor` 把四段逐一对齐（只读，不改任何文件）：

```bash
dsh doctor              # 离线检查（快、确定性）
dsh doctor --runtime    # 额外比对运行中进程的白名单（需 dsh 在跑）
dsh doctor --json       # 机器可读，有故障时退出码 1，可直接当 CI 断言
```

检查项：

| 检查 | 意思 | 判级 |
|---|---|---|
| 清单合规 | 所有 `dsh.plugin.json` 过 `validateManifest` | FAIL |
| Loader 条目 | `cordis.patch.yml` 能解析出条目 | WARN |
| **条目 → 包实体** | 显式声明 `name` 的条目必须找得到且非空 | **FAIL** |
| 声明入口存在 | `ui.clientEntry` 指向的文件真在 | FAIL |
| 装上但未启用 | node_modules 有实体但没启用条目 | WARN |
| 回环白名单 | `browserAllowedLoopback` 里的 host 是否有人认领 | WARN |
| 无效键 `enable:` | Loader 只认 `disabled: true`，写 `enable: false` 会静默失效 | WARN |
| 自复制隐患 | 源目录的 `copyTo` 指向自己（注册变空操作且会清空源） | WARN |
| 运行时一致性 | `--runtime`：运行中进程白名单与 patch 是否一致 | WARN |

顶层 `- id:` 条目（id 未必等于包名，可能是内置/捆绑或别名）只做尽力解析并汇总，**不判故障**——
只有显式声明了包名的条目才硬判，避免把正常的捆绑插件全报成红。

## 已知坑（改这里前先读）

- **`copyTo` 与源同路径会清空插件**：`dsh-register-lib.mjs` 的 `copyPackage` 在复制前会 `rmSync(dest)`。若插件本就住在 `node_modules/xxx`（即 `install.copyTo` 指向自己），`dest===srcDir`，删掉的就是源自身 → 整包消失。已加 `resolve(src)===resolve(dest)` 守卫跳过复制；改这段代码时别再去掉它。
- **`removeLoaderEntry` 的正则必须能编译**：曾有死代码块 `re2` 含未配对 `)`，`new RegExp` 构造即抛错让 `unregister` 崩溃。只保留受管块 `re`（匹配 `# >>> dsh-register: <id> >>>`）和兜底 `re3`（匹配裸 `- insert:` 块）。
- **register 合成别丢 Loader 条目**：`register` 必须 `ensureLoopback(le.text, ...)`（在已含 Loader 条目的文本上叠加白名单），不能写成 `lb.changed ? lb.text : le.text` —— 否则白名单一变就把 Loader 条目整个冲掉。
- **unregister 要连带清回环白名单**：只删 Loader 条目会留下 `127.0.0.1:xxxx` 残留。`unregister` 现已调用 `removeLoopback()` 一并摘除插件自己的 host。
- **`browserAllowedLoopback` 是整串覆盖，不是追加**：该键存的是 `"a, b"` 一整串字符串，所以
  `settings.update { patch: { browserAllowedLoopback: 单个host } }` 的效果是**整体替换**，不是合并。
  早期实现按 host 逐个 update，后一个把前一个冲掉——体检当场抓到：patch 里是 `127.0.0.1:8787`（面板端口），
  运行态却成了测试残留的 `127.0.0.1:8799`，**面板因此被侧边栏浏览器静默拦截**。
  所以 `applyLoopbackRuntime(hosts)` 现在一次性写入用 `parseLoopbackHosts(patch)` 解析出的**完整列表**；
  `unregister` 也把运行态同步成「文件里剩下的那串」。改这段时务必保持「整体写入」语义。

## 测试

```bash
node ~/.dsh/skills/dsh-interface/scripts/test-dsh.mjs   # 47 项离线断言，全过（含 doctor 的事故回归）
```

## 设计文档

`/Users/claw/WorkBuddy/2026-09-13-15-36-12/dsh-interface-spec.md` —— 五个接口面（Manifest / Skill / Client-Plugin / Capability / Game-def）的完整规范。
