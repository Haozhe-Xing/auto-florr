# DSH 插件接口规范（设计稿 v0.1）

> 目标：把当前散落在 `SKILL.md` 文案、手改 `cordis.patch.yml` 的 bash、以及「Loader 条目必须存在否则不加载」这类靠真机踩出来的隐性契约，**收敛成一份显式、可校验、可复用的接口规范**。
> 适用范围：让「别的游戏」「auto-model 的其他应用」以**填空**方式接入，而不是每次重新逆向 dsh。

---

## 1. 现状痛点（设计要解决的问题）

从现有代码（`auto-model` / `florr-autoplay` / `ego-vlm-decide` / `router-bridge.mjs` / `cordis.patch.yml`）还原出的真实契约里，至少有 5 个「不写进文档就会踩坑」的点：

| # | 隐性契约 | 来源 | 不遵守的后果 |
|---|---|---|---|
| 1 | 客户端插件**必须**是 `cordis.patch.yml` 里的「已启用 Loader 条目」，仅放进 `node_modules` 不生效 | `florr-autoplay/SKILL.md` | 标签永远不出现 |
| 2 | 加回环白名单（`browserAllowedLoopback`）后**还要**打一次 `settings.update` API，光改配置文件运行中的进程读不回来 | 同上 | 侧边栏浏览器仍拒绝 `127.0.0.1` |
| 3 | `dsh.client.inject` 若声明一个解析不到的模块，**整个 bundle 会被拒绝** | 同上 | 插件直接加载失败 |
| 4 | 内嵌 iframe 是 opaque origin，页内 `fetch` 变跨域；要么后端留 `Access-Control-Allow-Origin`，要么插件用 `allow-same-origin` | 同上 | 页面出得来、数字全空 |
| 5 | 能力（如模型调度）通过「按路径软查找 + 找不到就降级」复用，没有统一注册表 | `router-bridge.mjs` | 每个消费者各写一套查找逻辑 |

设计稿的核心就是**把这 5 条变成声明式契约 + 一条原子注册命令**。

---

## 2. 五个接口面 + 一个运维面（Interface Surfaces）

dsh 的「接口」实际是五个互相正交的面，分别有明确的提供方与消费方：

| 面 | 提供方 | 消费方 | 这一稿要定义什么 |
|---|---|---|---|
| **A. 插件清单（Manifest）** | 插件作者 | dsh 加载器 | `dsh.plugin.json` 统一描述插件身份、类型、入口、依赖 |
| **B. 技能接入（Skill）** | WorkBuddy 技能 | dsh 路由/用户 | 技能如何声明「我能接进 dsh」及「我提供什么能力」 |
| **C. 客户端插件运行时（Client Plugin）** | 插件入口 `__ModuleLoader__.load` | dsh-web 运行时 `ctx` | 入口契约 + `ctx` 服务面（registerTab/settings/probe…） |
| **D. 能力/提供方（Capability）** | 能力 owner（如 auto-model） | 其他技能 | 能力的统一注册、定位、降级契约（soft-bridge 规范化） |
| **E. 游戏注册表（Game `def`）** | 游戏配置 | autoplay 类技能 | 单局游戏的纯数据契约（`games.json` schema 化） |

下面逐面给出契约，最后以 §10 的**运维面**（四段链路一致性体检）收口。

---

## 3. 面 A — 插件清单 `dsh.plugin.json`

每个插件根目录放一份清单，**取代**现在「靠目录存在即被发现 + 散落 prose」的隐式发现机制。

