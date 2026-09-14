---
name: florr-autoplay
description: Use when the user asks about the browser-game autoplay (florr.io) — checking whether it is still running, what level it reached, how it died, viewing cumulative stats, starting or stopping an unattended run, or diagnosing why a round achieved nothing (talent points never spent, loadout never scanned).
whenToUse: 用户问"挂机跑到哪了/还在跑吗/几级了/怎么死的/帮我起一轮挂机/停掉挂机"时
---

# florr.io 挂机进度

自动驾驶的脚本在 WorkBuddy 的 skill 里，路径固定：

```bash
S=~/.workbuddy/skills/ego-game-daemon/scripts
```

## 先分清用户问的是哪个问题

三个查询脚本回答**三件不同的事**，别张冠李戴：

| 用户想问 | 用哪个 | 回答什么 |
|---|---|---|
| 现在还在跑吗、跑到第几步、几级了 | `$S/progress.sh` | **此刻**的状态 |
| 这号一共打了多久、死过几次、死于谁 | `$S/stats.sh` | **累计**战绩（跨轮） |
| 这一轮是不是白干了 | `$S/diag.sh` | 单轮**体检**（专抓静默失败） |

**默认先跑 `progress.sh`** —— 它一屏给出：在不在跑 / 本轮第几步 / 当前等级 / 死没死 /
天赋换装各做了几次 / 最近一步模型在干嘛 / 最新截图多久前 / 累计战绩一行。

```bash
$S/progress.sh              # 默认 florr.io
$S/progress.sh florr.io     # 指定游戏
```

## 起停

```bash
$S/autopilot.sh florr.io --total 480     # 无人值守循环挂机（一轮结束/崩了/卡死都自动再起）
$S/stop-daemon.sh                        # 优雅停止（放 STOP 标记，下一轮自行收尾）
```

⚠️ 要"放着不管"就用 `autopilot.sh`，**不要**用 `daemon.sh` —— 后者一次只跑一轮，到点就停在那儿了。

实时跟日志：

```bash
tail -f "$(cat ~/.workbuddy/ego-game-runs/daemon.log.path)"
```

## 判定"有没有在跑"

`progress.sh` 自己会判，规则是：日志里有 `end` 事件 = 已结束；否则日志 90 秒内有更新 = 正在跑。

⚠️ **不要用 `ps` / `kill -0` 判断进程** —— 本沙箱 `ps` 被禁用（`operation not permitted`），
而且 detached 进程的 pid 也不可靠。看日志 mtime 才是准的。

## 读结果的几个坑

- **天赋点一直没花出去**：`diag.sh` 会报「分配 0 / 撤销 N」。代码已有兜底 —— 颜色判据的节点
  试完之后会改走"模型圈区域"再找一遍，日志里应能看到
  「颜色判据的节点都试过了 → 改用模型圈区域再找一遍可点节点」。
- **换装没生效不一定是故障**：换装只在**刚复活**时做（要开面板站着不动，挑附近怪最少的时候），
  其他时候会 `loadout_wait` 主动跳过。这是设计如此。
- **等级卡在 3 级不动**：几分钟的短轮次本来升不动；要看进展用 `stats.sh` 看累计。
- **"死 0 次"不代表安全**：`time_cap` 收尾的轮次往往还没来得及死，别拿单轮死亡数当稳定性指标。

## 不要做的事

- 不要改 `games.json` 里的坐标去"修"定位问题 —— 定位是**模型驱动**的
  （模型说语义 → 相对二分定方位 → 像素定精确位置 → 验证结果进缓存自学）。
  注册表里的坐标只是**提示**，改它对"找不到元素"通常无效。
- 不要替玩家做**合成**决策（要花材料、赌成功率，那是玩家的取舍）。
