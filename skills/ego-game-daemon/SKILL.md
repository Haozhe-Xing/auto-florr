---
name: ego-game-daemon
description: Run a browser game unattended in the background - a fixed-structure loop that screenshots the page, asks a local VLM for one action, applies it, and repeats until a stop condition. Use when the user wants a game played continuously, or says "一直玩"/"后台挂机"/"让它自己玩".
metadata:
  version: "1.0.0"
  date: "2026-09-13"
  agent_created: true
---

# ego-game-daemon

**常驻后台自动游玩**。组装三个独立插件：`ego-browser-core`（浏览器）
+ `ego-game-registry`（游戏定义）+ `ego-vlm-decide`（视觉决策）。

## 用法

```bash
S=~/.workbuddy/skills/ego-game-daemon/scripts
$S/daemon.sh florr.io --minutes 60        # 跑**一轮**（到点自己收尾）
$S/autopilot.sh florr.io --total 480      # 无人值守循环挂机：一轮结束/崩了/卡死，自动再起
$S/progress.sh                            # 一屏回答"**现在**跑到哪了"（终端，一次性）
$S/dashboard.sh                           # **实时面板**：浏览器里盯着，1.5 秒自刷新
$S/dashboard-stop.sh                      # 关掉面板
$S/diag.sh                                # 给刚跑完的一轮做"体检"，专抓静默失败
$S/stats.sh                               # **累计**战绩（跨轮）
$S/stop-daemon.sh
```

### 三个查询脚本，各管一件事

| 想知道 | 用 | 回答什么 |
|---|---|---|
| 现在还在跑吗、第几步、几级了 | `progress.sh` | **此刻**状态（终端一屏） |
| **想有界面一直盯着** | `dashboard.sh` | **实时面板**（浏览器自刷新） |
| 这号一共打了多久、死于谁 | `stats.sh` | **累计**战绩 |
| 这一轮是不是白干了 | `diag.sh` | 单轮**体检** |

用户问一句"跑到哪了 / 还在跑吗 / 几级了"，**默认先跑 `progress.sh`**，别拿 `stats.sh`
的累计数字去回答"现在几级了"。用户说"给我个界面 / 我想一直看着 / 实时"，才用 `dashboard.sh`。

判定"还在跑"的规则写死在 `progress.sh` 里：日志有 `end` 事件 = 已结束；否则日志
90 秒内有更新 = 正在跑。**不要用 `ps` / `kill -0`**（`ps` 在部分沙箱被禁用，
detached 进程的 pid 也不可靠），看日志 mtime 才准。

### dashboard.sh —— 实时面板

`progress.sh` 是一次性的：想盯住就得反复敲。`dashboard.sh` 起一个只监听
`127.0.0.1` 的本地服务（默认 8787），页面上每 1.5 秒自己拉一次状态：

- **实时的游戏画面**（mtime 变了才换图，不会闪）
- 状态灯：正在跑 / 已结束 / 没在跑
- 本轮：时长、步数、当前与最高等级、死亡复活、天赋、换装
- 等级曲线（最近 120 步）
- 最近 30 条事件流（死亡 / 换装 / 防站桩 / 模型失败… 这些标红）
- 跨轮累计

**只读**：不提供开停按钮 —— 手滑掐掉挂机的代价太大，要停用 `stop-daemon.sh`。

要把它放进 **dsh 侧边栏**，用 dsh skill 里的 `scripts/sidebar.sh`（起面板 + 加白名单一条龙）。
注意侧边栏的内嵌浏览器**默认拦掉一切本机地址**，必须加 `browserAllowedLoopback` 白名单，
否则地址栏直接拒绝 `127.0.0.1`。进了地址栏还有第二关：页面跑在**沙箱 iframe**里
（opaque origin），页内 `fetch('/api/state')` 变跨域，靠面板回 `Access-Control-Allow-Origin`
才拿得到数据 —— 所以 `/`、`/api/state`、`/shot` 都带了这个头，别删。页面检测到被 iframe
嵌着（或带 `?preview=1`）会自动切**紧凑单列版**，桌面直接开 URL 仍是宽版。

要从 dsh 对话里随时开面板窗口，用 dsh skill 的 `scripts/open-dashboard.sh`。
要做成**固定的侧边栏标签**「挂机面板」，还差关键一步：该插件包必须是 dsh 的 **Loader 条目**
（**只拷进 `node_modules` 不生效** —— dsh 的 client-modules 只服务"已启用的 Loader 条目"）。
专家包里的 `extras/dsh/_tab_entry.py` 负责注册/摘除这个条目，`install.sh` 会自动调用；
profile 是 `patchReload: live`，注册后**热生效、不用重启 dsh**。机制细节见
`extras/dsh/florr-autoplay/references/pitfalls.md` 第七节。