```jsonc
{
  "id": "florr-dashboard",
  "name": "dsh-florr-dashboard",
  "version": "1.0.0",
  "type": "client-plugin",          // skill | client-plugin | provider | game
  "summary": "florr.io 挂机实时面板（侧边栏标签）",

  // 仅 client-plugin / provider 需要 ↓
  "ui": {
    "clientEntry": "lib/client.js", // 必须 exports apply(ctx)
    "inject": [],                   // 须为可解析模块；[] = 仅基线(react)。写错=整个 bundle 被拒
    "tab": {
      "id": "florr-dashboard",
      "title": "挂机面板",
      "url": "http://127.0.0.1:8787/",
      "compactInSidebar": true       // 侧边栏 30% 宽时切紧凑单列版
    },
    "loopbackWhitelist": ["127.0.0.1:8787"]  // 解决痛点#2：侧边栏浏览器访问本机面板
  },

  // 仅 provider 需要 ↓：声明它提供哪个能力、入口符号
  "provides": ["model-router"],
  "exports": { "router": "scripts/router.mjs#createRouter" },

  // 依赖与兼容性
  "requires": {
    "dsh": ">=1.0",
    "services": ["betterSidebar"],   // 本插件用到的 ctx 服务（用于启动期校验）
    "peerPlugins": []
  },

  // 安装动作（由 `dsh register` 消费，原子执行）
  "install": {
    "copyTo": "~/.dsh/profiles/web/node_modules/dsh-florr-dashboard",
    "loaderEntry": { "id": "florr-dashboard", "name": "dsh-florr-dashboard" }
  }
}
```

**加载器契约**：dsh 启动时扫描 `~/.dsh/skills/*/dsh.plugin.json` 与 `~/.dsh/profiles/web/node_modules/*/dsh.plugin.json`，按 `type` 分流；缺失清单的目录**不再**被视为插件（避免「放进 node_modules 就被发现」的错觉）。

---

## 4. 面 B — 技能接入接口

技能（WorkBuddy 侧）与 dsh 的关系分两层：

1. **可被 dsh 用户唤起**：沿用现有 `SKILL.md` frontmatter（`name` / `description` / `whenToUse`），dsh 直接读取它做路由提示。
2. **对外提供能力**（关键复用点）：在 `dsh.plugin.json` 里用 `provides` + `exports` 声明。例如 `auto-model` 声明 `provides: ["model-router"]`，任何技能都能通过**能力解析器**拿到它，而不必知道它装在哪。

> 这就把 `router-bridge.mjs` 里硬编码的 `ROUTER_CANDIDATES` 路径列表，升级成**声明式能力注册表**（见面 D）。

---

## 5. 面 C — 客户端插件运行时接口

### 5.1 插件入口契约（`window.__ModuleLoader__.load`）

> ⚠️ 实现时核实：dsh-web 的真实客户端插件**不是** ESM `export function apply(ctx)`，而是
> `window.__ModuleLoader__.load({ id, factory })` 形式（见 `~/.dsh/profiles/web/node_modules/dsh-florr-dashboard/lib/client.js`）。
> `factory(require)` 里 `require` 的是 `entry.inject` 声明的模块（如 `betterSidebar`），
> 工厂返回 `{ exports }` 且 `exports.apply = apply`，由运行时调用 `apply(ctx)`。

```js
// lib/client.js（真实形态）
window.__ModuleLoader__.load({
  id: "dsh-florr-dashboard",
  factory: (require) => {
    const React = require("react");
    const inject = ["betterSidebar"];          // 必须等于 manifest 的 entry.inject
    function apply(ctx) {
      if (!ctx?.betterSidebar?.registerTab) return;
      ctx.betterSidebar.registerTab({
        id: "florr-dashboard",                 // 对应 manifest.install.loaderEntry.id
        title: "挂机面板",
        single: true,
        component: () => React.createElement("iframe", {
          src: "http://127.0.0.1:8787/",
          sandbox: "allow-scripts allow-same-origin",  // 保住真实 origin，免去 CORS 之舞
          style: { width: "100%", height: "100%", border: "0" },
        }),
      });
    }
    return { exports: { apply } };
  },
});
```

`dsh.plugin.json` 的 native 字段与之对应：`entry.name` = 插件 id，`entry.inject` = 所需模块数组；
`ui.tab` / `ui.loopbackWhitelist` / `install.loaderEntry` 是 **dsh-interface 工具的扩展字段**（dsh 原生加载器忽略）。

### 5.2 运行时 `ctx` 服务面（插件可依赖的运行时能力，实测可用）

