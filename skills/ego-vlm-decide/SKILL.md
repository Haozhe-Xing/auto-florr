---
name: ego-vlm-decide
description: Vision decision layer - turns a screenshot plus a control model into a structured action via an OpenAI-compatible VLM gateway. Use when a loop needs to look at a screen and decide what to do next, for games or any other visual task.
metadata:
  version: "1.0.0"
  date: "2026-09-13"
  agent_created: true
---

# ego-vlm-decide

**看图 → 决策** 的独立一层。不碰浏览器、不认识具体游戏，任何视觉循环都能复用。

它是 OpenAI 兼容接口的薄封装：换模型/换网关只改 `providers.json` 或传参，不改代码。

## 模块

`scripts/decide.mjs`：

| 导出 | 作用 |
|---|---|
| `buildPrompt(def, opts)` | 由控制模型生成提示词（**不为单个游戏硬编码**） |
| `call(provider, b64, prompt)` | 调 `/chat/completions`，返回原始文本 |
| `parseAction(text)` | 抠出 JSON（容忍 ` ```json ` 代码块） |
| `decide(provider, b64, def, opts)` | 一步到位：图 + 定义 → 结构化动作 |
| `resolveProvider(input)` | 按名字取 provider，或直接收 `{api,key,model}` |

`opts.knowledge` 是一段**现成的文本块**（由 `ego-game-daemon/knowledge.mjs` 生成），
内容是"这个玩家自己的实测经验 + 外部攻略"。本层不认识它怎么来的，只管拼进去 ——
这样"经验怎么算"留在游戏那一层，"提示词怎么排"留在这一层，两边不互相污染。

`opts.strategy` 是"当前该用哪种打法"的指令块（由 `ego-game-daemon/strategy.mjs` 生成），
拼在**最末尾**（注意力最强的位置），并在文本里声明"冲突时按这里的来"。

两块的顺序是有讲究的，别调换：

```
controls → policy → knowledge（你的实测结论） → strategy（现在该切打法了）
```

越靠后越"针对当下"，也越容易压住前面的泛泛之谈。`buildPrompt(def)` 不传 opts 时行为不变，
所以本层可以脱离 `ego-game-daemon` 单独使用。

## 动作结构

```json
{ "screen": "ingame|menu|loading|dead", "aim": [0.5,0.5], "hold": 1500,
  "startAt": null, "clickAt": null, "note": "简短中文说明" }
```

四态区分是**踩坑得来的**，别合并：

- `loading` 与 `menu` 必须分开 —— 画面还在"连接中"时按钮根本没渲染，
  此时点击是纯浪费。早期没有这个状态，daemon 会对着空气狂点。
- `clickAt` 必须有 —— 教程弹窗/确认框会挡住画面，不点掉角色等于卡死。
- `startAt` 让模型现场指出"开始"按钮坐标，比写死的注册表值可靠
  （实测布局会变，写死值曾偏 80px）。

## provider 配置

`providers.json`：`{ default, providers: { 名字: { api, model, ... } } }`。
**key 不落盘**，由调用方从环境变量 `LOCAL_API_KEY` 注入。

## 已知模型表现（实测 florr.io）

| 模型 | 表现 |
|---|---|
| `qwen2.5vl:3b` | 快，但**弱**：常返回 `aim=[0.5,0.5]`（原地不动），note 会照抄 schema 占位文字 |
| `qwen3.5-122b` | 慢些，但能准确描述画面、给出可用坐标 |

**排障手段**：让 VLM 输出**结构化坐标/状态**而不是让它替你下结论 ——
在无法直接看图时，这是定位问题最有效的办法。
