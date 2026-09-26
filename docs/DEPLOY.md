# 从 0 部署 dsh · nuro-sama 式电脑自主控制

> 目的：当本机 dsh 突然崩溃 / 环境丢失时，凭本仓库可在**一台干净 macOS** 上完整重建「自动控制电脑」能力。
> 适用 dsh 版本：`0.1.2-rc.1`（本仓库验证环境）。其他版本命令可能略有差异。

---

## 0. 能力总览

| 层 | 组件 | 作用 |
|---|---|---|
| 规划/推理 | `qwen3.5-122b`（本地端点） | 决定下一步动作；**同时可直接看图** |
| 快速感知 | `qwen2.5vl:3b`（本地 VLM，快） | 看屏幕、读 UI（可选备用） |
| 控制执行 | `dsh-tool-computer@0.4.0` 插件 | 浏览器自动化（`computer_*`）+ 截图观测 |
| 宿主 | dsh（DeepSeek Harness，cordis 插件体系） | 编排 + 工具调度 |
| 模型网关 | `openmac-studio.taila46635.ts.net:3000`（OpenAI 兼容） | 统一暴露本地模型，token 走 `LOCAL_API_KEY` 环境变量 |

> 主题策略：**仅能力**（不包装 Neuro-sama 人设/语气）。动作执行在**本机**完成。

---

## 1. 前置条件

- macOS（本机执行动作需辅助功能授权）
- **Node.js ≥ 22**（dsh 运行环境；本机实测 v26.5.0 可用）
- **Chrome / Chromium / Brave / Edge** 任一已安装即可（`dsh-tool-computer` 的 Playwright provider 默认 `channel: "chrome"`，会直接拉起本机 Google Chrome）。
  - ✅ **无需额外配置**：不需要 `EGO_LINUX_CHROME`，也**不需要**下载 Playwright Chromium（`npx playwright install chromium` 可跳过；本机 `~/.cache/ms-playwright` 本就不存在，实测不影响）。
  - ⚠️ 2026-09-13 修订：早期文档要求设 `EGO_LINUX_CHROME`，那是已弃用的 `dsh-ego-browser` 的 macOS workaround，现在不再需要。
- 本地模型端点可达：`http://openmac-studio.taila46635.ts.net:3000/v1`，且 `LOCAL_API_KEY` 环境变量已设置
- `ollama` CLI（用于部署 VLM；本机实测 v0.32.13）

---

## 2. 安装 dsh

```bash
# 方式 A：全局安装
npm i -g @deepseek-ai/dsh
dsh --version          # 期望输出 0.1.2-rc.1 或目标版本

# 方式 B：临时运行（不全局安装）
npx @deepseek-ai/dsh web
```

dsh 用户目录默认在 `~/.dsh`。Web UI 监听 `127.0.0.1:3080`。

---

## 3. 配置模型端点与权限

把下面内容并入 `~/.dsh/settings.yaml`（参考 `config/settings.yaml.example`）：

```yaml
llm-pi-ai:
  providers:
    local:
      displayName: local
      apiKeyEnv: LOCAL_API_KEY
      api: openai-completions
      baseURL: http://openmac-studio.taila46635.ts.net:3000/v1
      defaultContextWindow: 262144
      defaultMaxTokens: 32768
      models:
        - id: qwen3.5-122b
          name: qwen3.5-122b
          contextWindow: 262144
          maxTokens: 32768
        - id: qwen2.5vl:3b        # 轻量 VLM，做快速感知
          name: qwen2.5vl:3b
          contextWindow: 32768
          maxTokens: 4096
agent-default-model:
  provider: local
  model: qwen3.5-122b
permission:
  defaultPreset: danger-full-access   # 自主操控需此权限；仅在可信工作区开启
```

> ⚠️ **不要**把真实 token 写进文件。`LOCAL_API_KEY` 通过环境变量提供（如写入 `~/.zshrc`：`export LOCAL_API_KEY="..."`）。

---

## 4. 部署轻量 VLM（快速"看屏幕"）

```bash
ollama pull qwen2.5vl:3b      # 约 3.2GB，数十秒~数分钟
```

拉取完成后，该模型会自动出现在 `:3000` 网关（`/v1/models` 可见）。验证：

```bash
python3 scripts/vision-probe.py
# 期望：qwen2.5vl:3b 经 :3000 返回对正常尺寸截图的有效描述
```

> ⚠️ **踩坑**：1×1 等极小/退化 PNG 会被图像加载器拒（报 `Failed to load image or audio file`），与模型是否支持视觉**无关**。感知务必用真实/正常尺寸截图。

---