| 服务 | 签名 / 形态 | 说明 |
|---|---|---|
| `ctx.manifest` | object | 当前插件的 `dsh.plugin.json`（已解析） |
| `ctx.betterSidebar.registerTab(spec)` | `(spec) => void` | 注册侧边栏标签；`spec.component` 返回 React 节点（紧凑版检测 `window.self!==window.top` 自动切换） |
| `ctx.settings.get(key)` / `ctx.settings.update(key, val)` | `Promise` | **运行时配置读写**（痛点#2：改配置必须走 update 才对运行中的进程生效） |
| `ctx.probe(url)` | `Promise<{reachable:boolean}>` | 自检回环可达性，等价于 `POST sidebar/api/browser.probe` |
| `ctx.on(event, cb)` / `ctx.off` | 事件订阅 | 生命周期：`sidebar:open` / `sidebar:close` / `profile:reload` |
| `ctx.clientModules` | object | 已加载的客户端模块引用 |
| `require(moduleId)` | `(id) => any` | 解析 `entry.inject` 里的模块；**声明解析不到的模块会让整 bundle 被拒**（痛点#3） |

> **整串覆盖语义（实测踩坑）**：`settings.update` 的 patch 是**按键整体替换**。`browserAllowedLoopback`
> 存的是 `"a, b"` 一整串，因此按 host 逐个 update 会让后一个冲掉前一个。写入时必须一次性给**完整列表**
> （见 §10 `doctor` 的运行时一致性检查——正是它抓到了 patch 与运行态不一致）。

> 设计要点：所有「副作用类」操作（改配置、注册标签、开白名单）都经由 `ctx` 方法，**不再由插件直接手改 `cordis.patch.yml`**。`dsh register` 在注册期一次性把 Loader 条目 + 回环白名单写进 patch 层，运行期插件只调 API。

---

## 6. 面 D — 能力 / 提供方接口（auto-model 复用）

把 `router-bridge.mjs` 的「路径软查找 + 降级」抽象成**统一能力解析器**，让任何技能零成本复用 auto-model（或其它能力）。

### 6.1 能力注册（owner 侧）

owner 在 `dsh.plugin.json` 声明（见面 A）：

```jsonc
{ "provides": ["model-router"], "exports": { "router": "scripts/router.mjs#createRouter" } }
```

### 6.2 能力解析（consumer 侧）

新增一个轻量 `dsh-capabilities` 解析器（替代各消费者自己写的 `ROUTER_CANDIDATES`）：

```js
// 任何消费者一行拿到能力，找不到返回 null（优雅降级）
import { getCapability } from "dsh-capabilities";
const router = (await getCapability("model-router", { mode: "quality" }))?.createRouter;
// router 为 null → 退回直连；非 null → 多模型并发+压力感知+失败切换
```

解析顺序（内部实现，对消费者透明）：
1. 扫描所有 `dsh.plugin.json` 的 `provides`，按 `exports` 指向解析出实现模块；
2. dsh 路径（`~/.dsh/skills/...`）优先于技能自带副本（`~/.workbuddy/skills/.../scripts/router.mjs`）；
3. 找不到 → 返回 `null`，消费者自行降级（这正是 `router-bridge.mjs` 的语义，现在标准化）。

### 6.3 能力规范（`createRouter` 签名，已验证稳定）

```js
createRouter(cfg, opts?) => {
  run(task: (entry) => Promise<any>): Promise<{ result, entry, attempts }>,  // task 抛异常=该模型失败
  map(items, fn, { concurrency }): Promise<array>,   // 并发+逐 item 失败切换，保序
  pick(): entry | null,
  stats(): Array<{ key, model, pressure, cooling, ok, fail, ewmaMs }>,
  pool, defaults
}
```

`cfg` 契约（`providers.json`）：`{ providers: { name: { api, model, models:[{name,maxConcurrency,weight,timeoutMs}] } }, router: { attempts, cooldownMs, mode } }`。**key 不进配置，从 `LOCAL_API_KEY` 注入**（现有约定，保留）。

---

## 7. 面 E — 游戏注册表 `def` 接口

把 `ego-game-registry/games.json` 的隐式结构**提升为显式 schema**。新增游戏 = 在 `games.<id>` 填一份 `def`，autoplay 核心代码零改动。

