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
| `findNameField(img)` | **纯几何**：认「起名页」的输入框与「确定」（见下节）。无副作用，可喂合成图测 |
| `loginIfAsked(page, cfg, opts)` | 起名页**出现才**填昵称并提交，不是那一页就整步跳过（自检幂等）；提交后复检，仍停在原页则加随机后缀重试。取不到帧一律"当没看见"，**绝不抛给调用方** |
| `runSteps(page, steps, ctx)` | 执行入口/流程步骤：`wait` / `click` / `key` / `waitCanvas` / `waitFor` / `probe` / `setStorage` / `ensureStorage` / `reload` / `retry` / `loginIfAsked`；不认识的 `type` 只记一条 skip（向前兼容）。`click` 同样过点击禁区，命中即抛 `blocked`。`ctx.def` 提供注册表默认（`login` 配置），`ctx.grab` 可注入取帧用于测试 |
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

## ⚠️ 视口会塌缩 —— 坐标漂移的头号成因（2026-09-19 实测，务必先查这里）

ego lite 的视口**会随时间减半塌缩**，而且是**静默**的（页面照跑、截图照拍）：
```
1910x842 → 955x421 → 478x211 → 239x106 → 4x2 → …
```
`page.info()` 与 `page.screenshot()` 一起变小，于是 `at()` 把相对坐标乘到一个塌缩的视口上，
**算出来的绝对落点跟游戏实际接受的热区对不上**。两个最典型的后果：
- 起名页点「确定」点空 → 一直停在起名页（日志里 `login_fill` 反复 `ok:false`）；
- 换装拖拽「**没落地**」（日志里 `loadout` 报 `issued=3 / applied=0`，目标槽位底色纹丝不动）。

还有一个更隐蔽的变体：塌缩修好后，**Emulation 覆写会掉回原生 DPR=2**，
截图变成 3820x1684（正好 2 倍）。此时 `info().w/h` 仍是 1910x842，**光看尺寸发现不了**，
但 loadout 那套"按 1910x842 标定"的绝对像素阈值（花瓣块 38~95px / 面积 / 排除半径）会整体失效。

**修法（已内置在 `core.mjs`）**：用 CDP 把视口钉死 ——
```js
page.cdp("Emulation.setDeviceMetricsOverride",
  { width: 1910, height: 842, deviceScaleFactor: 1, mobile: false });
```
⚠️ **必须走 `page.cdp`**：`task.cdp` 只接受 `Target.` / `Browser.` 前缀的命令（会报
`task.cdp only supports Target. and Browser. commands`）。

封装：`core.pinViewport(page)`（钉一次）、`core.ensureViewport(page)`（不正才重钉，
同时看尺寸与 `devicePixelRatio`）。daemon 的做法是**开局钉一次 + 主循环每步按需重钉** ——
覆写会掉，不每步兜住迟早会拍到塌缩的那一帧。排查"点击/拖拽静默失效"时，
**第一件事就是量一下最近几帧的 PNG 尺寸对不对**（`sips -g pixelWidth -g pixelHeight`）。

## 「起名页」：一个长得像菜单、但不是菜单的界面

florr.io 点完「以游客身份游玩」，除了标题页，还可能落到**起名页**（"这朵美丽的小花叫做……"）——
一条输入框 + 一个「确定」，**没有「开始」按钮**。本地游客账号失效时就会出现。

**它为什么危险**：任何"在菜单上找「开始」"的逻辑都会把 ui-cache 里标题页的坐标套上去，
点在**空白草地**上；而且日志一路上报 `menu_click source="cache"`、坐标纹丝不动 ——
看着像"在正常工作"。2026-09-18 实测：整轮 10 步 menu、**0 步 ingame**，
要人工盯日志才发现（前几天的日志里从没出现过这一页，所以从没被处理过）。

**判据（两条都是踩出来的）**：
- **不能对"所有近白像素"取 bbox**：白色的东西不止输入框 —— 白标题 "florr.io"、提示文字、
  右上角白点都会被算进去，实测 bbox 被撑成 245px 高（真输入框只有 43px）。
  输入框的特征是**一整行连续的白**，按行找最长连续白段，并且要有**上下界**
  （下界挡白标题字，上界挡"一大片白面板"这种误判）。
- **「确定」不能靠颜色找**（没输入时灰、输入有效后变蓝，两种都见过），
  也不能"非白即断"（按钮里的字就是白的，会把按钮截掉一半，中心从 0.602 偏到 0.578）。
  正确做法：**先确认走过了输入框与按钮之间那条草缝（连续 ≥3px 草地绿）**，
  之后的第一个**非草**像素才算按钮起点，再一路到草地重新出现为止。
  起步也不能取"第一个非白非草像素"—— 白框自带一圈深色描边（实测 5px），会被当成按钮起点。

**这个页面 DOM 里查不到**（`document.querySelector("input")` = 0 个，`body.innerText` 只有
`"Loading..."`），只能看图。所以"是不是这一页"交给 `loginIfAsked` 自己判断，
调用方不需要先问 —— 这类"自检 + 幂等"的步骤可以安全地插进任何流程链。

**昵称永久唯一、确认后不可更改**，所以名字写死在注册表（`game.login.name`）而不是随机生成：
万一账号再被清掉，**用同一个名字重新注册是唯一有可能找回原账号的做法**。
实测 2026-09-18 正是如此 —— 输入原名后 11 级的进度、天赋、库存原样接回。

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
