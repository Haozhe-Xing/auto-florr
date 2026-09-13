# dsh-nuro-control

dsh（DeepSeek Harness）的「nuro-sama 式电脑自主控制」能力。**本仓库是完整、可重建的部署存档**——当本机 dsh 崩溃或换机时，可凭此从 0 恢复。

对标 Neuro-sama 的桌面操控范式：感知屏幕 → 本地 LLM 推理 → 执行动作 → 校验，形成全自主闭环。

## 策略决议（已确认）
- **动作执行在本机**（claw 的 Mac）。
- **仅能力**，不包装 Neuro-sama 人设/语气。
- **优先复用现成插件**：核心控制用 `dsh-ego-browser`（ego lite 浏览器），而非从零自研。

## 架构
| 层 | 组件 | 作用 |
|---|---|---|
| 规划/推理 | `qwen3.5-122b`（本地端点） | 决定下一步动作 |
| 快速感知 | `qwen2.5vl:3b`（本地 VLM） | 看屏幕、读 UI |
| 控制执行 | `dsh-ego-browser`（ego lite） | 浏览器/网页自动化 + 截图观测 |
| 宿主 | dsh（cordis 插件体系） | 编排 + 工具调度 |
| 网关 | `openmac-studio.taila46635.ts.net:3000`（OpenAI 兼容） | 暴露本地模型，token 走 `LOCAL_API_KEY` |

## 从 0 部署
详见 **[docs/DEPLOY.md](docs/DEPLOY.md)** —— 含前置、安装 dsh、配置模型端点、部署 VLM、安装插件、授权、端到端验证、崩溃重建流程。

## 目录
```
README.md                              本文件
LICENSE                                MIT
dsh-nuro-computer-control-plan.md      完整方案/架构/可行性/风险
docs/DEPLOY.md                         从 0 部署指南（核心）
docs/PLUGINS.md                        插件清单与说明
config/settings.yaml.example           dsh 配置样例（token 走环境变量）
config/ego-browser.config.yaml.example ego-browser 配置样例
scripts/deploy-vlm.sh                  部署 VLM
scripts/vision-probe.py                视觉能力验证
scripts/install-plugins.sh             插件安装一键脚本
```

## 关键事实（实测）
- 本地端点 `http://openmac-studio.taila46635.ts.net:3000/v1`（OpenAI 兼容），token 来自 `LOCAL_API_KEY`。
- `qwen3.5-122b`：支持图像，但模型大、响应慢，做规划/推理。
- `qwen2.5vl:3b`：**已部署并验证的轻量 VLM**，经 `:3000` 网关看图正常，做快速屏幕感知。
- `gemma4:latest`：纯文本，不支持图像。
- `dsh-ego-browser`（ego lite）：提供 13 个 `ego_*` 浏览器自动化工具。
- ⚠️ 踩坑：1×1 等极小 PNG 会被图像加载器拒（与模型能力无关）；感知务必用正常尺寸截图。

## 归档
本仓库同步于 GitHub（`auto-florr`），作为 dsh 电脑控制能力的完整备份。
