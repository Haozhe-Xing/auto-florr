---
name: ego-game-play
description: Interactive step-by-step control of a browser game - open or resume a session, then move, click, and attack one step at a time with a screenshot after each action. Use when the user wants to watch or direct gameplay, or when debugging why a game will not start.
metadata:
  version: "1.0.0"
  date: "2026-09-13"
  agent_created: true
---

# ego-game-play

**单步控制**：一次动作，一张截图。适合人/Agent 手动驾驶，也适合排障。

依赖 `ego-browser-core`（浏览器/空间）+ `ego-game-registry`（游戏定义）。
要"自己一直玩"请用 `ego-game-daemon`。

## 三条命令

```bash
S=~/.workbuddy/skills/ego-game-play/scripts

$S/play.sh florr.io                 # 开局或续玩（spaceId 持久化）
$S/play.sh florr.io --fresh         # 真正开新空间
$S/act.sh  florr.io '{"wait":5000,"tag":"observe"}'
$S/status.sh                        # 诊断
```

## act.sh 的 spec

单步就是一个 JSON；**批量**则是 `{"steps":[...]}`，一次连上浏览器跑完、每步各截一张图。
排障和探 UI 时用批量，比反复起进程快得多（每次重连都要好几秒）。

| 字段 | 含义 |
|---|---|
| `aim: [fx,fy]` | 移动鼠标（cursor 类游戏 = 移动角色） |
| `click: [fx,fy]` | 点击 |
| `clickMany: [[fx,fy],...]` | 依次点击多个点 |
| `hold: ms` | 按住左键 ms 毫秒再松开（攻击） |
| `holdAt: [fx,fy]` | 先移到该点再按住 —— **长按**（画布游戏里长按常和单击绑不同逻辑） |
| `dragFrom` / `dragTo` | **拖拽**（`{"dragFrom":[x,y],"dragTo":[x,y]}`），背包"拖动花瓣以装备"用它 |
| `key: "t"` / `keys: ["1","2"]` | 按键 |
| `wait: ms` | 等待 |
| `label` / `tag` | 光标文案 / 截图文件名后缀 |

### 不用写坐标：让模型找（要 `LOCAL_API_KEY`）

| 字段 | 含义 |
|---|---|
| `find: "menuStart"` | 用**一句话描述**找单个元素 → 返回精确坐标（模型说"是哪个" + 二分定方位 + 像素定精确位置） |
| `findGrid: "loadoutSlots"` | 找**一排同类元素**，返回每一格坐标（可配 `count`） |
| `clickFound: true` | 找到后顺手点一下（**找不到就什么都不做**，绝不"随便点一个位置"） |
| `dragFrom` / `dragTo: "bagSlots"` | 拖拽端点也可以**直接写元素名**，省得手抄坐标 |

可用的元素名见 `ego-ui-locate` 的元素词表（`targets.mjs` 的 `VOCAB`），
也可以 `ui.sh <game> targets` 列出来。注册表里量过的坐标只是**提示**（有就更准更快），
**不填也能跑** —— 新游戏光靠描述就能找到按钮。

```bash
# 让模型找「开始」按钮并点它；再找底部那一排卡组槽位
$S/act.sh florr.io '{"steps":[
  {"find":"menuStart","clickFound":true,"wait":2500,"tag":"start"},
  {"findGrid":"loadoutSlots","tag":"deck"}]}'
```

单步执行顺序：find → findGrid → clickFound → aim → click → clickMany → hold → drag → key → keys → wait。坐标是 **0..1 相对值**。

```bash
# 批量：探查画布 UI 的常用写法
$S/act.sh florr.io '{"steps":[
  {"click":[0.0458,0.038],"label":"成就","wait":900,"tag":"i1a"},
  {"click":[0.0458,0.038],"label":"关掉它","wait":700,"tag":"i1b"}]}'
```

> 画布游戏的按钮**多半是开关**：同一个图标再点一次就关闭。逐个探 UI 时用这招，
> 比去找每个面板各自的 ✕ 省事。

## 排障：进不去游戏时怎么办

按顺序查，别一上来就重开：

1. `status.sh` 看 `spaceId` 和 state 是否健康
2. **先看截图** —— 停在菜单还是卡在"连接中"？
3. 卡在"连接中" → **只等**：`act.sh <game> '{"wait":60000,"tag":"patience"}'`。
   io 类游戏的连接可能持续一分钟以上；等待不足会让入口点击落在还没渲染的按钮上。
4. 确认按钮真的出现了，再让 VLM 或自己量一次坐标 —— **布局会随教程弹窗变化**，
   写死的坐标会失效（实测偏差可达 80px）。
5. 以上都无效才 `--fresh`（会开真正的新空间）。

**不要反复整页刷新** —— 会造成重启风暴，把一次正常的等待打成永久失败。
