# florr.io 挂机机器人：第二处 P0 —— 页面跑偏 + AFK 误报（2026-09-19 晚）

承接同日早些时候的 `docs/florr-fix-2026-09-19.md`（那轮修的是网关并发槽泄漏、模型池、看门狗 fork 炸弹）。
本文记录**修完之后又发现的、更严重的一处问题**，以及它对上一轮"试运行成功"结论的推翻。

---

## 0. 一句话结论

机器人**对着一个本地网页后台"玩"了 43 分钟**，全程零报错；而我上次据此写下的
「97% 决策成功、升级 1→5、第一次真的在升级」是**假的**。

两处真凶：

| # | 问题 | 症状 | 后果 |
|---|---|---|---|
| P0-1 | **页面跑偏后无人纠正**：入口步骤里没有 `goto`，`ensureSpace` 的 URL 校验只写日志不纠偏 | 整轮驱动 `http://openmac-studio.taila46635.ts.net:3000/` | 全部产出归零；且**静默**，看不出错 |
| P0-2 | **AFK 检测器没有"面板存在性"判定**（移植参考实现时把检测阶段砍了） | 普通游戏画面上也报 `afk_detected ok:true` | 每轮上百次假面板 → 乱拖 → 假成功；真面板反而没被测过 |

---

## 1. 发现经过

### 1.1 入口：AFK 事件数量异常

上一轮试跑（18:29–19:12）日志里，7 分钟内出现 **108 条 `afk*` 事件**，
远超 `loading`(17) / `menu_click`(12) / `life_start`(8)。逐条看，模式高度可疑：

```
afk_detected   ok:true  thickness:20  lenRatio:7.3  endFrom:"far"
afk_afk_drag   try:1  start:[1087,555]  end:[953,537]  ← 每一次坐标**完全相同**
afk_afk_retry  try:1
afk_afk_drag   try:2  start:[1087,555]  end:[953,537]  ← 还是同一对坐标
afk_result     solved:false  tries:2  reason:"still_there"   failStreak:12
```

26 次检测、25 次求解失败、成功率 0%。**坐标恒定**是第一根线索：
真实的图形题每次形状都不同，只有画面静止不变时才会算出同一对点。

### 1.2 决定性证据：截图不是游戏

`afk-d1.png`（检测瞬间的截图）打开一看，是一张 **Token Gateway 管理后台**
（`127.0.0.1:3000/admin`，紫色柱状图、`0/256` 并发、七日用量图）。
`florr/latest.png` 与 `florr.io/latest.png` 也都是这张后台页。

日志里还有一条 `entry_error`：

```
page.waitForFunction timed out after 30000ms on page p1;
last URL was "http://openmac-studio.taila46635.ts.net:3000/"
```

### 1.3 只读查浏览器：空间被换掉了

用 `ego-browser nodejs` 只读查询（不导航、不 finish）：

```
SPACE 7 ERROR: task space not found: 7          ← 原来那个 florr.io 空间已经不存在
SPACE 2  name=game: florr.io  ownership=agent
   label=p1 active=true openedBy=agent url=http://openmac-studio.taila46635.ts.net:3000/
```

对应到日志的 `start` 事件，时间线严丝合缝：

| 日志启动时刻 | spaceId | reused |
|---|---|---|
| …–18:24 | 7 | true |
| **18:25:47** | **2** | **false** ← 分界点，此后每一轮都是 space 2 |
| 18:29:27 / 18:37:13（== 我那次"试运行"） | 2 | false |

**我 18:40 起做的那次测量，两次跑的都在 space 2 上。**

---

## 2. 根因

### P0-1 跑偏不会自愈

两条代码事实叠加：

1. **入口步骤里没有导航。** `ego-game-registry/games.json` 里 florr.io 的 `entry` 只有：

   ```
   0 { type: "waitCanvas", timeout: 30000 }
   2 { type: "click", at: [0.5305, 0.511], label: "开始" }
   3 { type: "wait", ms: 30000 }
   ```

   没有 `goto`。整套流程**假设"那个标签页永远在游戏上"**。

2. **`ensureSpace` 的 URL 校验只写日志，不纠偏。** `core.mjs`：

   ```js
   const u = await candidatePage.url();
   if (!origin || String(u || "").startsWith(origin)) { ...resumed... }
   else { reason = `url mismatch (${u})`; }      // ← 只记了个理由
   ...
   if (!task) {
     task = await taskSpace(baseName);            // ← 按**名字**取空间
     page = task.page("p1");                      // ← 取回来的还是同一个 p1
   }
   ```

   上游 space 失效时，回退分支按名字 `game: florr.io` 取回**同一个空间、同一个标签**，
   于是 `reason` 记着 `url mismatch`，返回的却仍是那张跑偏的页面 —— 校验等于没做。

3. 补充：`reload` 也是 `page.reload()`，重载的是**当前 URL**，跑偏后同样回不去。

### P0-2 AFK 检测把参考实现的关键一步省掉了

