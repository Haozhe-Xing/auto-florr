# 插件清单（dsh · nuro 电脑自主控制）

> 策略：**优先复用现成插件**，而非从零自研。以下是本方案实测结论。

## 已采用

### `dsh-tool-computer@0.4.0`（✅ 当前核心控制插件）
- 来源：`~/.dsh/profiles/web/node_modules/dsh-tool-computer`（随 web profile 依赖树装入）
- 作用：**自包含**地把浏览器控制接进 dsh —— 自身挂载 `ctx.computer` seam，并自带 Playwright provider 与 `computer_*` 工具，**没有缺失的外部服务**
  - `computer_navigate`：打开 URL，返回最终 URL 与 title
  - `computer_snapshot`：列出当前页可交互元素及稳定索引（structure-first）
  - `computer_screenshot`：把视口截图**以图像 Block 直传模型**（`"you can see it"`）
  - `computer_click` / `computer_type` / `computer_press` / `computer_scroll` / `computer_fill` 等
- 依赖：`playwright-core`（已装 1.63.0）；运行时 provider 默认 `channel: "chrome"` + `headless: true`
  → **直接使用本机 Google Chrome**，不需要 `npx playwright install chromium`
- 挂载方式：写进 profile 的 `package.json`
  ```json
  "dependencies": { "dsh-tool-computer": "^0.4.0" },
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless", "dsh-tool-computer"], "patchReload": "startup" } }
  ```
  插件自带 bundle patch（`cordis.patch.yml`），**无需**手动改 `cordis.patch.yml`。
- 注意：`computer_screenshot` 依赖 `ctx.attachments`（headless 下实测已由 dsh 运行时挂载）。

### `dsh-florr-guides@1.0.0`（✅ 自建，源码在本仓库 `extras/dsh/florr-guides/`）
- 来源：本仓库自带（不走 npm）
- 作用：**定期联网抓 florr.io 攻略，写进挂机 bot 的知识库** —— 让 bot 每一轮决策都参考到新攻略
- **自包含**：只用 Node 内置能力（`fetch` / `fs` / `path` / `os`），
  **不 import 任何 WorkBuddy 的脚本或包**，也不假设 WorkBuddy 进程在跑
  → 项目可脱离 WorkBuddy 运行。（对照：`florr-autoplay` 那种 `exec bash ~/.workbuddy/...` 的转发脚本**依赖** WorkBuddy。）
- 定时：`apply()` 后 **45 秒**首跑（避峰），之后每 **24 小时**一轮；每轮 3 个话题（**轮转**，8 个话题约 3 天走完一遍）
- 幂等：每话题写**固定文件名** `<话题>.md` **覆盖**旧的 —— 注入决策只取 top-2 份，
  每轮堆一份带时间戳的新文件会把相关性稀释掉
- 形式：纯**服务端** cordis 插件（`export function apply(ctx, config)`，无 `lib/client.js`），
  定时用「全局 `setInterval` + `timer.unref()` + `ctx.effect` 析构」的 cordis 惯例
- 装法：`bash extras/dsh/florr-guides/install.sh`（① 包拷进 `node_modules` ② 往 profile 补丁层 `insert` 条目）
  - ⚠️ ① 单独做**不生效** —— dsh-web 只加载**已启用的 Loader 条目**
- 验证：`~/.dsh/dsh-florr-guides/run.log` + `status.json`（自带可观测，不用翻 dsh 主日志）
- 攻略写到哪里：`EGO_RUNS_DIR` → 或**已存在**的 `~/.workbuddy/ego-game-runs/<game>/guides` → 否则 `~/.dsh/florr-runs/<game>/guides`

### `dsh-florr-watchdog@1.0.0`（✅ 自建，源码在本仓库 `extras/dsh/florr-watchdog/`）
- 来源：本仓库自带（不走 npm）
- 作用：**进程级看门狗** —— 挂机**整体死掉**时把它拉起来。补的是原先**没人管**的一格：
  - `florr-doctor`（dsh skill）只管"每轮体检 / 会诊行为退化"，**不管进程**（进程都死了它自己也不会跑）；
  - `dsh-self-heal.sh`（launchd，每 60s）只管 **dsh 本体**；
  - `florr-autoplay` 的脚本里没有 watchdog 角色。
  - 之前这一格是 **WorkBuddy 的每小时自动化**在做（Bash + 禁用沙箱拉起 autopilot）。按架构决议搬到 dsh 侧。
