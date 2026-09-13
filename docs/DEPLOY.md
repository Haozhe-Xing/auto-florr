# 从 0 部署 dsh · nuro-sama 式电脑自主控制

> 目的：当本机 dsh 突然崩溃 / 环境丢失时，凭本仓库可在**一台干净 macOS** 上完整重建「自动控制电脑」能力。
> 适用 dsh 版本：`0.1.2-rc.1`（本仓库验证环境）。其他版本命令可能略有差异。

---

## 0. 能力总览

| 层 | 组件 | 作用 |
|---|---|---|
| 规划/推理 | `qwen3.5-122b`（本地端点，慢但强） | 决定下一步动作 |
| 快速感知 | `qwen2.5vl:3b`（本地 VLM，快） | 看屏幕、读 UI |
| 控制执行 | `dsh-ego-browser` 插件（ego lite 浏览器） | 浏览器/网页自动化 + 截图观测 |
| 宿主 | dsh（DeepSeek Harness，cordis 插件体系） | 编排 + 工具调度 |
| 模型网关 | `openmac-studio.taila46635.ts.net:3000`（OpenAI 兼容） | 统一暴露本地模型，token 走 `LOCAL_API_KEY` 环境变量 |

> 主题策略：**仅能力**（不包装 Neuro-sama 人设/语气）。动作执行在**本机**完成。

---

## 1. 前置条件

- macOS（本机执行动作需辅助功能授权）
- **Node.js ≥ 22**（dsh 运行环境；本机实测 v26.5.0 可用）
- **Chrome / Chromium / Brave / Edge** 任一已安装（ego lite 运行时依赖；用 `EGO_LINUX_CHROME` 指定二进制路径）。**macOS 特别注意**：ego-browser 自带的 `ego-chrome-wrapper.sh` 只搜索 Linux 常见路径，**不会**自动找到 macOS 的 `Chrome.app`。启动 dsh **前**必须 `export EGO_LINUX_CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"`，否则浏览器起不来。建议把这句写进 `~/.zshrc`。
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

### 5.1 ego-browser（ego lite 浏览器，提供 `ego_*` 工具）

```bash
dsh plugin --profile web add dsh-ego-browser
```

- 安装后提供 28 个 `ego_*` 工具（如 `ego_navigate`、`ego_screenshot`、`ego_snapshot`、`ego_click`、`ego_fill`、`ego_cdp`、`ego_scroll`、`ego_key` 等）：语义快照、语义定位点击、表单填充、截图、CDP 控制、任务空间隔离等。
- 会把 `ego-browser` CLI + Skill 装入 `~/.agents/skills/`；dsh 会扫描该目录与项目内 `.agents/skills/`。
- 安装后**完全退出并重启 dsh**，Web UI 才会加载 `/ego-browser` 斜杠命令。

> ⚠️ **已知小坑（非致命）**：在 dsh 0.1.2-rc.1 上，`dsh-ego-browser@0.8.0` 的 postinstall 钩子 `scripts/fix-tool-conflicts.sh` 会因 `sed` 目标文件缺失而报错（`memory_write`→`living_memory_write` 重命名），导致 `pnpm` 退出码非 0。但**包文件已正确安装到 `~/.dsh/profiles/web/node_modules/dsh-ego-browser`**，插件主体可用。可忽略该告警；如需消除，可手动确认无 `memory_write` 工具名冲突即可。
>
> 备选来源（社区版，含 GitHub 源与可复现 commit 固定）：`dsh plugin --profile web add github:Fisfzy/ego-browser`（安装来自 GitHub 的源码，可能运行 prepare 构建脚本；如需可复现，固定 commit：`...#41f791af9dcf29f1b14102add921a545f9e6c0c8`）。

> 🍎 **macOS 浏览器接线（关键）**：ego-browser 的 `bin/ego-chrome-wrapper.sh` 仅搜索 Linux 路径（`/usr/bin/google-chrome*` 等），在 macOS 上找不到 `Chrome.app`。必须在**启动 dsh 之前**设置 `EGO_LINUX_CHROME` 指向你的 Chrome 二进制，否则运行 ego 任务会报 `no Chrome/Chromium binary found`：
> ```bash
> export EGO_LINUX_CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
> ```
> 已确认本机 Chrome 150.x 带 `--no-sandbox` 可正常启动。该变量建议写入 `~/.zshrc` 常驻。

> 🔑 **Web UI 访问令牌**：dsh 启动时会把带 token 的地址打印到标准输出（通常在 `~/.dsh/dsh.stdout.log`），形如 `dsh web: http://127.0.0.1:3080/?token=b_xxxx`。浏览器打开该**完整 URL** 即可进入，无需另行登录；令牌仅本机有效。若更换端口（如 `dsh web --port 9090`），令牌会出现在对应启动日志里。

### 5.2 桌面级控制（鼠标/键盘/窗口）

ego-browser 主要覆盖**浏览器/网页**。若需操作系统级鼠标/键盘/窗口，二选一：
- 复用 dsh 既有能力或 macOS 原生工具（`osascript` / `cliclick` / `AXUIElement`）；
- 或后续补充专用桌面控制插件（本仓库 `dsh-nuro-computer-control-plan.md` §5 已规划 `@deepseek-ai/dsh-nuro-control` 作为编排层）。

---

## 6. 授予辅助功能权限（本机执行动作必需）

- 系统设置 → 隐私与安全性 → **辅助功能**：允许 dsh 宿主进程（Node）及 ego lite 浏览器。
- 系统设置 → 隐私与安全性 → **屏幕录制**：允许 dsh / ego，以便截图观测。

---

## 7. 端到端验证

1. 启动 dsh：`dsh web`（或 `npx @deepseek-ai/dsh web`），启动日志会打印带 token 的地址（见 §5.1 🔑 说明），形如 `http://127.0.0.1:3080/?token=b_xxxx`，浏览器打开该完整 URL 进入。
2. 权限菜单选 **Full access**（对应 `danger-full-access`）。
3. 在输入框输入 `/ego-browser`，确认 Skill 已加载、出现 `ego_*` 工具。
4. 给一个浏览器任务（如"打开 example.com 并截图"），确认闭环跑通。
5. 视觉：用 `scripts/vision-probe.py` 确认 `qwen2.5vl:3b` 能看图。

---

## 8. dsh 崩溃后的重建流程（本仓库的价值）

当本机 `~/.dsh` 损坏或换机时：

```bash
git clone <本仓库> dsh-nuro && cd dsh-nuro
# 1) 装 dsh（§2）
# 2) 写 ~/.dsh/settings.yaml（§3，token 走环境变量）
# 3) 部署 VLM（§4）：ollama pull qwen2.5vl:3b
# 4) 装插件（§5）：dsh plugin --profile web add dsh-ego-browser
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
dsh-nuro-computer-control-plan.md     完整方案/架构/可行性/风险
docs/DEPLOY.md                         本文件：从 0 部署指南
docs/PLUGINS.md                        插件清单与说明
config/settings.yaml.example           dsh 配置样例（token 走环境变量）
config/ego-browser.config.yaml.example ego-browser 配置样例
scripts/deploy-vlm.sh                  部署 VLM
scripts/vision-probe.py                视觉能力验证
scripts/install-plugins.sh             插件安装一键脚本
```
