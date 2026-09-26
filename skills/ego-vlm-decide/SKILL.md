---
name: ego-vlm-decide
description: Vision decision layer - turns a screenshot plus a control model into a structured action via an OpenAI-compatible VLM gateway. Use when a loop needs to look at a screen and decide what to do next, for games or any other visual task.
metadata:
  version: "1.1.0"
  date: "2026-09-15"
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
| `callOnce(provider, b64, prompt, opts)` | 只发一次请求，**不管调度**（含硬超时） |
| `call(provider, b64, prompt, opts)` | 走调度器调一次，返回原始文本（调度器不在就退回直连） |
| `parseAction(text)` | 抠出 JSON（容忍 ` ```json ` 代码块） |
| `decide(provider, b64, def, opts)` | 一步到位：图 + 定义 → 结构化动作 |
| `routerInfo()` | 调度器接线情况（给日志用：`{ok, mode, pool}`） |
| `resolveProvider(input)` | 按名字取 provider，或直接收 `{api,key,model}` |

`call()` 的 `opts.onMeta(meta)` 会拿到 `{model, key, attempts, via}` —— 实际是哪个模型答的、
重试了几次、走的调度器还是直连。无人值守时靠它发现"静默降级"。

## 模型调度（dsh auto-model）

`call()` 默认**走 dsh 的 `auto-model` 调度器**（`~/.dsh/skills/auto-model/scripts/router.mjs`），
拿到的是多模型并发 + 压力感知 + 失败自动切换；找不到调度器就退回单点直连，
所以本技能在没有 dsh 的机器上照常能用（`router-bridge.mjs` 就是干这个的）。

三个关键设计，都是真机踩出来的：

- **多模型时要用 quality 模式**（`router.mode`）。顺序调用时所有模型压力都是 0，若按"延迟优先"排序，
  又快又弱的小模型会**永远**中选，主力大模型一次都用不上 —— 输出质量直接塌掉。
  quality 是"权重高 → 压力小 → 延迟低"：强模型只要还有余量就一定用强的。
  ⚠️ **但本层只是把配置原样透传**：实际取值 = `providers.json` 的 `router.mode`，
  当前写的是 **`speed`**（池里只有一个模型时三种 mode 完全等价，所以一直没暴露这个不一致）。
  **加第二个模型之前必须先改**：`speed` 的第一个排序键是延迟，而延迟用 `ewma ?? Infinity`，
  新模型的 ewma 是 `null` → 被当成"无限慢" → 只要首选模型没打满（`inFlight < maxConcurrency`）
  就**永远轮不到它**（离线实测：两个同权重模型、6 次顺序请求全落 A，B 一次没用上）。
- **失败不更新延迟 EWMA**。失败往往来得特别快（404 只要几十毫秒），
  把失败耗时算进延迟，那个坏模型反而会变成"最快"的，冷却一过又被优先选中。
- **失败要冷却 + 指数退避**，否则每次都先撞一遍南墙。
- **单请求 = 单模型**：`router.run()` 每次只挑**一个**模型，没有集成/投票/多模型对比。
  所以"两个模型并行"只在**同时有 ≥2 个请求在飞**（`router.map(..., { concurrency: n })`）时才成立；
  顺序调用（挂机主循环就是）永远是单模型。而且第二个模型通常只是**溢出/备胎**：
  `quality` 下它要等强模型打满才轮到。

### 模型池体检（改模型配置前后都跑一遍）

```bash
node scripts/probe-pool.mjs        # 真实池 + 分流实验；**全程离线**，不占 VLM 网关并发
node scripts/probe-pool.mjs --dump    # 只看真实池
node scripts/probe-pool.mjs --spread  # 只跑分流/死旋钮实验
```

它会打印：池里**实际**有哪些模型（各自 `maxConcurrency`/`weight`/`timeout`）、
**哪些限流旋钮是死的**、给两个模型时**哪些 mode 真会分流**。

⚠️ **`router.maxConcurrency` 与 CLI `--concurrency` 是死旋钮**：两者都只落进
`createRouter` 的 `D.maxConcurrency`，而 `router.mjs` **没有任何地方读这个值**。
有效的只有 `models[i].maxConcurrency` 和 provider 级 `maxConcurrency`；
且它是**单模型**上限，全局上限 = 各模型之和。

⚠️ **挑模型之前先看 `capabilities`，不要只看模型 id**。网关 `/v1/models` 列出来的名字看着都能用，
但**有名字 ≠ 有能力**：本机实测 `gemma4:latest` 只有 `completion`/`tools`/`thinking`、
`muse-glimmer` 只有 `completion`、`nomic-embed-text` 只有 `embedding` —— 拿它们做视觉决策等于闭着眼。
查法：`curl -s --noproxy '*' http://localhost:11434/api/tags`（ollama 会带 `capabilities`）。

⚠️ **本机有两个视觉模型在跑，但只有一个进了池**（2026-09-23 实测）：

