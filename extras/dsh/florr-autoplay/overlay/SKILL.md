---
name: florr-autoplay
description: Use when the user asks about the florr.io browser-game autoplay — whether it is still running, what level it reached, how it died, cumulative stats, starting or stopping an unattended run, or opening the live real-time dashboard. Also use when the user wants to know why a round achieved nothing (talent points never spent, loadout never scanned).
whenToUse: 用户问"挂机跑到哪了/还在跑吗/几级了/怎么死的/起一轮挂机/停掉/给我个界面一直盯着/打开挂机面板"时
---

# florr.io 挂机

本 skill 自带 `scripts/`，直接用，不要去猜 WorkBuddy 的目录。

## 先看这个分流表

| 用户想要 | 跑哪个 | 给什么 |
|---|---|---|
| 只问一句"跑到哪了 / 几级了" | `scripts/progress.sh` | 终端一屏，**一次性** |
| **要个界面 / 想一直盯着 / 实时** | `scripts/dashboard.sh` | **实时面板**（浏览器，1.5 秒自刷新） |
| **放到 dsh 侧边栏里** | `scripts/sidebar.sh` | 起面板 + 加侧边栏白名单，一步到位 |
| 这一轮是不是白干了 | `scripts/diag.sh` | 单轮**体检**（专抓静默失败） |
| **让它自己修自己（自愈医生）** | `scripts/doctor.sh status` / `once` / `reset` / `probe` | 每轮自动体检，**发现退化就会诊自愈**，详见下节 |
| **它学到了什么 / 为什么老犯同一个错** | `scripts/kb.sh florr.io [mistakes]` | 记忆总览（战果 + **避坑** + 攻略） |
| 挂一整晚 | `scripts/autopilot.sh florr.io --total 480` | 无人值守循环（崩了卡死自动再起，**默认每轮结束跑一次医生**） |
| 停掉挂机 | `scripts/stop-daemon.sh` | 放 STOP 标记，下一轮自行收尾 |
| 关掉面板 | `scripts/dashboard-stop.sh` | — |

## 值班医生（自愈）：让 dsh 自己修，别老等 WorkBuddy 来改代码

挂机最怕的不是"出问题"，是"出问题时只能等人来改"。`florr-doctor` 插件把自愈做进了 dsh 自己：

- **检测**：从每轮日志里认退化信号（卡在入口、基本不在局内、重开风暴、点了没反应、配装读数可疑、AFK 解不掉…）。
- **会诊**：把症状 + 最近事件 + 代表截图 + 当前旋钮 + 既往修复史喂给 dsh 的 auto-model，让它判断"出了什么事、该开哪味药"。
- **下药**：只从**封闭药典**里选（作废缓存 / 重标定阈值 / 调旋钮 / 插一步流程 / 标死点 / 重开 / 升级给人），一切改动落在覆盖层 `overrides.json`，**不动 games.json 源码**。
- **验证 + 回滚**：下完药观察几轮，症状消失才保留；没好就**精确撤回**这一味药并记为"试过没用"，下次不再重复。同一症状试过 3 次没成 → 写 `NEEDS-HUMAN.md` 交人。
- **防火墙**：涉及"顶掉玩家花瓣"（allowFill/合成/放宽换装上限）和"解禁玩家禁区"的动作，**模型永远无权授权**，只能诊断然后升级给人。

几个硬设计（为什么这么干）：
- **数字不靠模型编**：阈值/容差这类值由 `measure.mjs` 用真实帧**算**出来（无监督双峰标定），模型只决定"该不该标定"，不决定"数值多少"。
- **回滚描述符可序列化**：早期版本把回滚函数塞进状态文件，被 JSON 丢掉，回滚静默失效；现在回滚是一段可写回盘的数据。
- 阈值标定的 `tol` 硬上限 16：海水与面板蓝的通道差最大 18，≥18 就会把海水算进"面板已开"。

```bash
scripts/doctor.sh status     # 看当前 Pending 的药、历史、覆盖层、是否已交人
scripts/doctor.sh once      # 立刻跑一轮（默认读最新的 daemon 日志）
scripts/doctor.sh probe     # 只用真实帧重标定面板判据，看算出什么值（不改任何东西）
scripts/doctor.sh reset     # 清空医生的全部状态与覆盖层
autopilot.sh florr.io --doctor off   # 想纯手动就关掉自诊（默认开）
```

