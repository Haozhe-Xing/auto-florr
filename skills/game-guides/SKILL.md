---
name: game-guides
description: 联网查游戏攻略（默认 florr.io）并按问题抽取要点，可选写入挂机 bot 的知识库。当用户要"查攻略/找攻略/游戏攻略"，或问某个游戏"怎么快速升级、最佳配卡、Build 流派、Boss 怎么打、天赋怎么点、合成成功率"等需要联网检索攻略的问题时使用；也用于把查到的攻略写进 ego-game-daemon（florr 自动挂机）的知识库，让它下一轮就参考。Triggers: 查攻略, 找攻略, 游戏攻略, florr 攻略, 怎么快速升级, 最佳配卡, build 流派, 攻略入库, game guide lookup.
metadata:
  version: "1.0.0"
  date: "2026-09-19"
  agent_created: true
---

# game-guides —— 查攻略（联网检索 + 按问题抽取要点）

把"查攻略"从"让模型凭记忆答"变成**真的联网抓、按问题抽要点**。默认 `florr.io`，任意游戏通用（`<game>` 是参数）。

本 skill **自包含**：只用 Node 内置能力，不 import 任何兄弟 skill。

## 何时用

- 用户说"查攻略 / 找攻略 / 游戏攻略"。
- 用户问某个游戏的具体问题：怎么快速升级、最佳配卡、Build 流派、Boss 打法、天赋怎么点、某机制数值。
- 需要把攻略**喂给自动挂机 bot**（ego-game-daemon）时 —— 用 `--save` 写进它的知识库。

## 核心命令

```bash
# 按问题查：输出按相关度排序的要点 + 来源
bash scripts/lookup.sh <game> "<问题>" [--top N] [--excerpts N]

# 查并写进 bot 知识库（bot 每轮自动挑最相关的注入决策）
bash scripts/lookup.sh <game> "<问题>" --save "<标题>"
```

例：

```bash
bash scripts/lookup.sh florr.io "怎么快速升级"
bash scripts/lookup.sh florr.io "最佳配卡 花瓣搭配" --save "配卡速查"
bash scripts/lookup.sh florr.io "天赋怎么点" --top 5 --excerpts 4
bash scripts/lookup.sh florr.io "合成成功率" --json          # 机器可读，便于再加工
```

| 参数 | 作用 |
|---|---|
| `--top N` | 最多取 N 篇命中页（默认 4） |
| `--per-chars N` | 每页最多读多少字符（默认 20000） |
| `--excerpts N` | 每页最多抽 N 条要点（默认 3） |
| `--save <标题>` | 把结果写进 `<runs>/<game>/guides/`，bot 下一轮起参考 |
| `--replace` | 配合 `--save`：**同话题只留一份**（先删旧的 `<标题>.md` / `*-<标题>.md`，再写成固定名）。定时刷新攻略时必须加，否则每刷一次多留一份，会把 bot 的 top-2 名额挤满近重复内容 |
| `--json` | 输出结构化 JSON |
| `--quiet` | 只输出写入路径（配合 `--save`） |

## 工作机制（为什么这么设计）

1. **检索用 Bing**：本沙箱里 duckduckgo / google / brave 被墙，只有 `bing.com` 可达（实测）。
   Bing 抽不到结果时回退到内置的 `CURATED[game]` 高质量源清单。
2. **抓页 + 最小 HTML 清洗**：去 script/style/nav/footer、解实体，不引入任何第三方依赖。
3. **抽取是纯确定性**：正文切句 → 打分 → 取 top 若干条。**不调模型** —— 所以离线可跑、
   可复现；"把要点讲成人话"由调用它的 agent 完成。
   打分与门禁（2026-09-25 重写，见下"要点质量"）：
   ① 先从问题里**剥出主题词**（去掉疑问词"怎么/如何"和修饰词"快速/最佳"）：
      `怎么快速升级 → 升级`、`最佳配卡 → 配卡`、`天赋怎么点 → 天赋`；
   ② 词元**带权**：主题词 w=3、其余 2-gram w=1；
   ③ **门禁**：必须命中主题词才算相关，只蹭到修饰词的一律出局；
   ④ 滤掉按键/UI 说明（"z是物品…"、"R 键：…"这类形态噪声）；
   ⑤ 讲"怎么做"的句子（含建议/优先/适合/因为…）**排序加分**，排在"只是提到这个词"之前。