- **自包含**：只用 Node 内置（`child_process` / `fs` / `os` / `path`）
- 定时：`apply()` 后 **60 秒**首检，之后每 **5 分钟**
- 拉起条件（三者同时成立）：**两个 pid 都 `kill -0` 失败** 且 最新 `daemon-*.log` **>420s 没动** 且 不存在 `STOP`
- **判活必须容忍过期的 pid 文件**：实测 `autopilot.pid` 写着 `96303`（早已死），真正在跑的是 `28095`。
  所以判活口径是「**任一 pid 存活 或 最新日志还新鲜** → 健康」，只有两者都不成立才拉起 ——
  否则会与 `autopilot.sh` 自己的「单轮卡死」处理**抢**，变成两个 autopilot 驱动同一个浏览器页
  （真实踩过：四个孤儿 daemon 互踩，把渲染器压到**视口尺寸减半塌缩**）。
- 防抖：两次拉起之间至少 **600s**；拉起参数与正常跑一致（含 `--loadout on` —— 漏了会静默降级成"永不换更高稀有度花瓣"）
- 拉起方式：`spawn(..., { detached: true })` + `unref()`，**脱离 dsh 进程组**，dsh 重启不带走它
- **凭据必须显式注入**：dsh 由 launchd 拉起时其 `EnvironmentVariables` 只有 `HOME` / `PATH`，
  **不含 `LOCAL_API_KEY`**；而 `autopilot.sh` 没 key 会直接 `exit 2`。
  插件按 `config.env` → `process.env` → **`~/.zshrc`**（本项目既有约定，`tools/start_autopilot.py` 也从这里读）→ `envFile` 找，
  找不到就**拒绝拉起并告警**（绝不制造"每 5 分钟起来即崩"的循环）
- 装法：`bash extras/dsh/florr-watchdog/install.sh`（同 florr-guides：拷包 + 注册 Loader 条目）
- 验证：`~/.dsh/dsh-florr-watchdog/run.log` + `status.json`
- ⚠️ 卸载**不会**杀掉正在跑的挂机进程（它只是"没人活着才拉起"）
- 停 / 启：`touch <runs>/STOP` 停、`rm <runs>/STOP` 启（下一轮 ≤5 分钟内自动拉起）

## 已排除（实测不可用）

### `dsh-ego-browser@0.8.0`（ego lite）— ⚠️ 需打 shim 才能用（见下节）
- **默认状态仍是加载失败**：其 `lib/index.js:7` 需要 `@deepseek-ai/dsh-settings` 导出 `settingsNamespace`，
  而 dsh `0.1.2-rc.1` 内置的 `@deepseek-ai/dsh-settings@0.1.2-rc.1` **没有该导出**；
  npm 上 `dsh-ego-browser` 仅 `0.8.0` 一个版本，无法靠降级规避。
- 佐证：其 `peerDependencies` 把 `@deepseek-ai/dsh-settings`、`@deepseek-ai/dsh-tools` 硬钉在 `0.1.0-rc.8`。

## ✅ 让 ego lite 可用：作用域隔离的 dependency shim

Node 解析模块时**优先查包自己的 `node_modules`**，所以可以把 ego-browser 需要的老版本
**嵌套**放进它自己的目录，而完全不动 dsh 运行时给其它插件用的版本：

```bash
E=~/.dsh/profiles/web/node_modules/dsh-ego-browser
mkdir -p "$E/node_modules/@deepseek-ai"
cd /tmp/egoshim && npm pack @deepseek-ai/dsh-settings@0.1.0-rc.8   # 解压后整目录拷入
cp -R /tmp/egoshim/package "$E/node_modules/@deepseek-ai/dsh-settings"
# 再把 dsh-ego-browser 写进 profile 的 dsh.profile.bundles
```

验证：`dsh --profile headless "Reply OK"` → `EXIT=0` ✅

> **⚠️ 只 shim `dsh-settings`，绝不要顺便 shim `dsh-tools`。**
> 曾经把 `@deepseek-ai/dsh-tools@0.1.0-rc.8` 也塞进去，结果它
> `import { CallId } from "@deepseek-ai/dsh-llm"`，而本机 dsh-llm 无此导出 →
> 新一轮 `does not provide an export named 'CallId'`。删掉 scoped `dsh-tools` 即通过。
> （ego-browser 只 import 两个 `@deepseek-ai/*` 包：`dsh-settings`、`dsh-tools`。）

**egolite 值得开的原因**（对实时交互场景）：
- `ego_key` 走独立 CDP **keyDown / keyUp**（client.js:956/965）→ 能**按住**键；
  而 `dsh-tool-computer` 的 `computer_press_key` 只有 `page.keyboard.press`（单击 tap）。