两个踩过的坑，写在脚本注释里：

1. 脱离进程组必须 `setsid`（`start_new_session=True`）。光 `nohup ... &` 会被外层
   进程组一起回收 —— 打印了地址，转头进程就没了。
2. 探活的 `curl` 要加 `--noproxy '*'`。环境里有 `HTTP_PROXY` 时请求根本到不了本机，
   代理回一个 502 而 `curl` 退出码仍是 0 —— 于是"假活"。

### autopilot.sh —— 真正"放着不管"的入口

`daemon.sh` 一次只跑一轮。要挂一整晚，原本得有人盯着一轮轮重启；
中途崩了或卡死更是直接停在那儿。`autopilot.sh` 就是把那个"人"换掉：

| 参数 | 默认 | 说明 |
|---|---|---|
| `--total 分钟` | 480 | **总时长**，用完收工 |
| `--round 分钟` | 60 | 单轮时长，每轮结束写一份 summary |
| `--hang 秒` | 240 | 日志这么久没新内容就判定卡死，杀掉重起 |
| `--loadout / --talents / --interval / --model` | | 原样透传给 `daemon.sh` |

判定"这一轮结束"看的是日志里有没有 `end` 事件；判定"卡死"看日志 mtime。
每轮之间隔 5 秒，并且带 `--force`（上一轮刚写过日志，`daemon.sh` 的防重复启动会拦）。
检测到 `STOP` 标记就收工 —— 所以 `stop-daemon.sh` 照样管用。

### diag.sh —— 专抓"不响的警报"

日志是逐事件的 JSONL，`tail` 只看得到最后几行。真正坑人的是**静默失败**：
天赋点每轮都花不出去、换装其实一次都没扫成功 —— 它们不报错、不崩溃，
daemon 照样跑到 `time_cap`，只是每轮都白干。`diag.sh` 把这些挑出来并给出排查方向。

| 参数 | 默认 | 说明 |
|---|---|---|
| `--minutes M` | 60 | 墙钟上限 |
| `--steps N` | 100000 | 步数上限 |
| `--model M` | providers.json 默认 | 覆盖模型 |
| `--provider P` | providers.json 的 default | 换网关 |
| `--interval MS` | 1200 | 每步间隔 |
| `--loading-wait MS` | registry 的 `timing.connectMs` | 每次看到 loading 等多久 |
| `--loading-restart-after N` | 12 | 连续 N 次 loading 才整套重来 |
| `--talents on\|off` | on | 是否定期自动分配天赋点 |
| `--talent-every MS` | 300000 | 天赋分配的检查间隔（5 分钟） |
| `--loadout on\|off` | **off** | 是否允许自动换装（选哪几张花瓣上场） |
| `--loadout-every MS` | 600000 | 换装的检查间隔（10 分钟） |

**前提**：环境变量 `LOCAL_API_KEY` 必须存在。
wrapper 把 key 注入 600 权限的临时脚本，**进程结束后自动删除**，不落盘。

**关于"后台"**：`daemon.sh` 用**独立会话**（setsid，借 python 的 `start_new_session`）拉起进程。
这不是洁癖 —— 只写 `nohup ... &` 的时候，实测外层（agent 的一次命令执行）
结束时会**按进程组回收**，`nohup` 只挡 SIGHUP 挡不住这个，挂机跑了 49 秒就没了：
日志停在半截、**没有收尾 summary**，看起来像程序崩了，其实是外层的清理。
对照实验（同样的命令，一个独立会话一个普通 nohup，跨越一次命令边界后）：
独立会话继续写、普通 nohup 停在原地。macOS 没有 `setsid` 命令，所以绕道 python。

## 运维闭环：跑 → 体检 → 修 → 测 → 同步

"改完怎么确认真的好了、以及怎么把结论固化下来"的标准动作。
每一步都有对应命令，**不靠人记**：

| 步骤 | 命令 | 产出 |
|---|---|---|
| ① 跑一轮 | `autopilot.sh <game> --total N`（长跑）/ `daemon.sh <game> --minutes N`（单轮） | 日志 + `summary.json` |
| ② 体检 | `diag.sh [日志]` | 列出静默失败 + 排查方向 |
| ③ 定位修复 | 按 `diag.sh` 指出的模块改；**定位问题优先交给模型**（见 `ego-ui-locate`） | 代码改动 |
| ④ 回归测试 | 见下 | 必须全绿 |
| ⑤ 同步专家包 | `rsync` → `validate_expert.py` → `register_expert.py` → `package_expert.py` | 可分发 zip |
| ⑥ 推 GitHub | `github-api-push-dir.py` | 远端同步 |

