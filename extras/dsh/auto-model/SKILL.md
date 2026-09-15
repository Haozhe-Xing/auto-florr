---
name: auto-model
description: 自动调度模型调用——按当前压力分配多线程并发、单模型限流、失败自动冷却并切换到下一个模型。当需要并发问模型、或担心某个模型挂掉/变慢时使用。
---

# auto-model

把"**用哪个模型、同时能打几个、挂了怎么办**"从业务代码里抽出来，做成一层统一调度。

## 它解决什么

原来调用模型是写死一个模型名的，于是三个问题没人管：

1. **并发打爆**：多个请求同时出去，模型被打满，全部变慢甚至超时。
2. **不看压力**：永远挑同一个模型，哪怕它已经排了队，而别的模型还闲着。
3. **失败就挂**：某个模型 500 / 超时 / 回了解析不了的垃圾，整步决策直接失败，不会换一个试试。

## 三个机制

- **按压力分配**：压力 = `在飞请求 / 并发上限`。每次挑**最闲**的那个；一样闲时挑 EWMA 延迟更低（更快）的；再一样就按 `weight`。
- **单模型限流**：每个模型有 `maxConcurrency`，达到了就排队等（有 `queueTimeoutMs` 上限，不会死等）。
- **失败冷却 + 切换**：失败即冷却，连续失败按**指数退避**加长（`cooldownMs × 2^(n-1)`，上限 `cooldownMaxMs`），然后自动换下一个模型重试，最多 `attempts` 个。全部失败才抛异常，并把每个模型的错误都列出来。

## 用法

```bash
# 问一次（带图）
~/.dsh/skills/auto-model/scripts/call.sh --image shot.png --prompt "这是什么界面？"

# 纯文本，输出 JSON（含实际用了哪个模型、试了几次、各模型压力）
~/.dsh/skills/auto-model/scripts/call.sh --prompt "1+1=?" --json

# 多张图
~/.dsh/skills/auto-model/scripts/call.sh --image a.png --image b.png --prompt "比较这两张"
```

在代码里用：

```js
import { createRouter } from "./router.mjs";
const router = createRouter(cfg);                 // cfg = providers.json 的内容
const { result, entry, attempts } = await router.run(async (e) => {
  return await myHttpCall(e.api, e.model);        // 抛异常 = 这个模型失败
});
```

批量并发（每个 item 都带失败切换）：

```js
const out = await router.map(items, async (item, entry) => call(entry, item), { concurrency: 4 });
```

## 配置

`providers.json`：`models` 里可以写字符串，也可以写对象单独限流。

```jsonc
"models": [
  { "name": "qwen3.5-122b", "maxConcurrency": 2, "weight": 3 },  // 主力，准但慢
  { "name": "qwen2.5vl:3b", "maxConcurrency": 4, "weight": 1 }   // 快但弱，当泄压阀
]
```

`router` 段可覆盖：`attempts / cooldownMs / cooldownMaxMs / timeoutMs / maxConcurrency / queueTimeoutMs / mode`。

**`mode` 决定选模顺序，别乱改**（`router.mjs` 的 `pick()` 里有详细注释）：

| mode | 排序 | 用在哪 |
|---|---|---|
| `quality` | 权重高 → 压力小 → 延迟低 | **画质/准确率敏感**（游戏决策、文档抽取）。当前默认 |
| `balanced` | 压力小 → 延迟低 → 权重高 | 批量并发、谁快谁干 |
| `speed` | 延迟低 → 压力小 → 权重高 | 纯低延迟 |

为什么 quality 是默认：**顺序调用时所有模型压力都是 0**，balanced 会退化成"纯比延迟"，
又快又弱的小模型（`qwen2.5vl:3b`）就会**永远**中选，主力大模型一次都用不上。

⚠️ **key 不写进配置**，从环境变量 `LOCAL_API_KEY` 注入。

## 设计要点（改之前先看）

- **调度器自己不发网络请求**。它只负责"给你一个能用的模型 + 记健康度"，HTTP 由你传进去的 `task` 发。好处是整个调度器是纯逻辑，能脱离网络单测。
- **失败由调用方抛异常来判定**。不猜返回内容——所以"模型回了 200 但是一坨解析不了的垃圾"，调用方 `throw` 一下就算失败，调度器会换模型。这对 VLM 很关键（垃圾 JSON 很常见）。
- **空回复也算失败**（CLI 里已这么处理），否则调度器会以为这模型是好的，一直用它。
- **失败不更新延迟 EWMA**。踩过的坑：失败往往来得极快（404 只要 31ms），把失败耗时算进延迟，
  这个坏模型反而会变成"最快"的，冷却一过又被优先选中。EWMA 只统计**成功**调用的耗时。

## 谁在用

`ego-vlm-decide` 的 `call()` 通过 `router-bridge.mjs` **软接**了本调度器：找得到就用，
找不到退回单点直连（所以它能在没装 dsh 的机器上跑）。接上后日志里会有一条
`{"event":"router","ok":true,"mode":"quality","pool":[...]}`，据此可确认真的用上了。

## 测试

```bash
node ~/.dsh/skills/auto-model/scripts/test-router.mjs
```

24 条断言，全离线（用假 task，不发网络），覆盖：池展开、按压力挑最闲、并发不超上限、
失败换模型、冷却生效、全失败报错、map 保序、以及三种 `mode` 的选模顺序。
