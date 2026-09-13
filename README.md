# dsh-nuro-control

dsh（基于 cordis 的本地 AI agent）的「nuro-sama 式电脑自主控制」能力插件。

对标 Neuro-sama 的桌面操控范式：感知屏幕 → 本地 LLM 推理 → 执行鼠标/键盘 → 校验，形成全自主闭环。

## 状态

- 阶段：**方案与可行性评估**（见 `dsh-nuro-computer-control-plan.md`），尚未实现代码。

## 关键事实（实测）

- 本地推理端点：`http://openmac-studio.taila46635.ts.net:3000/v1`（OpenAI 兼容），token 来自环境变量 `LOCAL_API_KEY`。
- `qwen3.5-122b`：支持图像输入，但模型大、响应慢，用作**高层规划/推理**，必要时回退为慢速 VLM。
- `gemma4:latest`：纯文本，不支持图像（实测 400）。
- `qwen2.5vl:3b`：**已部署并验证的轻量 VLM**（3B），经 `:3000` 网关图像输入正常，用作**快速屏幕感知**（双模型管线中的"眼睛"）。通过 `ollama pull` 拉取到 openmac-studio 的 Ollama，自动出现在 `:3000` 网关。
- 感知采用**双模型管线**：`qwen2.5vl:3b` 快速「看屏幕」，结果交 `qwen3.5-122b` 决策。
- ⚠️ 踩坑：1×1 等极小 PNG 会被图像加载器拒（报 `Failed to load image or audio file`），与模型能力无关；感知务必用正常尺寸截图。

## 目录

- `dsh-nuro-computer-control-plan.md` — 完整方案、架构、可行性、风险与决策项。
- `LICENSE` — MIT。

## 归档

本仓库计划同步至 GitHub 存档（相关 API 见系统邮件；Agent 邮箱开通后推送）。