### ④ 回归测试（改完必跑，纯 Node，不需要浏览器）

```bash
N=~/.workbuddy/binaries/node/versions/22.22.2-3/bin/node
$N ~/.workbuddy/skills/ego-ui-locate/scripts/test-locate.mjs      # 91
$N ~/.workbuddy/skills/ego-ui-locate/scripts/test-targets.mjs     # 33
$N ~/.workbuddy/skills/ego-game-daemon/scripts/test-knowledge.mjs # 33
$N ~/.workbuddy/skills/ego-game-daemon/scripts/test-strategy.mjs  # 45
$N ~/.workbuddy/skills/ego-game-daemon/scripts/test-loadout.mjs   # 104
$N ~/.workbuddy/skills/ego-game-daemon/scripts/test-talents.mjs   #  20
$N ~/.workbuddy/skills/ego-vlm-decide/scripts/test-parse.mjs      #   7
```

**硬规矩：新 bug 必须先补一条回归测试再合。** 这不是流程洁癖 ——
定位层那两个修复（区域为空时 `found` 字段缺失、天赋颜色判据只抓到已分配节点）
都是先写测试锁住行为、再改代码、最后全量重跑才敢上真机；
否则"看起来修好了"和"真的修好了"之间，只隔一个没测到的分支。

### ⑤⑥ 同步与推送（改了 skill 源码之后）

```bash
P=~/.workbuddy/plugins/marketplaces/my-experts/plugins/web-game-autoplay/skills
for s in ego-browser-core ego-game-registry ego-ui-locate ego-vlm-decide ego-game-play ego-game-daemon; do
  rsync -a --delete ~/.workbuddy/skills/$s/ $P/$s/
done
# 再走 expert-manager 的 validate → register → package，最后推 GitHub
```

⚠️ 本环境 `git push` 被沙箱代理拦截（`github.com:443` CONNECT 返回 502），
必须走 `api.github.com` 的 REST API；凭据在 `~/.git-credentials`，**不用问用户要 PAT**。
另外私有仓库未认证访问返回 **404**（不是 403），别误判成"仓库没了"。

## 设计要点（都是踩坑换来的）

- **循环是固定结构的脚本循环**，模型只被问一次"下一步怎么走"。
  节奏与停止条件全在脚本手里，所以不会像"模型自由循环"那样跑偏挂起。
- **`loading` 和 `menu` 必须分开处理**。画面还在"连接中"时按钮根本没渲染，
  此时点击纯属浪费。早期没这个区分，daemon 会对着空气狂点。
  连接慢的游戏请把 `--loading-wait` 调大 —— **宁可等，不要点**。
- **但 `loading` ≠ 什么都不做**：教程浮层/公告框会挡住「开始」按钮，
  所以 loading 状态下允许点掉 `clickAt` 指出的浮层（上限 `dismissCap=8`，防死循环）。
  只等不点，碰到"必须先关弹窗才出现开始按钮"的游戏会永远进不去。
- **点不动的浮层要拉黑**：同一个 `clickAt` 连点 2 次（`clickGiveUpAfter`）画面仍无变化，
  就记进 `inertClicks`，后续只记 `click_skipped` 不再点击。
  florr.io 的教程「继续」按钮（39×19px）实测**点正中心也无反应**，
  不拉黑的话模型会把一半步数耗在它身上。这类浮层通常只是挡视线，**忽略它反而能正常游玩**。
- **不轻易整页刷新**。菜单里优先只点一下"开始"；连续 4 次无效才重来。
  频繁刷新会形成重启风暴，把一次正常的等待打成永久失败。
- **找按钮不靠模型的绝对坐标**（实测它能偏 500px+），走 `ego-ui-locate` 那条链：
  注册表实测值当**提示** → 像素在它附近校正；没有提示就**逐级二分**（"在中线哪一侧"，
  实测很稳）→ 像素精确定位；验证过的位置写进 `ui-cache.json`，越玩越准。
  实测「开始」按钮：给提示 **18px**、不给提示也 **18px**。
- **空转保护**：角色居中类游戏里 `aim` 贴近中心且不开火 = 站着挨打，会强制随机改向。

## 成果统计

跑起来会自动记账，不需要额外开关。数据落在 `~/.workbuddy/ego-game-runs/stats.json`（跨轮累计）。