`afk.mjs` 开头自己写着参考实现是 Shiny-Ladybug/florr-auto-afk，流程是：
**YOLO 检测窗口/起终点 → 分割通道 → 最大间隙路径 → 拖动**。
移植时 ①「检测这一帧到底有没有面板」被省掉了，理由写在注释里：
"我们的截图就是浏览器视口，没有桌面窗口这回事，直接整屏找通道"。

结果：只要画面里有一条"亮而低饱和的粗带子"，就会被当成通道。
而 florr 的游戏地图里这种带子到处都是（亮的墙沿、地面色块、天赋面板的浅色条）。

用仓库自带的离线测试（`test-afk.mjs`，它支持"真图/负样本"两种模式）实测：

```
正样本（未解的真面板 fullscreen-panel.png）
  → found:true ok:true endFrom:"hole" holes:1 dot{circ:0.98, area:692}   ✓ 12/12 断言通过

负样本（今天真机上被判定"有面板"的普通帧 1789810304106-afk-d1.png）
  → found:true  ok:true  reason:"ok"     ✗ 误报复现
```

**结论：解题器是对的，检测判定是坏的。**

再把 12 帧"检测到面板"的截图拼成接触表看：**没有一帧含真面板**，全是普通游戏画面
（背包开着、亮绿草地、宝石箭头）。134 次"检测到面板"里绝大多数是误报。

而历史上那 76 次 `afk_result solved:true` 是**空炮**：
误报 → 对着游戏画面乱拖 → 复检发现"面板没了"（本来就没有）→ 记一次成功。

---

## 3. 三张真实面板截图（现在固化为测试夹具）

开发期（09-14/15）留下的真面板截图，是本次唯一的正样本依据：

- 中文客户端的标题是「**挂机检测**」+「将圆球拖动到终点」，**不是** "AFK Check"；
  英文客户端才是 "AFK Check" / "Drag the circle until end"。
  → 直接照搬 GitHub 上那个 OCR 找 "AFK" 字样的方案（florr-AFK-indicator），**中文客户端会失效**。
- 面板 = 一层**全屏半透明遮罩** + 一张深色卡片 + 上面画的高亮通道；
  通道一端是彩色圆球，另一端是**发光的绿色圆环**。

这批图原先只存在 `/tmp/florr-afk-ref/`（会被清理），已复制固化到
`~/.workbuddy/skills/ego-game-daemon/fixtures/`：

| 夹具 | 来源 | 期望 |
|---|---|---|
| `panel-real-fullscreen.png` | 开发期真面板（未解） | 必须认出 |
| `panel-real-run-1.png` | 今天真机 `1789804152573` | 必须认出 |
| `panel-real-run-2.png` | 今天真机 `1789801492663` | 必须认出 |
| `plain-game-1.png` | 今天真机 `1789810304106`（无面板） | 必须认不出 |
| `plain-admin-page.png` | 网关后台页 | 必须认不出 |

---

## 4. 修了什么

### 4.1 `ego-browser-core/scripts/core.mjs` — URL 守卫（P0-1）

`ensureSpace` 在拿到页面之后（**两条分支都要过**）比对 origin，不一致就
`page.goto(def.url, { waitUntil: "commit" })` 导航回来，并把 `urlFix` 返回给调用方。

`waitUntil` 用 `"commit"` 而非 `"load"`：io 游戏常卡在资源加载上，`load` 不会触发。

### 4.2 `ego-game-daemon/scripts/daemon.mjs` — 跑偏自愈 + 记账（P0-1）

- 每 30 秒（`urlCheckMs`）查一次 `page.url()`，一旦不在游戏 origin 上：
  记 `url_drift` → 导航回去 → 重放入口步骤 → `driftFixes++`。
- `start` 事件带上 `urlFix`；收尾 summary 带上 `urlDriftFixes` / `urlFixAtStart`。

理由是：只靠**开跑那一刻**校验一次不够 —— 跑偏可能发生在任意时刻，
而它的表现是"一切正常"。事后只看汇总也必须能发现"这一轮跑偏过"。

### 4.3 `ego-game-daemon/scripts/afk.mjs` — 面板存在性闸门（P0-2）

把参考实现的第 ① 步补回来，用**与界面语言无关**的三个像素证据：

| 证据 | 判据 | 真面板实测 | 误报实测 |
|---|---|---|---|
| A 被拖的圆球被认出来 | `dot != null` | `circ 0.95~1.02` | 多为 `null` |
| B 整屏被遮罩压暗 | `darkFrac ≥ 0.15` 且 `greenFrac < 0.06` | 0.196~0.746 / 0.0003~0.0345 | 0.047~0.132 / 0.19~0.82 |
| C 通道是细带不是一大片 | 厚度 6~80px | 36 / 36 / 70 | 61~136 |

