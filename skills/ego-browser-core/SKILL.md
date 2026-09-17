---
name: ego-browser-core
description: Low-level ego-browser plumbing - ensure the browser is running, resume or create persistent TaskSpaces, take screenshots, and map viewport-relative coordinates. Use for ANY browser automation task, not just games. Other ego-* plugins build on this.
metadata:
  version: "1.2.0"
  date: "2026-09-17"
  agent_created: true
---

# ego-browser-core

ego-browser 的底座插件：**只管浏览器和任务空间，不关心你在做什么**。
`ego-game-play` / `ego-game-daemon` 等都建立在它之上。单独引用于任何浏览器任务。

**前置：先读 `ego-browser` Skill。** 本插件只封装它的能力，`ego-browser` 自身的 API 语义以那个 Skill 为准。

## 模块

`scripts/core.mjs`（运行在 `ego-browser nodejs` 内部）：

| 导出 | 作用 |
|---|---|
| `ensureSpace(key, def, opts)` | 续用或新建任务空间，带健康检查 |
| `saveSpace(key, task, page)` | 把 `spaceId` 持久化到 `~/.workbuddy/ego-game-state.json` |
| `shot(page, key, tag)` | 截图（时间戳文件 + `latest.png` 副本） |
| `viewport(page)` / `at(page, fx, fy)` | 相对坐标 → 绝对像素 |
| `clickAt(page, fx, fy, label)` | 点一下（相对坐标） |
| `holdAt(page, fx, fy, ms, label)` | **长按**：move → down → 等 → up。画布游戏里"长按"和"单击"常绑不同逻辑，不能拿 click 糊弄 |
| `dragAt(page, from, to, opts)` | **拖拽**：分步移动（一步到位会让 canvas 收不到中间 pointermove，表现成"没拖动"） |
| `runSteps(page, steps)` | 执行入口/流程步骤：`wait` / `click` / `key` / `waitCanvas` / `waitFor` / `probe` / `setStorage` / `ensureStorage` / `reload` / `retry`；不认识的 `type` 只记一条 skip（向前兼容）。`click` 同样过点击禁区，命中即抛 `blocked` |
| `probeAlive(page, ms)` | **主线程健康探测**（`evaluate` 竞速短超时），返回布尔、不抛错。卡死是画布游戏最阴的故障：截图照常能拍、画面看着还正常，但点击与判定全部静默失效 |
| `PageHungError` | `probe` 步骤判出挂死时抛的错误（`err.hung === true`），给 `retry` 当触发条件 |
| `STEP_TYPES` | `runSteps` 认识的步骤类型清单 —— **单一真值**。注册表测试拿它校验 `games.json`（写错 type 名当场红），文档照它写；加新步骤类型只改这一处 |
| `sibling(...parts)` | 取兄弟插件的绝对路径 |
| `readJson` / `writeJson` / `exists` / `clamp01` / `pair` | 通用小工具 |

`scripts/pixels.mjs`：**在浏览器运行时里读像素**，把"UI 在哪"从"让模型猜"变成"算出来"。

| 导出 | 作用 |
|---|---|
| `decodePng(buf)` | 纯 `node:zlib` 解 8bit PNG（无需任何图像库） |
| `rgbAt(img, x, y)` | 取某点颜色 |
| `countColor(img, color, tol, box)` | 统计区域内接近某色的像素数 —— 常用作"面板开没开"的判据 |
| `dominantColor(img, box)` | 区域内最多的量化颜色 —— 判"这屏到底是什么" |
| `findBlobs(img, color, tol, box, minSize)` | 找颜色连通块（质心 / 包围盒 / 像素数） |
| `pickTiles(blobs, {minW,maxW})` | 按尺寸+方形度筛"像 UI 格子/节点"的块 |
| `crop(img, box, scale)` / `encodePng(img)` | 裁一块 + 放大 + 重新编码 |
| `cropToBase64(img, box, scale)` | 裁放大直接喂 VLM 认字 |
| `toMask` / `labelComponents` / `downscale` | 二值掩码 → 连通域（可带 `labels` 整幅标注）/ 降采样 |
| `distanceTransform` / `geodesicFarthest` / `snapToMask` | 距离变换（chamfer 3-4）/ 掩码内测地最远点 / 找掩码上最近的点 |
| `widestPath` / `rdp` / `drawPolyline` | **最大间隙路径**（沿中轴穿越一条带子，两遍 Dijkstra）/ 折线简化 / 画回去复核 |