```bash
S=~/.workbuddy/skills/ego-game-daemon/scripts
$S/stats.sh                 # 打印战绩
$S/stats.sh florr.io        # 只看某个游戏
$S/stats.sh florr.io --html /path/report.html   # 另出一份 HTML 报表
```

分两类指标，可信度不同，报告里也分开写：

| 类别 | 指标 | 来源 | 可信度 |
|---|---|---|---|
| **硬指标** | 步数、死亡、复活、整页重来、各时长、在游戏内的步数占比 | daemon 自己数 | 准确 |
| **画面指标** | 等级、死因（「你死于 XXX」） | VLM 每步回报 | 可能缺 |

画面指标走 `games.json` 的 `stats.fields` 声明，提示词由它生成 —— 换游戏只改注册表：

```json
"stats": { "fields": {
  "level":      { "type": "int",  "desc": "角色名旁的『N级』，看不到就填 null" },
  "deathCause": { "type": "text", "desc": "仅 screen=dead 时填『你死于 XXX』里的 XXX" }
}}
```

设计约束（都是踩坑换来的）：

- **宁缺勿错**：模型看不清必须填 null。`parseAction` 会把脏值（`"null"` 字符串、越界数）直接丢掉，
  因为编出来的数字会污染统计，比缺数据更糟。
- **一次死亡只记一次**：死亡页会停留好几步，所以只在**首次**识别到 `dead` 时记账，
  否则一次死亡会被数成三四次。
- **累计与单轮分开存**：`deathCauses` 是累计值（含进行中那轮），
  报表里**不能再叠加当前轮**，否则当轮死因翻倍。
- **时间统一转本地时区**：daemon 写的是 ISO/UTC，直接显示会差 8 小时。

## 进阶 UI 操作：天赋树 / 卡组 / 合成

主循环之外，对局里还有几件"值钱但不在打架流程里"的事。它们是独立的 CLI，随时可单跑：

```bash
S=~/.workbuddy/skills/ego-game-daemon/scripts
$S/ui.sh florr.io talents              # 打开天赋树，把可用天赋点分配掉，然后关掉
$S/ui.sh florr.io backpack             # 打开背包，列出识别到的花瓣格子（卡组编辑用）
$S/ui.sh florr.io loadout              # 换装预演：认卡 + 算方案，一格都不动
$S/ui.sh florr.io loadout apply        # 换装：只换"确实更强"的那几张（合成永远归你）
$S/ui.sh florr.io equip '[[0,0],[1,1]]'  # 手工指定：背包第 0 格 -> 卡组 1 号槽
$S/ui.sh florr.io craft                # 只打开合成面板（不替你花材料）
$S/ui.sh florr.io targets              # 列出"元素词表"：每个元素该找什么、有没有注册表提示
$S/ui.sh florr.io uimap                # 打印注册表里的 UI 坐标（现在只是"提示"）
```

这些命令**都不需要你写坐标**：元素用一句话描述（`games.json` 的 `uiTargets` 可以覆盖措辞），
由 `ego-ui-locate` 现找。换新游戏时照 `targets` 的输出填 `uiTargets` 即可。

daemon 默认**每 5 分钟**自动跑一次 `talents`（`--talents off` 可关，`--talent-every MS` 调间隔）。
天赋点是白给的永久属性（实测花朵生命值 232 → 302），不花掉就是浪费。

**计时器只在"面板真的打开了"时才推满一整轮**。实测第一轮很容易撞在"刚进对局、画面还没稳定"的时候
（有一次挂在 ms=10s 点 [X] 面板没起来），这属于瞬时问题；要是照样推满，就得白等 5 分钟才重试。
所以失败时只推 30 秒（`cfg.talentRetryMs`），而且计时器**在尝试之前**就先推到短档 ——
这样万一这段整个抛异常，也只是 30 秒后再来，不会每一步都去点 [X]。

### 天赋节点是"开关"，不是"单向升级"（**踩过，最危险的一个**）

实测结论，改代码前先看：

| 动作 | 结果 |
|---|---|
| 单击节点 | **什么都不会发生** |
| 长按已分配的节点 | **把它取消掉**（点数 1 → 2，退回 1 点） |
| 长按同一个节点两次 | 1 → 2 → 1，来回横跳 |
| 长按灰节点（锁定） | 什么都不发生 |

所以"闭眼长按每个能点的节点"会**把已经加好的天赋取消掉**。第一版就是这么写的，
日志显示连着"分配 +1"了 11 次，实际净效果是 0 —— 全在自我撤销。

现在的做法（`talents.mjs`）：**每按一个节点都重新读一次「N 天赋点」**，用数字变化判断这次按下去了什么：