**"实时/界面/一直看着" → `dashboard.sh`；只问一句 → `progress.sh`。** 别拿 `progress.sh`
反复敲去冒充实时，也别为一句问话就起个服务。

`dashboard.sh` 是幂等的：已在跑就只打印地址。它会带上实时的游戏画面、状态灯、
本轮时长步数等级死亡、天赋换装、等级曲线、最近 30 条事件流、跨轮累计。**只读** ——
没有开停按钮，要停用 `stop-daemon.sh`。

## 它会自己记住（越跑越少犯错）

挂机跨轮积累两种记忆，**每一轮都注入每步决策**：

- **战果**（`experience.jsonl`）：每死一条命记等级 / 存活时长 / 死因，聚合成"死之前能撑多久 /
  哪个等级段最容易被谁打死 / 升级速度基线"。
- **避坑**（`mistakes.jsonl`）：专门记"**试过、没成**"的事 —— **点不动的界面位置**（死按钮 /
  挡不住的浮层）、**误判而重开**（尤其把 loading 当 menu，对着还没画出来的按钮连点）、
  **原地不动被强制改向**。开局的死点会预置进 `inertClicks`，**下一轮不再对着它从头重试**。

想看它到底学到了什么：

```bash
scripts/kb.sh florr.io              # 总览：战绩 + 结论 + 避坑 + 攻略
scripts/kb.sh florr.io mistakes     # 只看"踩过哪些坑、提炼出哪些别再犯"
scripts/kb.sh florr.io block        # 打印**实际注入提示词**的那段原文（排障）
```

样本不足时它**不下结论**（死点要聚到、误判重开要 ≥2 次、原地不动要 ≥3 次才说），
免得拿两三条命把策略带偏。

## 从 dsh 里直接打开面板（推荐，无需重启）

```bash
scripts/open-dashboard.sh      # 起面板（已在跑就只拿地址）+ 用 ego lite 打开实时面板窗口
```

这是**最稳的入口**：在 dsh 对话里直接说「打开挂机面板 / 给我开个面板窗口」就会触发它，
**不需要重启 dsh**，面板 1.5 秒自刷新（实时画面、状态灯、事件流、累计战绩都在）。
侧边栏固定「挂机面板」标签更原生，而且**现在也不用重启 dsh**（补丁层是 live 热加载，见下节）；
临时看面板用这个最方便。

## 放进 dsh 侧边栏

```bash
scripts/sidebar.sh            # 幂等：起面板 + 加白名单，然后打印地址
```

它会做两件事，**两件都要**：往 `~/.dsh/profiles/web/cordis.patch.yml` 的
`web-ui-better-sidebar` 条目写 `browserAllowedLoopback: "127.0.0.1:8787"`
（这是 `dsh-better-sidebar` 的回环白名单，默认拦掉一切本机地址），
并且打一次 `settings.update` API 让**当前跑着的** dsh 立刻生效。

⚠️ **只改配置文件是不够的**：实测文件改完，运行中的进程 `settings.get` 读回来
仍是空的 —— `patchReload: live` 管的不是这个。所以必须打 API（脚本已经做了）。
验证手段：`sidebar/api/browser.probe` 对 `http://127.0.0.1:8787/` 返回可达，
而对没加白名单的其它本机端口返回 `local addresses are not probed`。

之后：右侧栏 → 🌐 浏览器 tab → 地址栏输入 `http://127.0.0.1:8787/`。
`.bak-<时间戳>` 备份会自动留一份。

⚠️ **地址栏能进 ≠ 数字能出来**：内嵌浏览器把页面塞进**沙箱 iframe**（不给 `allow-same-origin`），
页面拿到的是 opaque origin —— 页里那句 `fetch('/api/state')` 就成了跨域请求，面板靠
`Access-Control-Allow-Origin` 才拿得到数据。**别把这个头删掉**，否则页面出得来、数字全空。
另外侧边栏只有三成宽，页面检测到 `window.self !== window.top` 会自动切**紧凑单列版**
（标题旁挂「侧边栏预览」小标、页脚多一个「新窗口打开」）；桌面直接开那个 URL 仍是宽版，
想手动看紧凑版就加 `?preview=1`。