| 模型 | 谁在服务 | 端点 | 视觉 | 备注 |
|---|---|---|---|---|
| `qwen2.5vl:3b` | ollama | `:11434` | ✅ | 池里唯一在用；11~31s，并发时 ~53s |
| `qwen3.5-122b` | mlx-vlm | `:8088` | ✅ | **在跑**，但 106s/次，被判定为"429 放大器"而移出池 |
| `muse-glimmer` | llama.cpp | `:8090` | ✗ | 只有 completion |
| `gemma4:latest` | ollama | `:11434` | ✗ | 只有 completion/tools/thinking |

`openmac-studio.taila46635.ts.net` **就是本机**的 tailscale 名；`:8088` **只绑 `127.0.0.1`**
（`:11434`/`:3000`/`:8090` 绑 `*`）→ **用 tailscale 域名探 8088 会得到"连不上"，会误判成服务没起。**
要探本机服务一律用 `localhost`。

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

字段由 `buildPrompt(def, opts)` 按注册表**条件拼接**（`stats` 只在该游戏声明了 `stats.fields` 时出现），
所以下面的形态是 florr.io 的全量口径；要看线上真实产物用 `ego-game-daemon/scripts/dump-prompt.mjs`。

```json
{ "screen": "ingame|menu|loading|dead|panel", "aim": [0.5,0.5], "hold": 1500,
  "startAt": null, "clickAt": null, "stats": { "level": null },
  "danger": 0, "threat": "", "note": "简短中文说明", "lang": null, "pickup": null }
```

四态区分是**踩坑得来的**，别合并：

- `loading` 与 `menu` 必须分开 —— 画面还在"连接中"时按钮根本没渲染，
  此时点击是纯浪费。早期没有这个状态，daemon 会对着空气狂点。
- `clickAt` 必须有 —— 教程弹窗/确认框会挡住画面，不点掉角色等于卡死。
- `startAt` 让模型现场指出"开始"按钮坐标，比写死的注册表值可靠
  （实测布局会变，写死值曾偏 80px）。
- `danger`/`threat` 是**秒级避险**的输入：`danger>=0.7` 时 daemon 强制 `hold=0`。
- `lang` 是**界面语言出口**（2026-09-23 加）：界面文字既不是中文也不是英文时，模型填
  `"zh_CN"`/`"en"` 表达"要改语言"，改由 daemon 写游戏设置执行（**不让模型点设置菜单**）。
  解析层只收规范值（`zh-CN`/`zh`/`中文`/`english` 都会收敛），其余一律丢成 `null`；
  缺字段也当 `null`。背景见 `ego-game-daemon/SKILL.md` 的「界面语言」一节 ——
  语言一漂，卡组名全变，保命卡分类会**静默**失效。
- `pickup` 是**拾取目标**（2026-09-23 加，玩家要求"拾取卡牌优先"）：模型决定去捡的那个
  掉落物的 0..1 坐标。本作是**走上去自动拾取**，所以它是个**声明**、不是点击坐标 ——
  **目前只记录、不改行为**（`aim` 仍由模型自己给）。填了能在日志里统计"到底有没有在捡东西"；
  不填就是 `null`，零影响。口径同其它坐标字段：越界夹到 0..1，垃圾（字符串/对象）一律丢。
  提示词【拾取优先】那一块的三条关键约束：① 说清掉落物**长什么样**（地上的小方块 + 花瓣图标，
  否则 3b 认不出）；② 点明**不用点、走过去就行**（给了 clickAt 反而白费一步）；
  ③ **唯一的例外是保命** —— `danger>=0.7` 时不许为捡卡往危险里钻（否则死亡率反升）。

## 一个「模型驱动的层没生效」时先怀疑谁（2026-09-26 用真帧探针换来的）

**症状**：某个靠模型判断的层（区域分类 / 认名 / 换装 / 分区）在日志上"看起来在工作"，
但下游行为一次都没变。**默认怀疑对象应该是自己的判据代码，不是模型的智力。**

实例（区域分类层）：线上 `ui_layout` 事件里模型**两个区域都答对了**，
但 `ui-layout.json` 一直是 `regions:{}`，事件里永远 `votes:0` / `source:"registry"` ——
原因是我们判"两帧报的是不是同一块"只用了 `IoU >= 0.75`，而那一层的框**本来就是粗的**
（"只框一排" vs "框两排"两个答案都对，IoU 只有 0.37）→ 票永远攒不够。

### 方法：离线跑真帧 + 真 VLM，把"新旧判据"并排投一遍票
不要靠"等线上下一轮"来 debug（一轮可能几十分钟，而且事件里往往只记了名字，
`votes:0` 这种问题在事件里**查不动**）。做法（见 `auto-florr/tools/probe-region-layout.mjs`）：

1. 从 `~/.workbuddy/ego-game-runs/<game>/` 挑**真实跑过的那几帧**
   （`*-d{N}.png` 就是 daemon 每一步真正看过的帧；先确认它们确实是局内帧 ——
   用像素判据验一遍，别把死亡页/菜单页当成局内）。
