---
name: ego-game-registry
description: Single source of truth for game definitions - URLs, entry steps, and the control model (how the character moves and attacks) that drives prompt generation. Consult when adding a new game, or when asking how a specific game is meant to be played.
metadata:
  version: "1.2.0"
  date: "2026-09-17"
  agent_created: true
---

# ego-game-registry

游戏的**唯一数据层**。只回答"这个游戏是什么、怎么操作"，不碰浏览器、不做决策。
换游戏 = 改 `games.json`，不用动任何代码。

## 模块

`scripts/registry.mjs`：`registry()` / `resolveGame(reg, name)` / `game(name)` / `list()`

匹配顺序：精确 → 忽略大小写 → 包含匹配 → 直接是 URL（按通用 canvas 游戏处理）。

## 字段

| 字段 | 说明 |
|---|---|
| `url` | 游戏地址 |
| `canvas` | 是否 canvas 渲染（决定要不要 `waitCanvas`） |
| `loadMs` | 打开页面后的初始等待 |
| `space` | 任务空间名（**同名幂等**，重开时会加时间戳） |
| `timing.connectMs` / `afterStartMs` | 连接与进入的耐心值。io 类游戏的"连接中"可能持续一分钟以上 |
| `entry` | 进入游戏的步骤：`wait` / `click` / `key` / `waitCanvas` / `waitFor` / `probe` / `setStorage` / `ensureStorage` / `reload` / `retry`。不认识的 `type` 只记一条 skip（加新类型打不挂老版本）；`probe` 判"主线程挂死"、`retry` 失败即重载重来 |
| `menuStartAt` | 菜单里"开始"按钮的相对坐标，用于轻量重进 |
| `controls` | **控制模型**，驱动提示词生成（见下） |
| `policy` | 玩法策略，原样进提示词 |
| `entryNotes` | 踩过的坑，排障时先读它 |
| `ui` | **画布 UI 地图**：顶栏 / 左下角功能键 / 卡组槽位 / 设置标签，全是实测坐标 |
| `talents` | 天赋树：开关坐标 + 面板/节点的**颜色连通块判据** |
| `backpack` | 背包（卡组编辑器）：开关坐标 + 花瓣格子的颜色判据 |
| `loadout` | 换装策略参数：`slots` / `minHeal` / `maxUtility` / `maxScan` / `maxChanges` / `boxSize` / `allowFill`。只决定"哪 5 张上场"，**合成不在这里** |
| `craft` | 合成面板：开关坐标 |
| `uiTargets` | **每个 UI 元素"长什么样"的一句中文描述**（可选）。有它就能让模型自己找按钮，**不用量坐标**（见下） |
| `stats.fields` | 要统计的成果指标（见 `ego-game-daemon` 的 `stats.sh`） |

## 不量坐标也能玩（`uiTargets` + 定位层）

`ui` / `talents` / `backpack` / `craft` 里的坐标现在是**提示（hint）**，不再是唯一真相：
`ego-ui-locate` 能靠"模型说是什么 + 二分问在哪半边 + 像素定精确位置"自己把元素找出来
（实测「开始」按钮：**给提示 18px，不给提示 18px**，而让模型直接报绝对坐标会偏 530px）。

所以接一个新游戏，**最少只需要写 `uiTargets`**：

```jsonc
"uiTargets": {
  "menuStart":      "主菜单正中央那个绿色、带播放箭头的『开始』按钮（左边写着「游客」）",
  "backpackButton": "左下角竖排三个方块里的最上面那格：背包按钮",
  "talentButton":   "左下角竖排三个方块里的中间那格：天赋按钮（右上角带数字角标的那个）",
  "talentNodes":    "天赋面板里那些可以被点亮、可以点的节点（灰暗/锁住的不算），把它们全部框住"
}
```

每一项可以是一句描述（简写），也可以是 `{ ask, expectSize, count, variable, hint }`。
想让它更准就顺手填个 `hint: [fx, fy]`（实测坐标）；不填也能跑。
元素名清单跑 `ui.sh <game> targets` 看，通用默认措辞在 `ego-ui-locate` 的 `VOCAB`。

定位精度可以在实机上客观标定：

```bash
/Users/claw/.dsh/skills/florr-autoplay/vendor/ego-ui-locate/scripts/verify.sh <game> --kind menuStart --truth <X,Y>
```

## 画布 UI 地图（`ui` / `talents` / `backpack` / `craft`）

画布游戏抓不到 DOM，所以这些坐标**不要靠看图估**——看图估实测能差几十像素、经常点空。
正确做法是用 `ego-browser-core` 的 `pixels.mjs` 从截图像素里算出来，再把结果写进注册表。
`talents.panel` / `talents.node` 这类也不是坐标，而是**判据**（颜色 + 容差 + 搜索区域 + 尺寸），
运行时由 `talents.mjs` 现算节点位置——因为节点会随加点而变化，写死没用。

> 判据（颜色/容差）只有在**确实比模型更稳**时才值得填；没有它，定位层会退回到
> "模型 + 二分 + 像素"那条通用路 —— 换新游戏时这就是默认。