**固定侧边栏标签（不用手动输网址，也不用重启）**：`install.sh` 装两样东西 ——

1. 把 `extras/dsh/florr-dashboard-plugin/` 拷到
   `~/.dsh/profiles/web/node_modules/dsh-florr-dashboard/` —— 一个用
   `ctx.betterSidebar.registerTab` 注册「挂机面板」标签的 dsh 客户端插件；
   标签里是指向 `http://127.0.0.1:8787/` 的 `<iframe>`，带 `allow-same-origin`，
   所以同源、无需 CORS，并自动切紧凑版；
2. **跑 `extras/dsh/_tab_entry.py add`，把该包注册成一个 Loader 条目**
   （往 profile 的 `cordis.patch.yml` insert 一行）。

装好后在右侧栏点 **+** → 选「挂机面板」。卸载 `install.sh --uninstall`（会一并摘掉条目）。

⚠️ **机制（读 dsh 源码 + 实测得出，别再猜）**：dsh-web 的 `@deepseek-ai/dsh-client-modules`
**只扫描「已启用的 Loader 条目」**，把每个条目的包按其 `dsh.client` 声明 served 到 `/plugins`，
浏览器再懒加载执行 `lib/client.js` 里的 `apply()`。Loader 条目 =
`dsh.profile.bundles` 层栈 **＋ 用户补丁层 `cordis.patch.yml` 里 insert 的条目**。所以：

- **「把包放进 `node_modules` 就会被自动发现」是错的** —— 包必须是一个 Loader 条目（第 2 步）。
  旧版 install.sh 只做了第 1 步，所以标签一直不出现。
- 早先"`dsh-ego-browser` 能加载 ⇒ dsh 扫的是 bundles 闭包/依赖"的推断也不对：实测
  `dsh-ego-browser` **不是**任何 bundle 的依赖，它压根没被加载（只是躺在 node_modules 里）。
- **无需重启**：profile 设了 `patchReload: live`，`cordis.patch.yml` 被 watch，保存即热生效
  （实测：insert 一个新条目后几秒内 host 模块被 import、`apply()` 执行）。
- `dsh.client.inject` 刻意留空 `[]`：`lib/client.js` 只 require 基线模块 `react`；
  声明一个解析不到的模块请求会让 composition **拒绝整个 bundle**（曾经就是这么写的）。

自查（权威、可复现）：用 dsh 启动日志里的 token 打开首页，搜 `__DSH_BOOT__`，应出现
`{"id":"dsh-florr-dashboard","url":"/plugins/??dsh-florr-dashboard/client.js&rev=…","inject":[]}`；
再取该 URL 应能拿到含 `registerTab` 的 JS。
另外 `install.sh --check` 会逐项体检（含 Loader 条目是否已注册）。

## 起停

```bash
scripts/autopilot.sh florr.io --total 480   # 要"放着不管"就用 autopilot，不是 daemon
scripts/dashboard.sh                        # → http://127.0.0.1:8787/
scripts/stop-daemon.sh
```

⚠️ `daemon.sh` 一次只跑一轮，到点就停在那儿，中途崩了也没人管 —— 无人值守一律 `autopilot.sh`。

## 它住在哪儿：能力层（`vendor/`）

这个 skill **不是**转发到别处的壳。运行期的全部智能都随它一起发布：

```
scripts/*.sh                    dsh 原生入口（调 ego-browser，不依赖任何托管的运行时）
vendor/<skill>/                 6 个能力层的镜像：
                                ego-browser-core / ego-game-daemon / ego-game-registry /
                                ego-vlm-decide / ego-ui-locate / petal-census
vendor/ego-browser-core/scripts/core.mjs       ego lite 后端（**原样**，与 WorkBuddy 侧同一份）
vendor/ego-browser-core/scripts/core-pure.mjs  同内容副本 + 一行 EGO_RUNS_DIR 补丁
```