```jsonc
{
  "florr.io": {
    "url": "https://florr.io/",
    "canvas": { "selector": "canvas", "w": 1280, "h": 720 },
    "space": 7,                       // 复用的浏览器空间 id
    "timing": { "loadMs": 45000, "afterStartMs": 30000, "loadingRestartAfter": 12 },
    "ui": {
      "topRowY": 0.038,
      "topRow": { "设置":[0.017,0.038], "成就":[0.0458,0.038], "商店":[0.1314,0.038], "退出":[0.1602,0.038] },
      "actionBar": { "打开背包":[0.5,0.92] },
      "settingsTabs": { ... },
      "noClickKeys": ["shop","store","quit","exit","商店","商城","退出","离开","登出"], // 点击禁区（我们加的护栏）
      "noClickNames": []                // 额外的禁区别名（按游戏语言加）
    },
    "talents":  { "openAt": [0.5,0.5], "tree": {...} },
    "backpack": { "openAt": [0.5,0.92] },
    "loadout":  { "slots": 5, "scanAt": [0.86,0.5] },
    "craft":    { "disabled": true },   // 合成决策交给玩家
    "controls": { "move": "wasm", "click": "rel" },
    "policy":   { "afkCheck": true, "modelDrivenLocate": true }
  }
}
```

**坐标约定（固化现有实践）**：所有 UI 坐标为相对视口的 `[x, y] ∈ [0,1]`（不是像素），定位由「模型说语义 → 相对二分定方位 → 像素定精确位 → 进缓存自学」完成——**坐标只是提示，禁止改坐标去"修"定位**（现有 pitfalls 已强调）。

`noClickKeys` / `noClickNames` 是本次为「不要点进商店」加的护栏的**一等公民化**：核心 `core.clickAt` 自动挡掉这些键对应的区域，任何接入的游戏只要把禁区键名填进来即可，无需改代码。

---

## 8. 原子注册命令 `dsh register`

把现有的 `install.sh`（手改 yaml、易错）收敛成一条命令，**一次性、幂等、可自检**：

```bash
dsh register <plugin-dir>            # 读 dsh.plugin.json，按 type 执行
dsh register --check <plugin-dir>    # 逐项体检（痛点#1~#4 全查）
dsh unregister <plugin-id>
```

`register` 内部顺序（client-plugin 为例）：
1. 校验 `dsh.plugin.json`（type/ui/inject/loopbackWhitelist）；
2. 复制包到 `install.copyTo`；
3. **原子写入** Loader 条目到 `cordis.patch.yml` 用户补丁层（痛点#1，且 `patchReload: live` 热生效，无需重启）；
4. 写入 `browserAllowedLoopback` 白名单 + 调用 `ctx.settings.update`（痛点#2，运行时即刻生效）；
5. 自检：调 `ctx.probe(loopbackUrl)` 确认可达（痛点#4 的早期暴露）。

全部成功才落盘，任一步失败回滚已写项。`--check` 复用第 5 步做回归体检。

---

## 9. 参考骨架（新增一个游戏 / 一个能力）

```
~/.dsh/skills/<name>/
├── dsh.plugin.json        # 面 A：身份/类型/入口/依赖/安装动作
├── SKILL.md               # 面 B：frontmatter(name/description/whenToUse) + 说明
├── scripts/
│   ├── router.mjs         # 能力实现（provider 类）
│   ├── call.sh            # CLI 入口
│   └── test-*.mjs         # 离线单测
├── lib/
│   └── client.js          # 面 C：export apply(ctx)（client-plugin 类）
└── references/
    └── pitfalls.md        # 该插件的已知坑

~/.workbuddy/skills/ego-game-registry/games.json   # 面 E：加一个游戏 = 加一段 def
```

**加一个新游戏（autoplay 类）**：① 在 `games.json` 加 `def`（面 E）；② 把禁区键写进 `ui.noClickKeys`；③ 起 `autopilot.sh <game>`。核心零改动。
**让 auto-model 被新应用复用**：① owner 已声明 `provides:["model-router"]`；② 新应用 `getCapability("model-router")` 一行接入；③ 找不到自动降级直连。