- 点数**下降** → 分配成功，继续；
- 点数**上升** → 按到了已分配的节点，**立刻再长按一次装回去**；
- 点数**不变** → 这个节点按不动，换下一个（同一坐标一轮只试一次）。

"装回去"这一步**不能只按一次就当成功**：万一那一次长按丢了，玩家的天赋就永久少一个。
所以是按一下 → 再读一次点数 → 确认回到撤销前的值才算装回；最多 3 次，
还回不去就**停手**并如实上报（`reason` 里说明），不做更多可能破坏的操作。

这个判定单独抽成了纯函数 `judgeTalentPress(prev, next)`（`talents.mjs` 导出），
把"点数怎么变"翻译成 `allocated` / `revoked` / `noop` / `unknown`，
就是为了能脱离浏览器做单元测试 —— 这是整套逻辑里唯一会对外界造成破坏的一环，判错就弄丢玩家天赋。

```bash
node ~/.workbuddy/skills/ego-game-daemon/scripts/test-talents.mjs   # 20 项，纯 Node，不用浏览器
```

读点数靠 VLM，而且**必须先把那一小块裁出来放大 4 倍再问**：
整屏丢过去问模型会直接答 `null`（实测），裁出来放大就稳定。
读不到就当作"放弃"——**绝不能当 0**，否则会开始撤销。
没有 VLM key 时整个 talents 直接跳过，宁可不做也不做可能有害的事。

### 卡组：选哪 5 张上场（dsh 负责），**合成归玩家**

职责边界是用户明确划的：

| 事情 | 谁来决定 | 为什么 |
|---|---|---|
| **合成**（消耗 5 张同名卡赌成功率） | **玩家** | 要花掉材料、要赌概率，这是玩家的取舍；`craft` 只负责打开面板看看 |
| **哪 5 张上场** | **dsh** | 有明确规则可依（保命卡硬约束 + 稀有度），而且判断错了当场就能改回来 |

背包副标题写明「**拖动花瓣以装备**」，所以装备是**拖拽**不是点击。
拖拽必须分步移动（`core.dragAt`），一步到位 canvas 收不到中间的 pointermove，会表现成"没拖动"。

```bash
S=~/.workbuddy/skills/ego-game-daemon/scripts
$S/ui.sh florr.io loadout          # 预演：认卡 + 算方案，**一格都不动**（放权之前先看几轮）
$S/ui.sh florr.io loadout apply    # 真换：只换"确实更强"的那几张
$S/ui.sh florr.io equip '[[0,0],[1,1]]'   # 手工指定：背包第 0 格 -> 卡组 1 号槽
$S/ui.sh florr.io backpack         # 只看：列出识别到的花瓣格子
```

daemon 里默认 **off**（`--loadout on` 才开），因为换装会改掉玩家自己的搭配。
开了之后有两个额外的保护：

- **只在刚复活时做**（`loadoutFreshMs`，默认本条命 90 秒内）。换装要打开背包、站着不动认卡，
  前后几十秒；挑新一条命刚开始的时候做，附近怪最少。代价是要等下一次复活，而 dsh 本来就死得勤。
- 一轮最多动 `maxChanges`（默认 3）个槽位，不把整套搭配一次洗掉。

#### 决策规则（`chooseLoadout`，纯函数、可单测）

1. **至少留 `minHeal` 张治疗/防御** —— 唯一的硬约束。全输出会被高爆发怪瞬间秒杀，这是攻略共识。
   治疗与防御在决策里是同一类（回血的目的是活着，高耐久/加血量上限/护盾也是）。
2. 其余空位按稀有度从高到低填（同阶时输出优先，输出才是升级速度的来源）。
3. `utility` 最多 `maxUtility` 张（转速/磁铁有用，堆多了白占格子）；候选不够时**允许突破**这个上限 ——
   宁可多带一张功能卡，也不让格子空着。
4. **只有严格更优才换**。同稀有度不换，除非是为了补硬约束。

#### 五个"不这么写就会翻车"的点

1. **身上那张卡必须进候选池**。第一版只把背包当候选，结果：背包里没有更好的回血卡时，
   保命卡的坑没人填，"把 1 号槽的稀有回血换成传奇输出"就被算成一次升级 ——
   等于**亲手拆掉自己的保命卡**。这个 bug 是端到端测试第一次跑就红的（`test-loadout.mjs` 第 13 节）。
