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

## 已排除（实测不可用）

### `dsh-ego-browser@0.8.0`（ego lite 浏览器）— ❌ 与本机 dsh 不兼容
- 现象：`Error: plugin tree failed to load ... SyntaxError: The requested module '@deepseek-ai/dsh-settings' does not provide an export named 'settingsNamespace'`
- 根因：其 `lib/index.js:7` 需要 `@deepseek-ai/dsh-settings` 导出 `settingsNamespace`，而本机 dsh `0.1.2-rc.1`
  内置的 `@deepseek-ai/dsh-settings@0.1.2-rc.1` **未导出该符号**（属更新版本 API）。
- 佐证：其 `peerDependencies` 把 `@deepseek-ai/dsh-settings`、`@deepseek-ai/dsh-tools` 等**硬钉在 `0.1.0-rc.8`**，与本机运行时错位。
- npm 上 `dsh-ego-browser` **只有 `0.8.0` 一个版本**，无法降级到兼容版本。
- 因此：**不要**再走 `EGO_LINUX_CHROME` 那条路（那是 ego-browser 的 macOS 接线 workaround）。

### `@yeesy369/dsh-tool-browser@0.7.0` — ❌ 缺 provider，无法激活
- 它 `inject: ['tools','browser','attachments']`，需要一个名为 `browser` 的服务。
- 但 `@yeesy369/dsh-browser` 只是 **seam（接口定义）**：其源码注释写明
  `Service Definition for the DeepSeek Harness browser capability seam (ctx.browser)`。
- 本机**没有任何插件注册 `ctx.browser`**，故该插件恒为 `pending (waiting for service: browser)`，headless 下直接致命：
  `Error: dsh: 1 entry did not activate / @yeesy369/dsh-tool-browser: pending (waiting for service: browser)`。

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