---

## 10. 运维面 — 一致性体检 `dsh doctor`

前面 5 个面解决「怎么接」。这一节解决「接完了，怎么知道它是真的在工作」。

dsh 的加载链路是**四段**，任何一段断了都**不报错**，只是静默不生效：

```
dsh.plugin.json  →  node_modules/<pkg>  →  cordis.patch.yml 启用条目  →  运行中进程
   （面 A 清单）        （安装实体）           （Loader 条目）            （settings 常量）
```

`dsh doctor` 把四段逐一对齐，把静默故障变成可见的 FAIL/WARN：

| 检查 | 对应断点 | 判级 |
|---|---|---|
| 清单合规 | 面 A：清单本身写错 | FAIL |
| Loader 条目 | 第 3 段：patch 解析不出条目 | WARN |
| **条目 → 包实体** | 第 2 段：条目在、包没了 / 被清空 | **FAIL** |
| 声明入口存在 | 面 C：`ui.clientEntry` 指向的文件缺失 | FAIL |
| 装上但未启用 | 第 2→3 段：装了但没启用条目 | WARN |
| 回环白名单 | 运维残留：host 无人认领（注销失败的尾巴） | WARN |
| 无效键 `enable:` | 配置写错但被静默忽略 | WARN |
| 自复制隐患 | `copyTo` 指向源自身（注册变空操作且会清空源） | WARN |
| 运行时一致性 | 第 4 段：进程常量与 patch 不一致（改了没生效） | WARN |

**分级原则**：只有能被**证明**是故障的才判 FAIL。顶层 `- id:` 条目的 id 未必等于包名
（可能是内置/捆绑插件，也可能是别名，如 `web-ui-better-sidebar` → 包 `dsh-better-sidebar`），
因此只做尽力解析并汇总，不判故障；只有**显式声明了 `name`** 的条目（`- insert:` 形态）才硬判——
这条正是历史事故的现场（条目在、包被清空）。

- 只读：不改任何文件与设置；唯一外部动作是 `--runtime` 时的 `settings.get`。
- `--json` + 故障时退出码 1，可直接作为 CI / 部署后断言。

---

## 11. 开放问题 / 待定

1. **清单落点**：`dsh.plugin.json` 放在技能根目录 vs. 单独的 `manifests/` —— 建议根目录，加载器一次扫到。
2. **`ctx` 服务面是否要版本化**：`requires.services` 目前是字符串数组，建议加 `services: { betterSidebar: ">=1.0" }` 做兼容校验。
3. **能力解析器归属**：`dsh-capabilities` 放哪里（dsh 核心 vs. 一个 bootstrap 技能）？建议进 dsh 核心，因为所有能力都依赖它。
4. **`cordis.patch.yml` 多点写入冲突**：多个插件都改同一 patch 层时，`dsh register` 应做合并而非覆盖。
   现状：Loader 条目按 `# >>> dsh-register: <id> >>>` 受管块隔离、逐个追加（不覆盖）；
   回环白名单走「解析整串 → 并入 → 整体写回」，两者都已固化并有测试覆盖。
   仍待定的是**并发写入**（两个 `register` 同时跑）的互斥——目前无锁，依赖调用方串行。
5. **安全边界**：`inject` 解析失败的硬拒绝（痛点#3）应保留还是改为警告？建议保留硬拒绝但给出明确错误。

---

### 命名与版本
- 规范版本：`dsh-interface-spec v0.1`
- 已落地实现（`~/.dsh/skills/dsh-interface/`，均已镜像到 `alexjingwen/auto-florr` 的 `extras/dsh/dsh-interface/`）：
  `dsh list` / `cap` / `check` / `register` / `unregister` / `new` / `validate` / `doctor`，
  能力解析器 `dsh-capabilities.mjs`，47 项离线断言。
- 兼容现状：本规范是对现有机制的**显式化**，不要求立即重写已有插件；`dsh register` 对旧式（无清单）插件降级为「按现有 SKILL.md + install.sh 行为」处理，逐步迁移。