## 5. 安装控制插件（优先复用现成插件）

本方案优先下载现成插件，而非从零自研。核心插件：

### 5.1 `dsh-tool-computer@0.4.0`（✅ 核心：浏览器自动化 + 截图）

> ⚠️ **不要安装 `dsh-ego-browser`（ego lite）**：它与 dsh `0.1.2-rc.1` **不兼容**——要求 `@deepseek-ai/dsh-settings`
> 导出 `settingsNamespace`，而本机内置的 `@deepseek-ai/dsh-settings@0.1.2-rc.1` 没有该导出；
> npm 上 `dsh-ego-browser` 仅 `0.8.0` 一个版本，无法降级。装了会让 profile 直接起不来
> （`SyntaxError: The requested module '@deepseek-ai/dsh-settings' does not provide an export named 'settingsNamespace'`）。
> 同理 `@yeesy369/dsh-tool-browser` 也不可用（需要没有任何插件注册的 `ctx.browser` 服务）。详见 `docs/PLUGINS.md`。

把插件声明写入目标 profile 的 `package.json`（以 headless 为例，即 `~/.dsh/profiles/headless/package.json`）：

```json
{
  "name": "dsh-profile-headless",
  "private": true,
  "dependencies": { "dsh-tool-computer": "^0.4.0" },
  "dsh": {
    "profile": {
      "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless", "dsh-tool-computer"],
      "patchReload": "startup"
    }
  }
}
```

- 插件自带 bundle patch（`cordis.patch.yml`），**无需**手动编辑 `cordis.patch.yml`。
- 工具：`computer_navigate` / `computer_snapshot` / `computer_screenshot` / `computer_click` / `computer_type` / `computer_press` / `computer_scroll` / `computer_fill` 等。
- `computer_screenshot` 会把截图**以图像 Block 直传模型**（源码注释即 `"you can see it"`），这是「感知」层的入口。

> ⚠️ **依赖树坑（实测）**：`dsh plugin add` 走 pnpm 时只落了 4 个包（部分安装），headless 下报
> `Cannot find package 'schemastery'`（或同类缺包错误）。
> 解法：把 headless 的 `node_modules` 软链到依赖完整的 web profile：
> ```bash
> cd ~/.dsh/profiles/headless
> rm -rf node_modules && ln -s ../web/node_modules node_modules
> ```

> 🍎 **macOS 浏览器接线（已简化，无需额外配置）**：provider 配置项默认即
> `channel: "chrome"` + `headless: true`，Playwright 会直接拉起**本机 Google Chrome**
> （`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`）。因此：
> - **不需要** `npx playwright install chromium`（本机确实也没装 Playwright Chromium，`~/.cache/ms-playwright` 不存在，但不影响）；
> - **不需要** `EGO_LINUX_CHROME`（那是 ego-browser 的 workaround，已弃用）。
>
> 仅当要附加到已运行的浏览器（CDP 模式，如手工 `chrome --remote-debugging-port=9222`）时，
> 才需要配置 provider 的 `cdpEndpoint`。

> 🔑 **Web UI 访问令牌**：dsh 启动时会把带 token 的地址打印到标准输出（通常在 `~/.dsh/dsh.stdout.log`），形如 `dsh web: http://127.0.0.1:3080/?token=b_xxxx`。浏览器打开该**完整 URL** 即可进入，无需另行登录；令牌仅本机有效。若更换端口（如 `dsh web --port 9090`），令牌会出现在对应启动日志里。

### 5.2 桌面级控制（鼠标/键盘/窗口）

`dsh-tool-computer` 主要覆盖**浏览器/网页**（浏览器内的点击/输入/滚动/截图）。若需操作系统级鼠标/键盘/窗口，二选一：
- 复用 dsh 既有能力或 macOS 原生工具（`osascript` / `cliclick` / `AXUIElement`）；
- 或后续补充专用桌面控制插件（本仓库 `docs/dsh-nuro-computer-control-plan.md` §5 已规划 `@deepseek-ai/dsh-nuro-control` 作为编排层）。

---

## 6. 授予辅助功能权限（本机执行动作必需）

- 系统设置 → 隐私与安全性 → **辅助功能**：允许 dsh 宿主进程（Node）及被拉起的浏览器。
- 系统设置 → 隐私与安全性 → **屏幕录制**：允许 dsh / 浏览器，以便截图观测。
- 注：这两项**仅在推进到浏览器外的桌面级控制（P3）时才真正必需**。当前的浏览器内闭环由 Playwright 驱动，**不依赖**系统辅助功能授权。

---

## 7. 端到端验证

