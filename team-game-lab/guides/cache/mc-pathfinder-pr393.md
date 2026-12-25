# PATHFINDER · mineflayer-pathfinder 2.4.5 卡住与脱困实战档案

source: https://github.com/blueziii/mcp-mc-agent/blob/main/PATHFINDER.md

所以按"先找现成方案"的原则，改用 PrismarineJS 官方项目 **[mineflayer-pathfinder](https://github.

loadPlugin(pathfinder)`，设 `thinkTimeout=8000`、`tickTimeout=40`、`searchRadius=192`，成功置 `pfReady=true`；`connect()` 里自动调。

**`thinkTimeout` 原来是 4000，实机挖树频繁 `Took to long to decide path to goal!

GoalNear(x,y,z, arrive-0.

6)` + `Movements`（`canDig`、`maxDropDown=3`、`liquidCost=4`、`digCost=4`、`dontMineUnderFallingBlock`、`scafoldingBlocks`）、超时/中断走 `raceAbort`，完了**自己再核一遍距离**（"说到了但人没到"一律报 `arrived:false, stuck:true`） | | `McBot.

- **调走路**：`walkCanDig`（默认 true，false = 只走不挖）、`walkDigCost`（默认 4，越小越愿意挖）、 `walkPlaceCost`（默认 12，**垫方块的代价**；上游默认 1 ⇒ 比挖一格还便宜，会"下坡时横向垫方块"， 调高到比 `walkDigCost` 大才只在没别的路时垫 —— 掉坑里垫出来仍然会垫）、 `walkMaxDropDown`（默认 3）、`walkAllowParkour`（默认 false = 不跳远；打开它对"1 格台阶卡住"没用）。

- **调寻路本身**：`setupPathfinder()` 里的 `thinkTimeout` / `tickTimeout` / `searchRadius` （配置键 `pfThinkTimeoutMs` / `pfSearchRadius`）。

js`：`getMoveDiagonal` 禁掉**斜切拐角**（"怎么不动了"的根因） | `check-mc-pathfinder.

5、上游 master（2026-10-03，PR #393 已合入）、本地两处补丁塞进同一个实机场景 （空背包站在 1 格深沟里，往东上 1 格台阶到 `(4,66,3)`）： | 版本 | 结果 | | --- | --- | | npm 2.

6 格，`path_reset('stuck')` 8 次 | | 上游 master | `arrived=true`，1434 ms，挪 6.

82 格，stuck 0 | ⇒ master 的 `getMoveDiagonal` 里 `if (y === 1) return` 治的是同一个病根；**npm latest 仍是 2.

长路要分几次走，**到点返回不是失败**： - 返回值 `arrived:false` 带 `moved` / `remaining`，告诉你走了多少、还差多少； - `hint` 明确写"这一轮的走路时间用完了（单次调用最多 10 秒），**不是走不通**：直接再叫一次 mc_move 往同一个目标走，会接着走"； - 只有 `reason:"NoPath"`（真没路）才会建议"换个能走到的目标点，或先解除挡住它的方块"。

pathfinder` 会互相停掉 自主层原来那份自保（被怪贴上时先跑）和 AI 那一轮的 `mc_move`/`mc_dig` 用的是**同一个** `bot.

## 进度监控 + 自动脱困阶梯（2026-10-15，用户点名要的） 上面那套"到点返回不是失败"解决的是**预算用完**；这一节解决的是另一种最常见的失败： **路找得到、但机器人就是没挪窝**（卡方块边缘、贴墙角来回抖、跳不上去）。

`MOVE_SAMPLE_MS = 600` 采一次样，连续 `MOVE_STUCK_MS = 2400` 没进展才判卡 （`MOVE_PROGRESS_EPS = 0.

判卡后按 `MOVE_ESCAPES = ['repath', 'jump', 'backoff']` 三级依次试， 每级**先 `ctx.

stopPathing(b)` 真停**（`pathfinder.

stop()` 只置 `stopPathing = true`， 要走到**下一个节点**才理会 —— 卡住时永远走不到，喊停等于没喊；见 [踩坑档案.

md) 第 96 条）， 再按控制位（`jump` 320ms / `backoff` 按 `back` 420ms），然后**用同一个 `goal` 对象**重新 `goto` （换对象会被 `lib/goto.

js` 的 `goalChangedListener` 判成 `GoalChanged` 直接拒绝）。

三级用完还是没改善 ⇒ `reason:"unreachable"`，文案是"**真的走不动了**"，并劝 AI **别原地重试** （把长路拆成几段、`mc_scan` 看看挡路的到底是什么）。

**这次是用户点名要的**（原话见下），而且形态不同： 只在"确认卡住"之后动作、每级都先真停、动作有上限、失败如实报 `unreachable` 而不是无限瞎动。

用户 2026-10-15 的原话：「给移动增加'进度监控 + 自动脱困'…**不要只根据速度为零判断卡住**… 按顺序尝试重新计算路径、跳跃脱困、后退后重新寻路…多次失败后返回明确的 stuck 或 unreachable， **不要无限重试**」。

placeCost = 12` 让垫脚变成最后手段）， 或者干等 `NoPath`。

**六类怎么判**（命中即停，先报最要命的）： | 类 | 判据 | 这套权重想干什么 | | --- | --- | --- | | `hazard` | 圈里有岩浆/火/仙人掌/细雪 | 一格都不许往下跳（`maxDropDown 1`）、水一滴都别碰（`liquidCost 20`） | | `gap` | ≥1 根柱子**整根找不到落脚点**（自己那层还是空气） | 垫方块明显放宽（`placeCost 4`）—— 这地方就是要垫/搭 | | `drops` | 往下 ≥3 处，或最深处 ≤ −3 | 收窄往下跳（`maxDropDown 2`）、挖更贵（挖了脚下可能塌） | | `steps` | 往上 ≥3 处，或最高一步 ≥2 | 挖穿更便宜（`digCost 3`）—— 一格台阶绕路要好几步 | | `narrow` | 实心墙 ≥ max(3, 45% 的柱子) | 挖更贵（挖了容易把自己埋了）、垫方块稍放宽 | | `flat` | 以上都不是 | **就是改动前那套全局值**（3/4/4/12、跳远关） | **⚠️ 三条纪律**（改这张表之前先读）： 1.

**用户显式配置永远赢** —— `walkMaxDropDown` / `walkLiquidCost` / `walkDigCost` / `walkPlaceCost` / `walkAllowParkour` 只要设过就盖过地形档案（`profileFor().

- pathfinder 的 `canDig` **只挖路径前方的方块**；要往上走只能靠 `allow1by1towers` 垫 1×1 塔， 而垫塔**需要背包里有 `scafoldingBlocks`**（土就行）—— 一块都没有就彻底出不来。

这条目前没修** —— 上面那套脱困阶梯**只换策略、不补材料**： 背包里一块垫脚方块都没有时，三级试完仍会如实报 `unreachable`（不会再无限重试，但也没法自己爬出来）。

06 算 / 擦到不算 / 半砖顶面不算 / 1 格宽走廊不算）、`simulateStraight()` 撞进方块标 `blocked`、 `canStraightLine()` 老写法误判而补丁后不误判、`getMoveDiagonal()` 在台阶角上被禁而拐角空着时照旧允许。

** - **进度监控/脱困阶梯 + 路径失效重算 + 两轴到达判定**：`node tools\check-move-progress.

mjs`（104/0）—— 阶梯顺序与命名、`moveBusyNow()` 的豁免、判据（含"绕圈只挪动不靠近 ⇒ 照样判卡"）、豁免上限、 `stop()` 之后彻底安静、`escapeMove()` 先真停再按控制位、整条循环（假时钟 + 假 bot：三级走完 ⇒ `unreachable` / `repathCount:3` / `goto` 调 4 次 / 定时器全清；一路靠近 ⇒ 一次 `goto` 就走完且不报 `repathCount`）；以及 P1 那几条 —— 失效到上限 ⇒ **不等满 2.