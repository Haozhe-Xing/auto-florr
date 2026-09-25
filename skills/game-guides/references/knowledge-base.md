# 与 ego-game-daemon 知识库的集成

`game-guides` 的 `--save` 会把查到的攻略写进 **ego-game-daemon（florr 自动挂机 bot）** 的知识库目录，
格式与 bot 自带的写入器（`knowledge.mjs / addGuide`）完全一致，因此 bot 能直接读到。

## 目录布局

```
~/.workbuddy/ego-game-runs/            # 可用 EGO_RUNS_DIR 覆盖
└── <game>/                            # 例如 florr.io
    ├── guides/                        # ← game-guides --save 写这里
    │   └── <毫秒时间戳>-<安全标题>.md
    ├── experience.jsonl               # bot 实战经验（每死一条命写一条）
    └── mistakes.jsonl                 # bot 踩过的坑
```

## 攻略文件格式

```markdown
---
title: 配卡速查
source: 联网检索 (game-guides/lookup.mjs)
addedAt: 2026-09-19T04:35:11.728Z
---

（正文：按相关度排序的要点 + 来源 URL）
```

- 标题里的非 `\p{L}\p{N}._-` 字符会被替换成 `_` 并截断到 60 字符（防路径注入/过长）。
- 读取时按 `^---\n...\n---\n` 解析 frontmatter；`title` / `source` 取不到就回退文件名。

## bot 怎么用它（注入决策）

`knowledge.mjs / buildKnowledgeBlock(game, {def, maxGuides=2, guideChars=1500})`：

1. `listGuides(game)` 读全部攻略；
2. `scoreGuides(guides, keywordsFor(game, def))` 按关键词相关度排序；
3. 取**前 2 份**、每份截前 **1500 字**，拼进每步决策的知识块。

所以：**写进去越"贴题"，越容易被选中**。标题与正文里带上具体关键词（升级 / 配卡 / 天赋 / 合成）比泛泛而谈更容易命中。

> 冲突时**以实战经验为准**：知识块里经验（experience/mistakes）的优先级高于攻略 —— 攻略只是补充。

## 相关命令（bot 自带）

```bash
KB=~/.workbuddy/skills/ego-game-daemon/scripts/kb.sh
bash $KB florr.io               # 总览：战绩摘要 + 结论 + 避坑 + 攻略清单
bash $KB florr.io guides        # 只看已收集攻略
bash $KB florr.io block         # 打印**实际会注入决策**的那段文本（排障用）
bash $KB florr.io add-guide <标题> <文件路径|-> [来源]   # 手动加一份攻略（stdin 用 -）
bash $KB florr.io note "..."    # 手动记一条经验（纠正模型错误结论）
bash $KB florr.io lessons       # 只看提炼成的可执行结论
bash $KB florr.io mistakes      # 只看避坑记忆
```

## 每轮开局自动抓一批（bot 自带）

```bash
bash ~/.workbuddy/skills/ego-game-daemon/scripts/guides.sh florr.io "最佳配卡" "怎么刷经验"
# 或让挂机每轮开局自动刷新：
bash ~/.workbuddy/skills/ego-game-daemon/scripts/daemon.sh florr.io --minutes 60 --guides
```

`guides.sh`（= `guides.mjs`）抓的是 **curated 源清单 + 关键词检索的整页正文**（粗放）；
本 skill 的 `lookup.sh` 抓的是**按问题抽取的要点**（精准）。
两者写的是同一个 `guides/` 目录，互补：先用 `guides.sh` 铺量，再用 `lookup.sh --save` 补精准条目。