4. **写库格式**与 ego-game-daemon 知识库一致：`<runs>/<game>/guides/*.md`，带 `title/source/addedAt` frontmatter。
5. **任何一步失败都跳过、不抛错** —— 攻略是补充，绝不拖垮调用方。

## 与挂机 bot（ego-game-daemon）配合

- 写库目录：`~/.workbuddy/ego-game-runs/<game>/guides/`（可用 `EGO_RUNS_DIR` 覆盖）。
- bot 由 `knowledge.mjs / buildKnowledgeBlock` 按关键词挑最相关的攻略注入决策；冲突时**以实战经验为准**。
- 查看/管理（bot 自带的 CLI）：

```bash
bash ~/.workbuddy/skills/ego-game-daemon/scripts/kb.sh florr.io guides      # 列出已收集攻略
bash ~/.workbuddy/skills/ego-game-daemon/scripts/kb.sh florr.io block       # 打印实际会注入决策的那段
bash ~/.workbuddy/skills/ego-game-daemon/scripts/kb.sh florr.io note "..."  # 手动记一条经验
```

细节见 `references/knowledge-base.md`。

## 要点质量（踩过一次，值得知道）

2026-09-25 之前，问「怎么快速升级」返回的是：

```
· florr是一款由M28自主研发的开放世界…以打怪升级武器来打更强的怪为核心元素。
· z是物品，x是技能，c是升级和合成，v是生物图鉴。
· 你可以直接拖拽花瓣完成换装，也可以使用数字键快速切换。
```

一条能用的都没有。这不是"没抓到"，是**抓到了但抓错了** —— 从外面看就是"攻略查出来了但没用"，
属于最难发现的静默退化。根因是词元**等权**：「快速」和「升级」一样值钱，于是
"R 键：快速交换" 靠修饰词就跟真答案同分。

修完后同一个问题：

```
· 升级拿到天赋点，优先点出 增加花瓣槽位 和 增加旋转速度 …        [0.65]
· 杀了大约10个怪后，点c来升级。                                    [0.50]
```

⚠️ 两条从坑里学来的、改代码时别违反的规则：

- **阈值别用绝对值配"随长度膨胀的分母"**。曾经设 `MIN_SCORE=0.2`，结果问「合成成功率」
  时 0 命中：它的分母是所有词元权重之和（total=16），只命中"合成"的句子被稀释到 0.1875，
  明明命中了主题词却被卡掉。现在阈值 0.08 只当兜底，**相关性交给"必须命中主题词"的门禁**。
- **别用 3-gram 当门禁**。中间试过要求命中"快速升""速升级"，结果全面 0 命中 ——
  正文里写的是"升级"，压根不会跟修饰词连着出现。主题词必须能**从问题里单独抽出来**。

回归测试：`node scripts/test-lookup.mjs`（21 条，钉住上面每一条）。

## 常见坑

- **问得太泛**（如"florr.io 攻略"）要点会很散。给出**具体子问题**（"怎么快速升级""配卡怎么选""合成成功率"）命中率高得多。
- **要点里带 `[分数]`**：0.6+ 基本是真命中，0.2 左右可能只是"提到了这个词"，自己判断一下再用。
- **命中 0 篇 → 通常是源里没这内容，不是脚本坏了**。换个说法（"升级"比"怎么快速升级"更容易命中），
  或先跑 `guides.sh <game>` 抓一批 curated 攻略再查。别为了"让它有输出"去放宽门禁 ——
  那等于把上面修掉的噪声放回来。
- Bing 结果里混导航/统计页：已在 `lookup.mjs` 里过滤常见噪音域名与静态资源后缀，但无法保证 100% 干净。
