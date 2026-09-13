# 插件清单（dsh · nuro 电脑自主控制）

> 策略：**优先复用现成插件**，而非从零自研。以下是本方案涉及/规划的插件。

## 已采用

### dsh-ego-browser（ego lite 浏览器）
- 来源：`dsh plugin --profile web add dsh-ego-browser`（npm，0.8.0）或 `github:Fisfzy/ego-browser`
- 作用：把 ego-lite（给 AI Agent 的 Chromium）接入 dsh，提供 13 个 `ego_*` 结构化工具：
  - `ego_space_open` / `ego_navigate` / `ego_snapshot`（语义树）/ `ego_click` / `ego_fill`
  - `ego_screenshot` / `ego_wait_for_selector` / `ego_wait_for_url` / `ego_captcha` / `ego_auth_flush` / `ego_doctor` / `ego_help` 等
- 依赖：本地 Chrome/Chromium/Brave/Edge；GUI 版 dsh Web（观测面板）
- 权限：需 `danger-full-access`（对应 Web UI 的 Full access）
- 任务空间隔离：多个 space 的 Cookie 互相隔离，登录在对应 space 内完成
- 已知坑：dsh 0.1.2-rc.1 上 postinstall 钩子非致命失败（见 DEPLOY.md §5.1）；包主体已安装即可用
- 安装后重启 dsh，Web UI 才会出现 `/ego-browser` 斜杠命令

## 规划中（按需自建）

### @deepseek-ai/dsh-nuro-control（编排层，可选）
- 定位：把「感知（qwen2.5vl:3b）→ 推理（qwen3.5-122b）→ 执行（ego_* + 桌面工具）→ 校验」串成自主闭环
- 仅能力、不包装人设（用户决议：仅能力）
- 桌面级鼠标/键盘/窗口控制：可复用 macOS 原生（`osascript` / `cliclick` / `AXUIElement`），或后续补专用插件
- 见 `dsh-nuro-computer-control-plan.md` §5

## 验证清单
- [ ] `ollama list` 含 `qwen2.5vl:3b`
- [ ] `:3000/v1/models` 含 `qwen2.5vl:3b` 与 `qwen3.5-122b`
- [ ] `python3 scripts/vision-probe.py` 对 `qwen2.5vl:3b` 返回有效描述
- [ ] dsh Web UI 出现 `/ego-browser`，`ego_*` 工具可用
- [ ] 辅助功能 / 屏幕录制权限已授予