坐标一律 `[fx, fy]` 相对值；判据里的 `box` 用的是**原生像素**（截图分辨率，如 1910×842）。

## controls 词汇表（关键）

| 字段 | 取值 | 影响 |
|---|---|---|
| `move` | `cursor` / `click` / `keys` | 提示词怎么解释 aim |
| `characterCentered` | `true`/`false` | `true` 时 aim 是**方向**（离中心越远越快）并启用空转保护；`false` 时 aim 是**目标点** |
| `attack` | `hold-lmb` / `click` / `none` | hold 的语义 |
| `notes` | 自由文本 | 原样进提示词 |

完整表见 `games.json` 顶部的 `$controlsSchema`。

## 新增游戏

**最短路径（不量任何坐标）**：

1. 填 `url` / `controls` / `policy` / `timing` / `entry`（`entry` 用相对坐标点一下入口即可）
2. 写 `uiTargets`：把每个按钮"长什么样"用一句话说清楚
3. 把踩到的坑写进 `entryNotes`

跑起来之后定位层会自己找按钮、把验证过的位置写进 `ui-cache.json`，越玩越准。
发现某个元素老是找不准时，再用 `pixels.mjs` 量一次坐标当 `hint` 补进去。

**坐标必须相对化**，写死像素换分辨率就失效。
**`timing` 宁可偏大** —— 等待不足会让入口点击落在还没渲染的按钮上，且会引发重启风暴。

## 自测：改完 `games.json` 必跑（毫秒级，不需要浏览器）

```bash
node scripts/test-registry.mjs    # 34 项
```

注册表是**纯数据驱动**，所以所有错误都长成"数据写错了"，而数据错误的典型症状是**运行时静默失效**：

| 写错了什么 | 不测的后果 |
|---|---|
| 步骤 `type` 拼错一个字母 | `runSteps` 只记一条 skip，**那一步等于没执行**，日志看着正常 |
| 坐标忘了写成小数（`[0.5, 44]`） | 点飞了，且不报错 |
| `retry.steps` 里漏了 `probe` | 页面挂死时不会触发重载 → 退化成"干等到天亮" |
| `ensureStorage` 忘了 `settleMs` | 改完设置没重载，设置**不生效** |

测试覆盖：`url/canvas/loadMs/entry` 必填、每个步骤类型都在 `runSteps` 白名单里（照
`STEP_TYPES` 的**单一真值**校验）、`at` 必须是 0..1 的相对坐标、`ui` 段里所有 `[x,y]` 与
`*X/*Y` 标量都在 0..1、`uiTargets` 每条都有可读描述、`controls` 取值必须来自文件自带的
`$controlsSchema`（**校验规则从文档解析**，所以两者不可能漂移）。
另有 florr 专属护栏：入口必须带 `retry` 且其中含 `probe`、`ui.realm` 四档映射与
`storageValues` 键一一对应、`ui.settingsGame` 记着"选项行要先悬停再按下再微移"那个交互坑。

## 让「自动换装 / 决策」也能复用（不止 florr）

`ego-game-daemon` 的换装链路原本有几处**写死 florr 规则**的地方，现在全部可以在这里覆写。
**不填 = 用 florr 的默认值**，florr 的行为完全不变；填了就能把同一套决策逻辑搬到别的应用
（别的游戏，或 auto model 下别的"选 N 个上场"场景）。

### `loadout`：规则表（换语义）

| 字段 | 默认（florr） | 说明 |
|---|---|---|
| `rarities` | 10 阶 common→unique | 稀有度阶梯，**从低到高**。换应用就换这张表 |
| `rarityAlias` | 中文/英文别名 | 把模型回的叫法映射回 `rarities` 里的名 |
| `rarityColors` | 8 种格子底色 | **按格子底色读稀有度**用的锚点（比问模型稳得多） |
| `uiSurface` | 面板蓝/灰 | 采到这些色说明没采到格子砖，按"读不出"处理（防误换） |
| `roleWords` | heal/defense/utility 词表 | 角色分类。**认不准 heal/defense 就没有保命卡保障** |
| `identifyPrompt` | florr 措辞 | 认名字的整段提示词，`{rarityList}` 会换成 `rarities` |
| `minHeal` / `maxUtility` | 1 / 1 | 硬约束：至少几个保命卡、最多几个功能卡 |

### `backpack`：实测时序（换机器/换游戏要重调）

`backpack.drag` = `{ holdMs, postMs, pumps }`（默认 420 / 220 / 2）；
`backpack.petalDetect` = `{ minW, maxW, minArea, maxArea, minBlob, uiGuard, uiGroups }`。
调法见 `ego-game-daemon` 的「接一个新应用」章节 —— 这两个是**真机量出来的**，不能靠猜。

### 开背包的坐标：键名不再写死

找"打开背包"的点按 `backpack.openAt` → `ui.actionBar` 里名字像背包的项（
`bag` / `backpack` / `inventory` / `背包` / `物品栏`… 大小写不敏感）→ 都没有才交模型。
所以**新游戏不用非得把键名叫「背包」**。