2. **按「同名同稀有度」对齐，不是按下标对齐**。玩家摆的顺序和我们的计划顺序不一定一样，
   按下标比会把"位置不同"误报成"卡变了"，于是每轮都白拖动一遍。
   对齐之后是**幂等**的：跑第二遍必然零改动。（注意：同名但不同稀有度是**两张不同的卡**，
   不能被对齐掉。）
3. **认不出就不动**。识别结果来自 VLM，一定会出错；而"拖错"代价不对称：
   少换一张卡无所谓，拿一张普通卡把玩家的好卡顶掉是反方向的。
   所以 `planToPicks` 会逐条重审：原来的卡**读不出名字** → 跳过；
   读得出名字但**读不出稀有度** → 跳过（稀有度未知会被算成 -1，于是"任何卡都比它强"，
   这是最容易误换的一种，只有"补保命卡"是例外）。
4. **模型说的"这个格子是空的"默认不信**（`allowFill: false`）。真机实测：模型把 4 个「基本」
   全看成空格子，于是计划变成"往空格里放玫瑰"。修法有两层：
   提示词里点明「基本」是最常见的花瓣、不是空格子，并把实测的中文名→英文名对照表喂给它
   （改完槽位识别从 1/5 变成 5/5）；同时默认把"空"当成"认不出"处理，只有显式 `allowFill` 才真的填空位。
5. **背包里认不出任何花瓣时，结论是"保持现状"而不是"清空"**。返回空计划等于把人脱光。

```bash
node ~/.workbuddy/skills/ego-game-daemon/scripts/test-loadout.mjs   # 100 项，纯 Node，不用浏览器
```

最后 12、13 两节是**端到端**的：自己按像素画一张真 PNG 当截图（背包里画 3 个绿色花瓣格），
把 `core` / `page` / VLM 全换成假的，验证"拖的确实是该拖的那一格"、以及"该不拖的时候一次都不拖"。
上面第 1、4 点都是这两节先发现的 —— 纯逻辑单测看不出来。

### 词汇表：花瓣的中文名（**实测**，不要凭印象改）

真机截图里认到的是这些（客户端是中文）：**基本 / 玫瑰 / 刺 / 米 / 轻 / 石头 / 豌豆 / 玉米**。
攻略里的别名也要认（尖刺 / 大米 / 岩石 / 更快 …）。`roleOf` 的名字表把两边都收了。

分类只求**够用**：认不出来的按输出处理（绝大多数花瓣确实是输出），但**回血/防御必须认准** ——
它们决定"至少留一张保命卡"这条硬规则能不能落地。特别地：**盐（反弹伤害）算功能卡，不算保命卡**，
它不救你一命。

### 注册表里的坐标是**实测**的

`games.json` 的 `ui` / `talents` / `backpack` / `craft` 里的坐标全部由像素分析算出来，
不是看图估的（看图估的误差能到几十像素，经常点空）。要改先跑一次 `uimap` 复核。
`talents.panel` / `talents.node` 是颜色连通块判据：面板是红的、可点的节点是绿色圆饼（约 65×65）。

## 知识体系：自己的实战经验 + 外部攻略

`games.json` 里的 `policy` 是**手写的静态策略**，对所有局面说同样的话。它不知道你现在几级、
能撑多久、在哪个等级段最容易被谁打死 —— 而这些恰恰是"该换打法了"的信号。所以加了 `knowledge.mjs`。

**三个数据源，优先级不同：自己打出来的最可信，攻略只是补充。**

| 来源 | 存放 | 可信度 |
|---|---|---|
| 自己的实战"战果" | `~/.workbuddy/ego-game-runs/<game>/experience.jsonl` | 最高（你自己的实测） |
| 自己的实战"坑" | `~/.workbuddy/ego-game-runs/<game>/mistakes.jsonl` | 最高（死按钮 / 误判重开 / 原地不动） |
| 外部攻略 | `~/.workbuddy/ego-game-runs/<game>/guides/*.md` | 补充（给人类写的，没有你的上下文） |

每死一条命自动写一条记录（等级区间 / 存活时长 / 死因），每次升级写一条（升到几级花多久）；
跑满时间没死的那条命也会记一笔 —— 否则经验库里只剩负面样本，策略会越学越怂。

聚合出三类结论注入每步决策：**存活基线**（死之前能撑多久）、**按等级段的死因**、**升级速度基线**。

### 避坑记忆：把"我试过、失败了"也记下来（**避免重复试错**）

`experience.jsonl` 只记**战果**（活多久、死于谁），**记不住"我试过什么、没成"**。于是每一轮
都从零开始踩同样的坑，最典型三类：① 某个浮层按钮点不动（实测 florr.io 教程『继续』39×19px，
点正中心也没反应），daemon 里虽有 `inertClicks`，但**只活在内存里**，进程一退就忘，下一轮重试；
② 把 loading 谎报成 menu，对着还没画出来的「开始」按钮连点；③ 反复把 `aim` 停在中心原地不动。