0. **（必需）先声明图像模态**，否则「看图层」是瞎的——dsh 会在发送前把图像块剥掉。见下方 §7.1。
1. Headless 路线（推荐做回归，一次执行即退出）：
   ```bash
   env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy \
     dsh --profile headless "Open https://example.com in the browser. Then capture a screenshot of the page.
   IMPORTANT: Look at the screenshot image itself. State clearly whether you can actually SEE the image (yes/no),
   then describe what you visually observe: the colors, text placement, layout, and any heading or link text."
   ```
   > ⚠️ **必须 unset 代理**（本机走 VPN 直连场景），否则环境与真实使用场景不一致。
2. Web UI 路线（可选）：`dsh web`，日志会打印带 token 的地址 `http://127.0.0.1:3080/?token=b_xxxx`（见 §5.1 🔑）；权限选 **Full access**（对应 `danger-full-access`）。
3. **通过判据**：模型应回答能真实看到图像，并给出**只能由像素得出**的观察（颜色、对齐、留白）。
   若它回答 `does not support image input` 或只能复述 DOM 文本 → 说明图像被剥离，回头检查第 0 步。
4. 视觉探针：`python3 scripts/vision-probe.py`，或直接对网关 `/v1/chat/completions` 传图
   （实测 `qwen3.5-122b` / `qwen2.5vl:3b` / `gemma4:latest` 均接受图像输入）。
   > ⚠️ **排障陷阱**：`max_tokens` 过小表现为**空回答**而不是报错。实测 `max_tokens=20` 时
   > `gemma4:latest` 返回空字符串，提到 200 才正常作答；另两个模型不受影响。
   > 所以「返回空」不等于「不支持视觉」，先加 token 再下结论。

### 7.1 为什么必须配 `defaultInput`

`dsh-llm-pi-ai` 对图像做 **capability gating**：

```js
if (containsImage && !model.input.includes("image"))
  throw new LlmError(`pi-ai model "${model.id}" does not support image input`, "UNSUPPORTED_CONTENT");
```

本机是「未被内置 catalog 描述的自定义网关」，其图像能力必须在 provider 上显式声明
（`~/.dsh/settings.yaml`）：

```yaml
llm-pi-ai:
  providers:
    local:
      defaultInput: ["text", "image"]
```

**实测对照**：未配此行时，同一任务模型只能从 DOM 快照复述文字（拿不到颜色/排版）；配上后模型回答
"YES, I can clearly SEE the image"，并能描述背景色、链接蓝色带下划线、左对齐布局等像素级信息。

---

## 8. dsh 崩溃后的重建流程（本仓库的价值）

当本机 `~/.dsh` 损坏或换机时：

```bash
git clone <本仓库> dsh-nuro && cd dsh-nuro
# 1) 装 dsh（§2）
# 2) 写 ~/.dsh/settings.yaml（§3，token 走环境变量）
# 3) 部署 VLM（§4）：ollama pull qwen2.5vl:3b
# 4) 装插件（§5）：把 dsh-tool-computer 写进 profile 的 package.json（见 §5.1）
# 5) 授权（§6）→ 启动验证（§7）
```

所有命令、配置样例、验证脚本均在本仓库，无需回忆零散步骤。

---

## 9. 端口冲突排查（常见问题）

若 dsh 启动报 `EADDRINUSE 127.0.0.1:3080`：有残留进程占用端口。

```bash
lsof -i :3080          # 找到 PID
kill <PID>             # 清理残留 dsh/webserver 后再启动
```

> 📌 换端口时注意：本机 `8080` 可能已被 **Ollama Token Gateway 管理界面**占用（实测返回 `<title>Ollama Token Gateway 管理</title>`），`dsh web --port 8080` 会直接 `EADDRINUSE` 退出。选其它空闲端口（如 `9090`）即可。

---

## 10. 文件清单（本仓库）

```
README.md                              项目总览
LICENSE                                MIT
docs/dsh-nuro-computer-control-plan.md  完整方案/架构/可行性/风险
docs/DEPLOY.md                           本文件：从 0 部署指南
docs/PLUGINS.md                          插件清单与说明
docs/dsh-interface-spec.md               dsh 插件接口规范
docs/florr-loading-tls-diagnosis.md      「卡 loading」TLS 排障记录
ARCHITECTURE.md                         A/B/C 三层架构与同步机制
config/settings.yaml.example           dsh 配置样例（token 走环境变量）
config/ego-browser.config.yaml.example ego-browser 配置样例
scripts/deploy-vlm.sh                  部署 VLM
scripts/vision-probe.py                视觉能力验证
scripts/install-plugins.sh             插件安装一键脚本
```