设计要点：`core.mjs` 那 900 行（`clickAt` / `holdAt` / `dragAt` / `pumpFrame` / `shot` /
`loginIfAsked` / `runSteps` / `probeAlive` / `pinViewport` …）**一行都没改**，全部原样复用。
它不需要任何适配层，因为它本来就是跑在 `ego-browser nodejs` 里的：Page API
（`url` / `info` / `cdp` / `targetId` / `label` / `waitForTimeout` / `screenshot` / `mouse` /
`keyboard`）由 ego lite 自己提供。

🔴 **不要手改 `vendor/` 里的文件** —— 它是**生成产物**。源码在仓库的 `skills/` 侧，
改完跑 `bash tools/publish-dsh.sh` 重新装配（脚本每条替换都带期望命中次数，上游写法漂了
会整体失败，而不是悄悄产出坏产物）。

🔴 **不要在这一层再做"另一套浏览器后端"。** 2026-09-26 之前塞过一个 Playwright 版
`core.mjs` 去覆盖 skills/ 拷来的那份，等于把整套能力层复制成分叉实现。两条实测代价：

- 自开的 Chrome 用**全新 profile**，没有登录态 —— `ctx.cookies()` 返回 **0 个**，页面永远
  停在 Cloudflare / `Loading…`（判据：canvas 出了但草地占比 0%，等 120s 还是 0%）；
- 这个沙箱里 Chrome 进程约 **15 秒**就被回收，之后一切调用都是
  `Target page, context or browser has been closed`。

而真正跑在生产上的通道是 `ego-browser nodejs`（见 `scripts/daemon.sh` 里那句
`"$CLI" nodejs < "$TMP"`）—— 同一个 ego lite、同一份登录态、同一份代码。

浏览器侧的两条纪律仍然成立：

- **同一个 profile 不能被两个 Chrome 同时打开**（挂机和冒烟各用各的，否则互踩）。
- ⚠️ **顺带纠正一句流传的说法**：`~/.dsh/florr-chrome-profile` 是 9-13 的**陈旧副本**，
  在跑的挂机用的是 ego lite 自己的 profile，那里的 cookie 被它自己的钥匙串加密。
  所以"复用 profile 就继承登录态"在当初那套 Chrome 口径下**不成立** ——
  换成 ego lite 之后这条自然成立，因为代码本来就跑在它进程里。

## 自检

```bash
# 真浏览器端到端冒烟（跑在 ego lite 里）
~/.local/bin/ego-browser nodejs < extras/dsh/florr-autoplay/tests/smoke-egolite.mjs
bash vendor/ego-game-daemon/scripts/regress-gate.sh         # 离线回归闸门（17 套）
```

冒烟跑一遍**真实开局**（注册表里的 `def.entry`：钉界面语言 → 点「以游客身份游玩」→
起名页填昵称 → 点「开始」），然后断言像素判据认得出局内 HUD。隔离纪律写在文件头
（`EGO_RUNS_DIR` 指到临时目录 / 备份还原全局 state 文件）。它是唯一能证明"这条链路真的
驱动了浏览器"的东西 —— 单测全绿不代表能起浏览器。

⚠️ **它会在你自己的 ego lite 里开一个任务空间**，跑完 `task.finish` 释放标签页。
如果你想在冒烟的同时手动看游戏，用另一个窗口，别抢同一个标签。

## 读结果前先看这个

坑很多，都记在 `references/pitfalls.md`。**读结果/诊断之前先读它**，否则会把设计如此的
行为当成故障报给用户（例如"换装一次都没做"其实是正常的 —— 换装只在刚复活时做）。

最关键的三条：

1. **不要用 `ps` / `kill -0` 判断在不在跑**（沙箱 `ps` 被禁用，detached pid 不可靠）。
   看日志 mtime —— `progress.sh` 已经替你判了。
2. **不要改 `games.json` 的坐标去"修"定位**。定位是**模型驱动**的（模型说语义 →
   相对二分定方位 → 像素定精确位置 → 结果进缓存自学），坐标只是提示，改了通常无效。
3. **不要替玩家做合成决策**（要花材料、赌成功率，那是玩家的取舍）。