2. 直接 import 那一层的模块，用真 `provider` 调真 VLM（`LOCAL_API_KEY` 在环境里，
   provider 从 `providers.json` 取 default），把模型**真答出来的框/名字**全部打出来。
3. 把两套判据（新的 / 旧的）各喂一遍同样的答案，看**票数差在哪**。
4. 专门查**假成功**：那个层"成功"了，是真的用上了它的输入，还是下游悄悄回落了兜底？
   （区域分类的实例：`readDeck` 在 roi 里探不到卡组会静默回落静态常数，照样 `ok=true`/14 格，
   唯一破绽是 `probed=false` —— 破绽一直摆在那儿，没人看就永远查不出来。）

### 三条反复出现的坑（都是"自己的"，不是模型的）
- **形状不对 ≠ 答案不对**：模型答 `[...]` / 只答一项 / 用像素坐标，解析器要能容忍 ——
  实测有一个**正确答案**就因为外面套的是裸数组被整条丢掉。
- **回复被 `max_tokens` 截断**：整份 JSON 坏了，但已写完整的那几项要能救回来
  （`salvagePairs` 那类做法）；同时用"输出要紧凑、一行 JSON"压 token。
- **别把兜底的功劳记在模型头上**：闭环回报"成功"时，要能区分
  "输入真的被用上了" 与 "输入没用、下游用兜底救了场"。

## provider 配置

`providers.json`：`{ default, providers: { 名字: { api, model, ... } } }`。
**key 不落盘**，由调用方从环境变量 `LOCAL_API_KEY` 注入。

### 一个 provider 条目 = 一条**独立**的路（2026-09-26）

条目不只是"换网关地址"，它同时是**隔离边界**：调用方可以拿某个条目单独喂给某条慢路，
而不占用主决策链的并发额度。目前有两条，用途**刻意分开**：

| 条目 | 模型 | 谁在用 | 为什么 |
|---|---|---|---|
| `local-tailscale`（= `default`） | `qwen2.5vl:3b` | **每步决策**（daemon 主循环） | 必须能在单步预算内返回（实测 7~31s）；弱，但每一步都问得起 |
| `local-region` | `qwen3.5-122b` | **只给区域分类**（daemon 的 `--region-provider`，默认就指这里） | 这门调用是全流程**唯一允许慢**的（一轮只问 2 次）→ 用弱模型问 8 次不如用强模型问 2 次 |

怎么指定：`resolveProvider(name)` 按名字取；daemon 侧是 `--region-provider <名字>`
（传 `none`/`off`/`-` = 不指定，走主 provider + router）。
⚠️ 指定了具体条目就**必须关掉 router**（`callOpts.router = false`），否则会被随机路由回弱模型，
而日志里只会看到"答案质量忽好忽坏"。解析不到名字时**发事件说明**（`ui_layout_provider`），
不许静默降级 —— "用错模型还看不出来"比报错难查得多。

## 已知模型表现（实测 florr.io）

| 模型 | 表现 |
|---|---|
| `qwen2.5vl:3b` | **每步决策在用的那个**，也是机群唯一声明 `vision` 的。快，但**弱**：常返回 `aim=[0.5,0.5]`（原地不动），note 会照抄 schema 占位文字；**给区域框也不行** —— 4 张真局内帧上定位卡组栏 **0/4**，而且方差极大（右侧细条 / 顶部整行 / 右半屏），靠投票永远攒不够票 |
| `qwen3.5-122b` | 准。2026-09-19 曾因 **106s/次 + "全局 429 的放大器"从每步决策的池里整条移除**（不是降权）。2026-09-26 **回到 `local-region`**：只在"区域分类"这门一轮问 2 次的慢路上用，走独立条目 → 不占主链并发。同 4 帧实测 **4/4 覆盖真值（IoU 0.98）、14~18s**（不是 106s —— 那 106s 是整帧 + 长输出的最坏值） |
| `gemma4:latest` | ✗ **无 vision**（capabilities 只有 `completion`/`tools`/`thinking`）→ 不能做视觉决策 |
| `muse-glimmer` | ✗ **无 vision**（只有 `completion`）→ 不能做视觉决策 |
| `nomic-embed-text` | 只有 `embedding`，与决策无关 |

> 教训（值得单独记）：**"这个模型不行"要写成"这个模型不行做这件事"**。
> 2026-09-19 把 122B 判死时，结论其实是"它不该走每步决策这条路"；
> 写成"已从池里移除"之后，半年后没人记得它还能干什么，于是又有人想把它加回主池。
> 现在 `providers.json` 的 `notes` 里显式写着这件事。
>
> 另：122B 的服务**从来没停过** —— mlx-vlm 仍在 `127.0.0.1:8088` 上跑
> `mlx-community/Qwen3.5-122B-A10B-4bit`，dsh 的 `describe-image` / `tdai-memory` 一直在用它。


**排障手段**：让 VLM 输出**结构化坐标/状态**而不是让它替你下结论 ——
在无法直接看图时，这是定位问题最有效的办法。