⚠️ **`distanceTransform(mask)` 的语义是"掩码内像素 → 掩码外最近像素的距离"**，不是"任意像素 →
某物的距离"。要用它做后者（比如"每个连通域离某个小色块多远"）必须传**补集**进去；
传错的话背景全是 0，结果看起来"哪里都贴着"（这个坑在 AFK 解题里踩了两次）。
`widestPath` 里那个二叉堆**必须可增长**：图搜索一个节点会松弛多次，入堆次数上界 ≈ 边数（8N），
按 N 固定容量会丢条目 → `prev` 链污染 → 解出来的路径变成来回抖的锯齿。

**为什么需要它**：画布游戏（florr.io 这类）的 UI 全画在 canvas 上，抓不到 DOM。
以前只能让 VLM 看整屏报坐标，实测常有几十像素误差、经常点空。
用像素找目标后坐标是精确的；VLM 只留着做它擅长的"认字"。

**认小字要先裁再放大**：整屏丢给模型问"左上角写着几"实测返回 `null`；
把那一小块裁出来放大 4 倍再问，稳定答对。见 `cropToBase64`。

`scripts/ego-up.sh`：确保 ego lite 在跑并轮询到就绪。其它插件通过
`$(dirname $0)/../../ego-browser-core/scripts/ego-up.sh` 调用。

## 坐标一律相对值

`at()` 接受 **0..1 相对值**（= 像素 ÷ 视口边长）。写死像素换分辨率就失效。

## 会话卫生：同站点只留一个会话（**最容易踩、后果最严重**）

`dedupeOriginSessions(task, page, origin)` 会关掉同一 origin 上多出来的 **agent 自己开的**空间，
只保留当前这一个。`ensureSpace` 默认自动调用它。

**为什么必须有**：像 florr.io 这类 io 游戏，服务端每个客户端**只允许一条活跃会话**。
早期每次 `--fresh` 都留下一个还开着标签页的旧空间，攒到 5 个之后，新连接就**永远卡在「连接中……」**，
等 4 分钟也不动 —— 看着像服务器挂了或网络问题，实际是自己在跟自己抢。
实测：手工清掉多余标签后，同一套代码**立刻秒连**并进游戏。

排查手法（怀疑"连不上"时先做这一步，别急着改代码）：

```js
// 数一数浏览器里到底有几个同站点的标签页
const r = await task.cdp("Target.getTargets");
console.log(r.targetInfos.filter(t => t.type === "page").map(t => t.url));
```

安全边界：只动 `ownership === "agent"` 的空间，**用户手开的标签页一律不碰**，
只在返回值 `kept` 里以 `unmanaged:<targetId>` 上报。

## 幂等陷阱（踩过）

`taskSpace(name)` 是**按名字幂等**的 —— 同名会命中旧空间。
所以"强制重开"必须换唯一名字，否则 state 文件看着刷新了、实际还是原来那个坏会话。
`ensureSpace` 在 `opts.fresh` 时会自动给名字加时间戳后缀。

## 运行期限制（实测）

- **CLI 的 `console.log` 全走 stderr**，脚本里必须 `2>&1`，`2>/dev/null` 会丢掉全部结果。
- **argv 和环境变量传不进 ego 运行时**（Node helper 继承的是 app 的 env）。
  参数只能靠生成的 stdin 脚本或磁盘文件传递。
- **`mouse.down()` / `up()` 不接受 `label`**，只有 click/hover/drag/wheel/move 支持。
- **同一时间只开一个浏览器实例**。

## 自测（不需要浏览器、不需要网络）

```bash
node scripts/test-core.mjs    # 58 项：步骤执行器 + 挂死探测 + STEP_TYPES 不漂移
```

用假 page + 假 localStorage 跑，覆盖：
`wait/click/key/waitCanvas/waitFor/probe/setStorage/ensureStorage/reload/retry` 全部类型、
点击禁区（`blocked`）、挂死时 `probeAlive` 返回 false / `probe` 抛 `PageHungError`、
`retry` 的"重载后重试"与"禁区不重试"、以及 **`STEP_TYPES` 里每个类型都真的被执行**
（防"加了新类型却忘了在 `switch` 里实现"→ 运行时静默 skip）。

⚠️ 加了新步骤类型要**同时**改三处：`STEP_TYPES`、`runSteps` 的 `case`、`test-core.mjs` 的样例表。
测试里有断言盯着前两处的一致性。