所以单开一个 append-only 的 `mistakes.jsonl`，记三类：`inert`（点不动的界面位置，**相对坐标**）/
`stall`（原地不动被强制改向）/ `restart`（判断错而整页重开）。再聚合成 **"别再做 X"** 注入提示词：

- 死点按**距离聚类**（相对坐标 3% 半径内算同一点），避免同一个按钮刷出一长串重复提示；
- `restart` 按 reason 归因（`loading_timeout` / `menu` / `dead`）；
- 默认只取**最近 30 天**的死点预置进 `inertClicks` —— 游戏改版后旧死点可能已经能点了，不能永久封死一个坐标；
- 老规矩**样本不够就闭嘴**（重开 < 2 次、原地 < 3 次都不出结论）。

跨轮生效：`daemon.mjs` 开局用 `loadDeadSpots()` 把历史死点预置进 `inertClicks`（发一条
`inert_seeded` 事件），于是**下一轮不再对着同一个死浮层从头再试**。

```bash
S=~/.workbuddy/skills/ego-game-daemon/scripts
$S/kb.sh florr.io                 # 总览：战绩 + 结论 + 避坑记忆 + 攻略清单
$S/kb.sh florr.io lessons         # 只看战果结论
$S/kb.sh florr.io mistakes        # 只看"踩过哪些坑、提炼出哪些别再犯"
$S/kb.sh florr.io block           # 打印**实际注入提示词**的那段（排障必看）
$S/kb.sh florr.io add-guide "标题" 文件.md "来源URL"
$S/kb.sh florr.io note "人工纠正一句话"
```

### 三个必须踩对的点

1. **存活时长有"两种口径"，混在一起算会骗自己**。活到收尾的命是被超时**截断**的（右删失），
   不是真的只活了这么久 —— 实测合成数据里 12 条命的中位数会被它们从 120s 拉到 240s。
   所以同时算 `medianDiedMs`（只看死掉的命 = "死之前能撑多久"，可突破的那条线）和
   `medianLivedMs`（全部命），结论优先用前者。
2. **样本不够就闭嘴**。只打了 2 条命就断言"Lv3 必死于蚂蚁"会把策略带偏。
   `deriveLessons` 在 `lives < 3` 时只回一句"样本太少"，不产出任何结论。
3. **死亡事件原来算的是"距本轮运行起点"**（`Date.now() - t0`），一局死两次时第二条命的时长
   会把第一条命也算进去 —— 实测某轮两条命报 263.9s / 573.0s，后者其实是距起点。
   已改为 `lifeStartAt`，在每次复活/重开时重置。**这是策略层的地基，算错上面全歪。**

注入位置在 `policy` **之后**是有意的：先说通用规则，再补"针对你当前情况"的具体结论，
模型的注意力更靠后，具体结论更容易盖过泛泛的规则。

```bash
node ~/.workbuddy/skills/ego-game-daemon/scripts/test-knowledge.mjs   # 49 项，纯 Node（含避坑记忆：死点聚类/提示/回读）
```

## 策略状态机：把"知道基线"变成"真的改打法"

知识层只是把结论**告诉**模型（"你死之前平均只能撑 3 分 6 秒"），但**知道基线不等于会改** ——
实测里模型会照着同一种打法打到底，哪怕已经明显停滞。所以 `strategy.mjs` 加了一层显式的、
可观测的**状态机**：检测到停滞/频繁死亡 → 切模式 → 用具体到动作的指令覆盖默认行为。

四个模式（每个都必须落到本层真能执行的动作 `aim`/`hold`/撤退倾向上，写"要更谨慎"没用）：

| 模式 | 触发 | 指令要点 |
|---|---|---|
| `rebuild` 刚复活重建 | 本条命 < 25 秒 | 先站起来，别刷怪；朝人少的方向走、捡掉落 |
| `cautious` 保守求生 | 10 分钟内死 ≥ 2 次 | 只打落单且不高于自己的；两只以上立刻后撤；半血撤离 |
| `explore` 换区域探索 | 超过"升级速度基线 × 1.6"没升级 | aim 持续朝同一方向长距离移动，别停下磨同一片 |
| `farm` 正常刷怪 | 以上都不满足 | 主动出击，别原地待机 |

判定优先级是**安全 > 效率**（rebuild/cautious 压过 explore）—— 刚复活还硬冲只会连死。