统计必须在**固定尺寸（~200px 宽）的块平均图**上做，不能直接用工作图 ——
工作图尺度 = 原图/factor，而 factor 随视口变（`ceil(max(w,h)/520)`），
块平均会把纯绿像素和旁边杂色吃掉，于是阈值会变成"视口的函数"。
踩过的坑：一张原分辨率 `greenFrac=0.25` 的正常游戏帧，在工作图上算出来 `<0.06`，被放过去了。

闸门失效的方向是**安全**的：漏判 → 当成没面板 → 真掉线由 `clickReady` 点绿按钮重进；
误判 → 在游戏画面上乱拖，既浪费回合又可能点飞。所以宁可漏，不可误。

### 4.4 `ego-game-daemon/scripts/daemon.mjs` — 等级读数合理性校验

只认 `to === from + 1`。跳级（`0→8`、`1→9`）记 `level_up_rejected`，不进统计。

为什么必须拦：页面跑偏时 HUD 是**从那张网页上**读"等级/经验条"的，
于是产出了物理上不可能的跳级数字，而我当轮直接把它当成了"第一次真的在升级"。
**测量口径比功能更怕污染：数字一旦会撒谎，后面所有判断都白做。**

### 4.5 `ego-game-daemon/scripts/test-afk.mjs` — 夹具回归 + fixture 修正

- 新增"真图回归"段：`fixtures/panel-*.png` 必须认出、`fixtures/plain-*.png` 必须认不出。
  命名即契约，以后往目录里丢图不用改代码。
- 修正合成 fixture：原来画的背景是"亮色噪声底"，**没有遮罩** ——
  它测的是一个现实中不存在的亮背景面板，闸门一上就判成假面板。
  现在补上"背景整体乘 0.45"的遮罩（通道/圆球画在遮罩之上，保持原亮度），与官方截图同构。

---

## 5. 验证

### 5.1 离线回归

```
$ node test-afk.mjs
结果: 14 通过 / 0 失败
  ✓ panel-real-fullscreen.png → 必须认出   panel={"darkFrac":0.345,"greenFrac":0.0345,"thickness":36,"dotCirc":0.98}
  ✓ panel-real-run-1.png      → 必须认出   panel={"darkFrac":0.396,"greenFrac":0.0233,"thickness":36,"dotCirc":0.95}
  ✓ panel-real-run-2.png      → 必须认出   panel={"darkFrac":0.746,"greenFrac":0.0003,"thickness":70,"dotCirc":1.02}
  ✓ plain-admin-page.png      → 必须认不出 reason=no_dot_corridor
  ✓ plain-game-1.png          → 必须认不出 reason=no_dot_corridor
```

误报压制效果（60 张随机 `afk-d1` + 关键负样本）：

| | 加闸门前 | 加闸门后 |
|---|---|---|
| 判为"有面板" | 22 / 60 | **3 / 60** |
| 网关后台页 | `found:true` | `found:false` ✓ |
| 普通游戏帧（17:31） | `found:true ok:true` | `found:false` ✓ |

留下的 3 张里，2 张经人工核对**确实是真面板**（`1789804152573` 卡上写着「挂机检测 / 将圆球拖动到终点」；
`1789801492663` 同款），1 张是天赋面板的浅色条 —— 即参考仓库自己承认的已知混淆。
所以闸门既没把真面板挡掉，又清掉了 ~86% 的误报。

### 5.2 运行侧：URL 守卫实测生效

干净重启后，`start` 事件：

```json
"spaceId": 2, "reused": false,
"urlFix": { "from": "http://openmac-studio.taila46635.ts.net:3000/",
            "to":   "https://florr.io/", "ok": true }
```

上一轮留下的跑偏页面被自动导航回游戏 —— 这正是修复的目标行为。

---

## 6. 教训

1. **"不报错"不等于"在干活"。** 这轮之所以能骗过日志、骗过我、骗过 HUD，
   是因为每一个环节都在"正常工作"：入口通过、截图正常、模型有输出、指标有数字。
   唯一异常的是**数字本身不可能**（等级跳级、拖拽坐标恒定）。
   **异常值比异常状态更值得第一时间看。**
2. **测量口径要能自证。** 加在记账处的合理性校验（只认 +1）比事后看曲线可靠得多 ——
   它把"数字不可信"这件事变成了日志里一条明确的事件。
3. **移植时省掉的步骤要写清代价。** `afk.mjs` 当初明确写了"省掉检测窗口这一步、原因是截图即视口"，
   但没意识到检测步骤的作用不只是"找窗口"，更是"**判定到底有没有这道题**"。
   省掉它 = 把"识别问题"退化成了"总能找到答案"。
4. **参考实现的检测手段要挑语言无关的。** GitHub 上流行的 OCR 找 "AFK" 字样在中文客户端直接失效
   （标题是「挂机检测」）；像素层面的"遮罩压暗 + 圆球存在"才跨语言。
5. **ground truth 必须落到仓库里。** 三张真面板截图一度只存在 `/tmp`，
   一旦被清理，这类 bug 就再也无法离线复现。
