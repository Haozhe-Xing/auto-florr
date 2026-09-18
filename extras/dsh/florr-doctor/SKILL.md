---
name: florr-doctor
description: dsh-native 自愈医生 for florr.io 挂机。每轮自动体检，发现退化就会诊（用 dsh 的 auto-model）自愈，没好就撤回，反复失败就交人。让 dsh 自己修自己，减少 WorkBuddy 反复改代码的需要。When the user says "让它自己修"、"dsh 自己能修吗"、"别老等我改代码"、"跑一下医生"时触发。
---

# florr-doctor（值班医生）

挂机出问题时，最贵的不是"修"，是"等 WorkBuddy 来看日志、定位、改代码、重启"。这个插件把**诊断 + 修复 + 验证**做进 dsh 自己，让挂机在一轮结束时自己体检、自己开药。

## 它解决什么

之前三处故障都是人（WorkBuddy）看了日志才发现的：
1. 卡在命名页 → 整轮 0% 进游戏；
2. 海水颜色骗过"背包已开"判据 → 配装静默失效；
3. 模型把稀有度全判成 common → 配装结论失真。

医生的立场：**这些"退化"是能从日志里算出来的信号**，而"该调哪个旋钮、调到多少"里——"调哪个"该问模型，"调到多少"该用真实帧去算。把这两件事分开，自愈就可靠了。

## 架构

```
daemon 日志（JSONL）
   │  parseLog + analyze
   ▼
symptoms（可计算的退化信号）         ← symptoms.mjs（纯函数，离线可测）
   │  + 统计 + 近期事件 + 截图 + 旋钮 + 既往修复史
   ▼
consult（会诊）                     ← consult.mjs → auto-model call.sh --image --prompt
   │  模型只从**封闭药典**里选一味药 + 填参数
   ▼
catalog（审方 + 防火墙）           ← catalog.mjs（forbidden 级动作模型永远不能开）
   │  通过才执行
   ▼
apply（下药 → 写覆盖层/缓存/插步骤） ← doctor.mjs
   │  每味药都带**可序列化的回滚描述符**
   ▼
verify（下一轮结账：症状没了？）    ← doctor.mjs runOnce 的 verify 分支
   │  没了→保留并记录；还在→精确撤回并报"试过没用"
   ▼
history（同一症状试过 3 次没成 → 升级给人 NEEDS-HUMAN.md）
```

## 关键设计决定

### 1. 动作空间是封闭的（闭药典）
模型不写代码、不造动作，只在 `CATALOG` 里选一个、填几个参数。每味药的作用、副作用、验证方式都由我们写死并测过。这把"不可回滚的写权限"从模型手里拿掉。

### 2. 防火墙（FORBIDDEN_KEYS）—— 最硬的一道闸
模型**永远不能授权**这些动作，只能诊断然后升级给人：

- `loadout.allowFill`：开了它模型会把"它认为是空的"槽位填卡。实测模型会把「基本」花瓣看成空格 → 拿随便一张卡顶掉玩家的卡，**不可回滚**。
- `loadout.maxChanges`：放宽 = 放大误判的破坏面（一轮换掉整套卡组）。
- `loadout.craft`：合成要花材料赌成功率，纯属玩家取舍。
- `ui.forbiddenClicks`：玩家明确指定"不许碰"的按钮。

防火墙在**两层**都挡：会诊层的 `review()`，和 `apply()` 最底层（纵深防御——`apply` 是直接暴露的，不能假设上游审过）。

### 3. 数字不让模型编
阈值/容差这类值由 `measure.mjs` 用真实帧**算**，不是让模型猜。核心手法是**无监督双峰标定**：
- 每张帧算一次"到面板蓝的逐通道距离"直方图（O(256)）；
- 对候选 tol，panelPx = 直方图前缀和；
- 选"关闭态低峰还没被背景色污染"的那个区间里**最宽**的 tol。
- 实测效果：从 120 张真实帧算出 tol=16（低峰 ~1009、高峰 ~107350，差 100 倍）；且能精确定位"tol≥18 海水开始被计入"的临界点。

拒绝条件（宁可不动也不瞎编）：帧 < 8 张、只有一种状态（开/关不均衡）、某态样本 < 3 张 → 直接拒绝并提示"该修的是打不开，不是阈值"。

### 4. 回滚描述符必须可序列化
早期版本把回滚函数塞进 `state.pending` 存盘，JSON.stringify 把函数丢了 → 回滚静默失效，错误配置就这么留下。现在回滚是一段 `{kind:"overrides"|"file"|"none", ...}` 数据，可写回盘、可精确还原。回滚失败**不静默吞**——写进升级单交人。

### 5. 覆盖层（overrides.json）是唯一的改动落点
所有修复落在 `DSH_REGISTRY_OVERRIDES` 指向的覆盖层，与 `games.json` 源码深合并（由 `ego-game-registry/registry.mjs` 支持）。源码永不动，回滚 = 删键/还原。

## 用法

```bash
node scripts/doctor.mjs status    # 看 Pending 的药、历史、覆盖层、是否已交人
node scripts/doctor.mjs once     # 跑一轮（读最新 daemon 日志；可 --log <path>）
node scripts/doctor.mjs probe    # 只重标定面板判据，看算出什么值（不写任何东西）
node scripts/doctor.mjs reset    # 清空医生状态与覆盖层
                                  # 常用调试：加 --dry（只生成提示词不下药）
                                  #          --no-consult（离线占位，不动）
                                  #          --no-images --log <path>
```

autopilot.sh 已默认在**每轮结束**调一次 `doctor.mjs once`（可 `--doctor off` 关）。

## 测试

```bash
node scripts/test-doctor.mjs     # 58 项，全离线（真实故障日志当样本，但不发网络、不改真配置）
```

覆盖了：真实故障要认得出来、健康轮零假警、防火墙兜底拦危险项、数值可标定且拒绝无数据支撑、回滚描述符可序列化、主循环闭环。