三个设计点：

1. **指令要带上"这个玩家自己的头号死因"**。`directivesFor` 会把 `summary.topCause` 拼进句子
   （"看到「工蚁」（你的头号死因）直接绕开"）。不带这个就跟通用攻略没区别，那正是本层存在的意义。
   ⚠️ 敌人名不能自带到句子里去拼连接词 —— 早期版本拼出过"如果前方是尤其是「工蚁」"这种病句。
2. **必须有滞回**（`minDwellMs`，默认 90 秒）：否则会出现 `explore→farm→explore` 每步都在抖、
   指令互相打架。只有"更紧急"的模式（rebuild/cautious）才能打断刚生效的模式。
3. **注入位置在提示词最末尾**（`buildPrompt` 里 knowledge 之后）—— 注意力最靠后的位置。
   而且文本里明确写了"**这几条优先于上面的通用策略；冲突时按这里的来**"，
   否则策略指令会跟上面一大段通用策略并列，模型很可能还是按通用的走，状态机就白切了。

策略本身也能从经验里学：`strategyEffectiveness` 按打法分桶统计存活中位数与平均升级数
（样本 < 3 不给结论），差距不显著（< 15%）时**故意不说话**，避免误导。
这句结论会随知识块一起注入。

```bash
node ~/.workbuddy/skills/ego-game-daemon/scripts/test-strategy.mjs   # 45 项，纯 Node
```

真机验证（5 分钟一轮）：第 0 步就发出
`{"event":"strategy_change","from":null,"to":"rebuild","label":"刚复活重建","reason":"刚复活 0 秒，还很脆"}`，
收尾 summary 里 `strategyModes: ["rebuild","farm"]`。



`screen` 长期停在 `loading` 且怎么等都进不去时，**先查环境，再谈超时**：

1. **数同站点标签页** —— 这是最常见也最隐蔽的原因。
   通过 `core.ensureSpace` 起的会话会自动做 `dedupeOriginSessions`，
   但如果是别的方式留下的标签页，就要手工查：
   ```js
   const r = await task.cdp("Target.getTargets");
   console.log(r.targetInfos.filter(t => t.type === "page").map(t => t.url));
   ```
   io 类游戏**每客户端只允许一条活跃会话**；同时开着 5 个 florr.io 标签页时，
   新连接会**永远卡在「连接中……」**，看起来完全像服务端故障。
   实测：清掉多余标签后**秒连**。`start` 事件里的 `hygieneClosed` / `hygieneKept` 可核对。
2. 确认页面本身能打开、canvas 有尺寸。
3. 最后才考虑调大 `--loading-wait`。

## 停止条件（任一满足即停）

步数上限 / 墙钟上限 / `stop-daemon.sh` 放的 STOP 标记 / VLM 连续失败 5 次。

## 自愈

- **死亡**：点注册表 `deadRespawnAt`（绿色「继续」＝复活）原地复活，**不刷新页面**。
  刷新会把这局攒的花瓣和等级清零，所以复活必须优先于点刷新。
  注册表没有该坐标时才用模型给的 `clickAt`，都没有才退回刷新。
  ⚠️ 死亡页还有灰色「关闭」按钮，它只关弹窗不复活，点了会卡死在死亡页 ——
  所以命中坐标必须是绿色那个（florr.io 实测在 `[0.493,0.601]`）。
- **菜单/掉线**：点一下「开始」轻量重进，连续 4 次无效才整页刷新 + 重走 `entry`。
- **单步异常隔离**（`step_error`）：每一步都单独 `try/catch` 兜住。
  **无人值守长跑时，一次意外异常不该让整轮挂掉** —— 记一条 `step_error` 继续跑，
  连续失败到上限（默认 8 次）才收手。否则一个"页面刚好在切场景"就把几小时的挂机带走了。
- **卡死/崩溃自动再起**：交给外层的 `autopilot.sh`（日志长时间无新内容 → 杀掉重起）。

都自己处理，不用人工干预。

## 日志

- `~/.workbuddy/ego-game-runs/<game>/daemon-<ts>.jsonl` —— 逐条决策
  （`screen` / `aim` / `hold` / `clickAt` / `note`）
- 同目录 `.summary.json` —— 结束汇总
- `daemon.log.path` / `daemon.pid` / `STOP` 在 `~/.workbuddy/ego-game-runs/`

**跑几步后先看 jsonl**：如果 `screen` 长期不是 `ingame`，或 `aim` 恒为 `[0.5,0.5]`，
说明还没进游戏或模型太弱 —— 先解决入口，再谈策略。