- `ego_hover` 可移动指针而不点击（多数 `.io` 游戏是指针跟随）。
- 另有 `ego_drag` / `ego_wait_for_selector` / `ego_cdp` / `ego_space_open`（Cookie 隔离任务空间）等共 32 个工具。

**egolite 的浏览器接线**：
- `EGO_LINUX_CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"`
- `--headless` 由 **`EGO_LINUX_HEADLESS`** 控制（设 `false` 出可见窗口）

### `@yeesy369/dsh-tool-browser@0.7.0` — ❌ 缺 provider，无法激活
- 它 `inject: ['tools','browser','attachments']`，需要一个名为 `browser` 的服务。
- 但 `@yeesy369/dsh-browser` 只是 **seam（接口定义）**：其源码注释写明
  `Service Definition for the DeepSeek Harness browser capability seam (ctx.browser)`。
- 本机**没有任何插件注册 `ctx.browser`**，故该插件恒为 `pending (waiting for service: browser)`。

## 实测：florr.io 自动游玩尝试 —— ❌ 失败（诚实记录）

目标：让 agent 自己打开 https://florr.io 并操作游戏。结论是**没跑通**，两次尝试**均零产出**。

| 尝试 | 工具 | 耗时 | 产出 |
|---|---|---|---|
| 1 | `computer_*`（只能 tap 键） | 36m03s | 零输出，被手动终止 |
| 2 | ego lite（能按住键）+ 可见 Chrome | 17m57s | 零输出，被手动终止 |

### 已知障碍
1. **Cloudflare 机器人校验**：`curl https://florr.io` → `403` + `cf-mitigated: challenge`，
   标题 `Just a moment...`。headless Chrome 基本必被拦 → 必须改可见窗口
   （`tool-computer.provider.headless:false` 或 egolite 的 `EGO_LINUX_HEADLESS=false`）。
2. **一次性会话模型与实时游戏天然冲突**：`dsh --profile headless "<prompt>"` 是「答完就退出」，
   而实时游戏需要**持续低延迟循环**：截图 → 决策 → 按住键 → 间隔 → 复检。
   让模型在一次会话里自行安排循环，结果就是长时间挂起且无输出。
3. **浏览器崩溃**：同时存在两个自动化 Chrome 实例，各自跑 WebGL/Canvas 游戏 →
   renderer/GPU 争抢，用户侧看到「Google Chrome 意外退出」。

### 若后续再做，正确做法
1. 同一时间**只保留一个**浏览器实例，开跑前先确认无残留。
2. 给任务**硬性时间与轮次上限**。
3. 改成**常驻 `loop.js`**：固定节奏 `截图 → VLM 决策 → ego_key down/up → sleep 300ms → 复检`，
   **由脚本控制循环**，模型只做单步决策，而不是让它在一次会话里自由循环。
4. 崩溃时可试 `--disable-gpu`（软件渲染）换取稳定，代价是掉帧。

> 补充：自动化实例用的是**隔离的 user-data-dir**。查用户默认 profile 的 History 数据库，
> 今日（当天）**没有任何 florr.io 记录**（历史里的 florr.io 访问来自更早日期，是用户自己访问），
> 可佐证自动化未污染用户 profile。

## 规划中（按需自建）

### `@deepseek-ai/dsh-nuro-control`（编排层，可选）
- 定位：把「感知（截图→VLM）→ 推理（qwen3.5-122b）→ 执行（`computer_*` + 桌面工具）→ 校验」串成自主闭环
- 仅能力、不包装人设（用户决议：仅能力）
- **桌面级鼠标/键盘/窗口控制尚未覆盖**：可复用 macOS 原生（`osascript` / `cliclick` / `AXUIElement`），或后续补专用插件
- 见 `dsh-nuro-computer-control-plan.md` §5

## 验证清单
- [x] `:3000/v1/models` 返回 `qwen3.5-122b` / `qwen2.5vl:3b` / `gemma4:latest` 等同预期
- [x] 网关图像输入：`qwen3.5-122b`、`qwen2.5vl:3b`、`gemma4:latest` 均能正确读图
- [x] `~/.dsh/settings.yaml` 已配 `llm-pi-ai.providers.local.defaultInput: ["text","image"]`
- [x] headless profile 加载 `dsh-tool-computer` 成功，无 pending service
- [x] **端到端闭环**：`dsh --profile headless "打开网页 → 截图 → 看图描述"` 跑通，模型确认真实看到图像
- [ ] 桌面级控制（浏览器外）：鼠标全局、窗口管理、原生 App —— 未覆盖
- [ ] 护栏：急停 / 白名单 / 审计 / 回放 —— 当前仍是 `danger-full-access`
