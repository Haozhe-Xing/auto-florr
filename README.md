# Web Game Autoplay（游戏自动驾驶）

把"说个游戏名"变成"已经进游戏在路上"—— 自动启动浏览器、续接会话、操作 canvas 游戏并进入视觉决策循环。

## 类型

Agent 型（单个 AI 专家） · 行业分类：`03-GameSpatial`（游戏空间）

## 功能

**零坐标自适应定位**：界面元素不再靠人工量坐标，而是"模型说语义 + 相对二分定方位 + 像素定精确位置"，
验证过的位置写进缓存、跨轮学习。换一款新游戏，描述一下元素长什么样就能直接找，不用先去量像素。

## 插件构成（模块化）

功能拆成 6 个独立插件，**分开后既好排障也好复用**：

| 插件 | 职责 | 可复用性 |
|---|---|---|
| `ego-browser-core` | 浏览器启停、任务空间生命周期、截图、相对坐标 | **与游戏无关**，任何浏览器任务可用 |
| `ego-game-registry` | 游戏定义与控制模型（纯数据） | 换游戏只改 `games.json` |
| `ego-ui-locate` | **零坐标定位**：模型说语义、二分定方位、像素定精确位置，结果缓存自学 | 换游戏不用重测，直接复用 |
| `ego-vlm-decide` | 提示词生成 + VLM 调用 + 动作解析 | 任何"看图决策"循环可用 |
| `ego-game-play` | 交互式单步控制 | 手动驾驶 / 排障 |
| `ego-game-daemon` | 常驻后台循环 | 组装上面几个 |

**排障顺序**：先用 `ego-game-play` 手动单步确认能进游戏，再交给 daemon。

## 命令

`ego-game-play` 提供三条命令：

| 命令 | 作用 |
|---|---|
| `play.sh <game>` | 打开或**续玩**（`spaceId` 持久化，换对话不掉进度），返回截图 |
| `act.sh <game> '<json>'` | 执行动作并截图：移动 / 点击 / 长按 / **拖拽** / 按键；`{"steps":[...]}` 可一次跑一批 |
| `status.sh` | 列出已注册游戏与当前空间，用于诊断 |

`ego-game-daemon` 提供后台常驻：

| 命令 | 作用 |
|---|---|
| `daemon.sh <game> --minutes 60` | 后台自动游玩（**只跑一轮**，到点自己收尾） |
| `autopilot.sh <game> --total 480` | **无人值守循环挂机**：一轮结束 / 崩了 / 卡死，都自动再起 |
| `diag.sh [日志]` | 给刚跑完的一轮做"体检"，专抓**静默失败** |
| `progress.sh [game]` | 一屏回答"**现在**跑到哪了"：在不在跑 / 第几步 / 几级 / 死没死 / 天赋换装各几次 / 模型最近在干嘛 / 最新截图多久前 |
| `dashboard.sh [game] [port]` | **实时面板**：浏览器里的 UI，1.5 秒自刷新，带**实时游戏画面** |
| `dashboard-stop.sh [port]` | 关掉面板 |
| `daemon.sh <game> --loadout on` | 同时允许自动换装（默认 off） |
| `daemon.sh <game> --force` | 已有实例在跑时强行再起（一般不需要） |
| `stop-daemon.sh` | 优雅停止（放 STOP 标记，下一轮自行收尾） |
| `stats.sh [game] [--html 路径]` | 打印挂机战绩，可选输出 HTML 报表 |

**要"放着不管"，用 `autopilot.sh` 而不是 `daemon.sh`** —— 后者一次只跑一轮，
中途崩了就停在那儿了。前者会盯着：一轮正常结束就起下一轮，日志长时间没新内容就判定卡死、
杀掉重起，直到总时长用尽或你放了 STOP。

**跑完用 `diag.sh` 体检**。它挑的是"不响的警报"：天赋点每轮都花不出去、换装其实一次都没扫
成功 —— 这类问题不报错、不崩溃，daemon 照样跑到时间上限，只是每轮都白干，`tail` 日志看不出来。

三个查询脚本回答**三件不同的事**，别张冠李戴：

| 想知道 | 用 | 回答什么 |
|---|---|---|
| 现在还在跑吗、跑到第几步、几级了 | `progress.sh` | **此刻**状态（终端一屏，一次性） |
| **想有个界面一直盯着** | `dashboard.sh` | **实时面板**（浏览器自刷新） |
| 这号一共打了多久、死过几次、死于谁 | `stats.sh` | **累计**战绩（跨轮） |
| 这一轮是不是白干了 | `diag.sh` | 单轮**体检**（专抓静默失败） |

不确定就先跑 `progress.sh`。

## 实时面板

`progress.sh` 是**一次性**的 —— 想盯住就得反复敲。`dashboard.sh` 补上"实时"：起一个
只监听 `127.0.0.1` 的本地服务（默认 8787），页面自己每 1.5 秒拉一次状态：

```bash
dashboard.sh                      # → http://127.0.0.1:8787/
dashboard.sh florr.io 8788        # 指定游戏 / 端口
dashboard-stop.sh                 # 关掉
```

面板上：状态灯（正在跑 / 已结束 / 没在跑）、**实时的游戏画面**、本轮时长步数等级死亡、
天赋换装计数、最近 120 步的等级曲线、最近 30 条事件流（死亡 / 换装 / 防站桩 / 模型失败
这些会标红）、跨轮累计。只在回环地址监听，用标准库，无依赖。

**只读**：没有开停按钮。手滑掐掉挂机的代价太大，要停用 `stop-daemon.sh`。

两个实现上的坑，都写进脚本注释了：

1. 脱离进程组必须 `setsid`（`start_new_session=True`）。光 `nohup ... &` 会被外层进程组
   一起回收 —— 打印了地址，转头进程就没了。
2. 探活的 `curl` 要加 `--noproxy '*'`。环境里有 `HTTP_PROXY` 时请求根本到不了本机，
   代理回一个 502 而 `curl` 退出码仍是 0 —— 于是"假活"。

## 内嵌到 dsh

随包带了一个**完整的 dsh skill**（不是薄壳指针）：`extras/dsh/florr-autoplay/`，
自带 `scripts/`（7 个转发脚本）和 `references/pitfalls.md`（读结果的坑）。

```bash
bash extras/dsh/install.sh             # 装（幂等，已装的先备份）
bash extras/dsh/install.sh --check     # 体检：装没装、脚本可不可执行、真实现在不在
bash extras/dsh/install.sh --uninstall # 卸
```

装完 **dsh 不用重启** —— 它从 `~/.dsh/skills/<name>/SKILL.md` 发现 skill，热加载。
之后在 dsh 里直接说「打开挂机面板」「挂机跑到哪了」就行。

### 放进 dsh 侧边栏

```bash
bash ~/.dsh/skills/florr-autoplay/scripts/sidebar.sh
```

一步做完两件事：起面板 + 把 `127.0.0.1:8787` 写进侧边栏的回环地址白名单，
然后右侧栏 → 🌐 浏览器 tab → 地址栏输入 `http://127.0.0.1:8787/`。

**白名单那步不能省**：`dsh-better-sidebar` 的内嵌浏览器默认拦掉**一切本机地址**，
地址栏会直接拒绝 `localhost` / `127.0.0.1`。它的 `browserAllowedLoopback` 就是白名单
（默认空）。`sidebar.sh` 按 `id` 把这个配置**合并**到已有的 `web-ui-better-sidebar`
条目上 —— 不能复制一份挂载，那会让 `/sidebar/api` 注册两次、整个插件树启动失败。
改动前自动留 `.bak-<时间戳>` 备份。

⚠️ **配置文件管下次重启，API 管当下。** 实测改完 `cordis.patch.yml`，正在跑的 dsh 里
`settings.get` 读回来白名单还是空的（`patchReload: live` 不是这个意思）—— 所以
`sidebar.sh` 还会打一次 `settings.update` API 让当前会话立刻生效。两边都写，才既
立即能用、重启后也还在。

自查有没有通：`POST /sidebar/api/browser.probe {"url":"http://127.0.0.1:8787/"}` →
通过返回 `reachable`；没加白名单的其它本机端口会返回 `local addresses are not probed`。

#### 侧边栏里的显示：沙箱 iframe + 紧凑版

地址栏能进去 **≠** 数字能出来。内嵌浏览器把页面放进**沙箱 iframe**（不给
`allow-same-origin`），页面因此拿到的是 opaque origin —— 页里那句 `fetch('/api/state')`
就成了跨域请求，没有 `Access-Control-Allow-Origin` 会被浏览器直接拦掉：
**页面出得来，数字全是空的**。面板服务对所有响应（含 `/shot`）都带了
`Access-Control-Allow-Origin: *`，并答了 `OPTIONS` 预检，就是为了这一步。

页面还会自己认场景：`window.self !== window.top`（被 iframe 嵌着）或带了 `?preview=1`
就切**紧凑版** —— 单列、缩字号、压掉图表高度，标题旁挂一个「侧边栏预览」小标，
页脚多一个「新窗口打开」。桌面浏览器直接开 `http://127.0.0.1:8787/` 仍是原来的宽版。

> 验证办法（不用开 dsh）：造一个 `<iframe sandbox="allow-scripts" src="http://127.0.0.1:8787/">`
> 的壳页面（sandbox 不给 `allow-same-origin`，逼出 opaque origin），用无头 Chrome 截图 ——
> 能截到实时画面 + 填充好的时长/步数/等级/事件流，就说明这一步真通了。

#### 固定侧边栏标签（推荐，不用手动输网址）

`install.sh` 除了装 skill，还会做**两件事**：

1. 把 `extras/dsh/florr-dashboard-plugin/` 复制到
   `~/.dsh/profiles/web/node_modules/dsh-florr-dashboard/` —— 一个**dsh 客户端插件**，
   它用 `ctx.betterSidebar.registerTab` 注册一个**「挂机面板」固定标签**，里面是指向
   `http://127.0.0.1:8787/` 的 `<iframe>`（带 `allow-same-origin`，所以同源、无需 CORS，
   并自动切紧凑版）。
2. 跑 `extras/dsh/_tab_entry.py add`，**把该包注册成一个 dsh Loader 条目**
   （往 profile 的 `cordis.patch.yml` insert 一行）。

装完之后：右侧栏点 **+** → 选 **「挂机面板」**，就能看到实时预览，不用在浏览器 tab
里手敲网址。要卸就 `install.sh --uninstall`（会一并摘掉该条目）。

> ⚠️ **第 2 步是关键，别省。** dsh-web 的 `@deepseek-ai/dsh-client-modules` **只扫描
> 「已启用的 Loader 条目」**并把它们的客户端包 served 到 `/plugins`；**只把包拷进
> `node_modules` 不构成条目，因此不会被加载**（旧版 install.sh 只有第 1 步，所以标签一直
> 不出现）。Loader 条目 = `dsh.profile.bundles` 层栈 ＋ 用户补丁层 `cordis.patch.yml` 里
> `insert` 的条目。好在 profile 设了 `patchReload: live`，补丁文件被 watch，
> **注册后热生效、不用重启 dsh**。

布局遵循 dsh 内置 skill 的约定（`SKILL.md` + `scripts/` + `references/`）。转发脚本
只负责找到 `~/.workbuddy/skills/ego-game-daemon/scripts/` 里的真实现并透传参数 ——
**单一实现**，不在 dsh 那边复制一份逻辑，免得两边漂移。

skill 里写明了最容易跑偏的几件事：**"要界面"用 `dashboard.sh`、"只问一句"用
`progress.sh` 的分流**、**不要用 `ps` / `kill -0` 判断进程**、**不要改 `games.json`
坐标去"修"定位**（定位是模型驱动的，坐标只是提示）。

核心设计：

- **坐标一律 0..1 相对值**，换分辨率不失效。
- **视觉决策循环**：游戏状态不可读，每步判断都来自截图，不猜内部状态。
- **单步决策**：节奏由外层控制，避免模型在脚本里自由循环导致挂起零产出。
- **新游戏可注册**：在 `games.json` 里描述出/入口元素长什么样（不量坐标），下次按名字直接开局，位置由 `ego-ui-locate` 现找并自学。

### 新增：`dsh-florr-guides` —— 定期抓攻略入库（自包含 · 自带定时）

上面那套 dsh skill 的脚本是**转发**到 `~/.workbuddy/skills/ego-game-daemon/scripts/` 的真实现
（单一实现，避免两边漂移）。代价是 **dsh 侧依赖 WorkBuddy 存在**。

`extras/dsh/florr-guides/` 是第一个**反过来**做的：一个**自包含**的 dsh 插件，
目标是**项目可以在没有 WorkBuddy 的情况下运行**。

| 项 | 值 |
|---|---|
| 形式 | 纯**服务端** cordis 插件（`export function apply(ctx, config)`），无 `lib/client.js` |
| 依赖 | **零** —— 只用 Node 内置（`fetch` / `fs` / `path` / `os`），**不 import 任何 WorkBuddy 脚本或包** |
| 定时 | 启动后 **45 秒**首跑，之后每 **24 小时**一轮；每轮 3 个话题（**轮转**，8 话题约 3 天走完一遍） |
| 幂等 | 每话题写**固定文件名** `<话题>.md` **覆盖**旧的 —— 注入决策只取 top-2，堆近重复会稀释相关性 |
| 写入位置 | `EGO_RUNS_DIR` → 或已存在的 `~/.workbuddy/ego-game-runs/<game>/guides` → 否则 `~/.dsh/florr-runs/<game>/guides` |
| 可观测 | `~/.dsh/dsh-florr-guides/run.log` + `status.json`（不用翻 dsh 主日志） |

```bash
bash extras/dsh/florr-guides/install.sh             # 装（幂等）
bash extras/dsh/florr-guides/install.sh --check     # 体检
bash extras/dsh/florr-guides/install.sh --uninstall # 卸
```

装两件事：① 包拷进 `~/.dsh/profiles/web/node_modules/dsh-florr-guides/`；
② 往 profile 补丁层 `cordis.patch.yml` **insert 一个 Loader 条目**（带受管标记块，可精确回滚；
并检查"别处是否已有同 id 条目" —— 重复 id 会 `duplicate loader entry id`，让 dsh 起不来）。

> ⚠️ 只做 ① 是**不生效**的（同上面侧边栏标签那条机制）。好在 `patchReload: live`，
> **新增条目热生效、不用重启 dsh**。实测：插入条目后 ~70 秒内 dsh 内即跑完首轮
> （3 个话题各命中 3 条要点、0 错误），`kb.sh florr.io guides` 能读回。

定时用 cordis 惯例：全局 `setInterval` + `timer.unref()` + `ctx.effect` 析构（卸载时清干净）。
检索走 `www.bing.com`（本沙箱实测 duckduckgo / google / brave 被墙），抽不到再回退内置 curated 源；
抽取是**确定性**的（切句 + 词元重合度打分），**不调模型** —— 离线可跑、可复现。

> **架构决议**：**不建 WorkBuddy 定时任务；运行期功能一律做成 dsh 插件** —— 目标是无 WorkBuddy 也能跑。

## 无人值守的自愈能力

长时间挂机会遇到下面这些情况，都已内置处理（`games.json` 里量好坐标即可）：

| 情况 | 处理 |
|---|---|
| **死亡** | 点 `deadRespawnAt`（绿色「继续」）**原地复活**，不刷新页面 —— 刷新会把这局的等级和花瓣清零。注意死亡页还有灰色「关闭」，它不复活，别点错 |
| **模型原地待机** | 连续 2 步 `aim` 贴在屏幕中心就强制随机改向探索（`anti_idle` 事件），**同时保留攻击键**。模型有很强的站桩倾向，实测 21 步里 21 步都想站着不动 |
| **点不动的浮层** | 同一个坐标连点 2 次无效就拉黑（`inertClicks`），后续只记 `click_skipped`。florr.io 的教程「继续」就是这种死按钮 |
| **菜单 / 掉线** | 轻量点一下「开始」重进；连续 4 次无效才整页刷新 + 重走 `entry` |
| **误开两个 daemon** | `daemon.sh` 启动前检查上一轮日志是否还在写，是则拒绝启动（提示先 `stop-daemon.sh`，或显式 `--force`） |
| **挂机整体死掉** | 上面这些都在**进程活着**的前提下生效。进程整个没了（崩溃 / 被回收 / 重启机器）由 dsh 插件 `dsh-florr-watchdog` 巡检拉起 —— 见下 |

**日志是实时的**：轨迹实时写 `daemon-<ts>.log`，可直接 `tail -f`；
原始 stdout/stderr 另存 `daemon-<ts>.log.raw`。同目录 `florr.io/daemon-<ts>.jsonl` 是结构化版本。

### 新增：`dsh-florr-watchdog` —— 进程级看门狗（自包含 · 自带定时）

上面那张表处理的全是「进程还活着」时的异常。**进程整个死掉**这一格，之前是
**WorkBuddy 的每小时自动化**在做（用 Bash + 禁用沙箱去拉起 autopilot）。
按架构决议（不建 WorkBuddy 定时任务），已搬到 dsh 侧：`extras/dsh/florr-watchdog/`。

| 项 | 值 |
|---|---|
| 形式 | 纯**服务端** cordis 插件（`export function apply(ctx, config)`），无 `lib/client.js` |
| 依赖 | **零** —— 只用 Node 内置（`child_process` / `fs` / `os` / `path`） |
| 定时 | 启动后 **60 秒**首检，之后每 **5 分钟** |
| 拉起条件 | **两个 pid 都死** 且 最新 `daemon-*.log` **>420s 没动** 且 无 `STOP` |
| 拉起方式 | `spawn(..., { detached: true })` + `unref()`，脱离 dsh 进程组 |
| 防抖 | 两次拉起之间至少 **600s**；参数与正常跑一致（含 `--loadout on`） |

**判活必须容忍过期的 pid 文件**：`autopilot.pid` 经常是旧值（实测 pid 文件写着 96303，
而真正在跑的是 28095），所以判活是「**任一 pid 存活 或 最新日志还新鲜** → 健康」。
只有两者都不成立才拉起 —— 否则会和 `autopilot.sh` 自己的「单轮卡死」处理**抢**，
变成两个 autopilot 驱动同一个浏览器页（真实踩过：四个孤儿 daemon 互踩到视口塌缩）。

**凭据要显式注入**：dsh 通常由 launchd 拉起，其 `EnvironmentVariables` 只有 `HOME`/`PATH`，
**不含** `LOCAL_API_KEY`；而 `autopilot.sh` 没有 key 会直接 `exit 2`。
所以插件按 `config.env` → `process.env` → **`~/.zshrc`**（本项目既有约定）→ `envFile` 的顺序找，
找不到就**拒绝拉起并告警**（绝不制造"每 5 分钟起来即崩"的循环）。

## 成果统计

挂机会自动记账，不需要额外开关，数据落在 `~/.workbuddy/ego-game-runs/stats.json`（跨轮累计）。

```bash
stats.sh                       # 打印战绩
stats.sh florr.io --html r.html  # 另出一份 HTML 报表
```

统计分两类，可信度不同，报告里分开呈现：

- **硬指标**（引擎自数，准确）：挂机时长、决策步数、死亡、复活、整页重来、在游戏内的步数占比。
- **画面指标**（视觉模型回报，可能缺）：等级、死因。只声明在 `games.json` 的 `stats.fields` 里，
  模型看不清必须填 null —— **宁缺勿错**，编出来的数字会污染统计。

要统计新游戏的战绩，只在 `games.json` 里加 `stats.fields` 即可，不用改代码。

已实测：`florr.io` —— 单会话下**秒进游戏**，可移动、可攻击，Guest #6608 达到 2 级。

## 知识体系：实战战果 + 避坑记忆 + 外部攻略

挂机不只是"打"，还会**记住打的结果**，再把结论用回下一局。

`games.json` 里的 `policy` 是手写的静态策略，对所有局面说同样的话 —— 它不知道你现在几级、
能撑多久、在哪个等级段最容易被谁打死。而这些恰恰是"该换打法了"的信号。

所以每死一条命自动记一条（等级区间 / 存活时长 / 死因），每次升级记一条（升到几级花了多久），
跑满时间没死的那条命也记一笔（否则经验库只剩负面样本，策略会越学越怂）。

**还有一层"避坑记忆"（`mistakes.jsonl`）**：上面那套只记**战果**，记不住"我试过什么、没成"，
于是每一轮都重新踩同样的坑。它单独记三类：**点不动的界面位置**（死按钮 / 挡不住的浮层）、
**误判而重开**（尤其把 loading 当 menu，对着还没画出来的按钮连点）、**原地不动被强制改向**。
这些聚合成"**别再做 X**"注进每步决策；开局的死点还会预置进 `inertClicks`，**下一轮不再重试**。
死点做距离聚类（避免同一按钮刷出一长串），且只取最近 30 天（游戏改版后旧死点可能已能点）。

```bash
kb.sh florr.io                 # 总览：战绩 + 结论 + 避坑记忆 + 攻略清单
kb.sh florr.io lessons         # 只看战果结论
kb.sh florr.io mistakes        # 只看"踩过哪些坑、提炼出哪些别再犯"
kb.sh florr.io block           # 打印**实际注入提示词**的那段（排障必看）
kb.sh florr.io add-guide "标题" 文件.md "来源URL"
kb.sh florr.io note "人工纠正一句话"
```

聚合出三类结论注入每步决策：**死之前能撑多久**（可突破的那条线）、**按等级段的死因**、
**升级速度基线**（明显超过基线就说明当前打法效率低，该换区域或换目标）。

外部攻略只作**补充**，注入时会明确告诉模型"冲突时以你自己的实测为准" ——
攻略是给人类写的，写着"远离蚂蚁"，但没说**你**在几级、用什么花瓣时最危险。

三个踩过的点：**存活时长有两种口径**（活到收尾的命是被超时截断的，混在一起算会把中位数拉高，
实测 120s 被拉到 240s，所以优先用"只看死掉的命"那个口径）；**样本不足 3 条命就不下任何结论**；
**死亡时长原来算的是"距本轮运行起点"**，一局多死时第 2 条起全部虚高，已改为每条命独立计时。

```bash
node skills/ego-game-daemon/scripts/test-knowledge.mjs   # 49 项，纯 Node，不需要浏览器
```

## 策略状态机：知道基线 ≠ 会改打法

知识层只是把结论**告诉**模型，但实测里模型会照着同一种打法打到底，哪怕已经明显停滞。
所以加了一层显式、可观测的**策略状态机**：检测到停滞或频繁死亡 → 切模式 → 用**具体到动作**的
指令覆盖默认行为。四个模式：

| 模式 | 触发 | 指令要点 |
|---|---|---|
| `rebuild` 刚复活重建 | 本条命 < 25 秒 | 先站起来，别刷怪；朝人少的方向走、捡掉落 |
| `cautious` 保守求生 | 10 分钟内死 ≥ 2 次 | 只打落单且不高于自己的；两只以上立刻后撤；半血撤离 |
| `explore` 换区域探索 | 超过"升级速度基线 × 1.6"没升级 | 朝同一个方向长距离移动，别停下磨同一片 |
| `farm` 正常刷怪 | 以上都不满足 | 主动出击，别原地待机 |

三条设计约束：判定优先级是**安全 > 效率**（刚复活硬冲只会连死）；
**必须有滞回**（最短驻留 90 秒），否则会出现 `explore→farm→explore` 每步都在抖、指令互相打架；
指令里要带上**这个玩家自己的头号死因**（"看到「工蚁」（你的头号死因）直接绕开"），
否则跟通用攻略没区别。

策略块注入在提示词**最末尾**（注意力最强），并写明"冲突时按这里的来"——
不然它会跟上面一大段通用策略并列，模型还是按通用的走。

策略本身也从经验里学：按打法分桶统计存活中位数与平均升级数，样本 < 3 条不给结论，
差距不显著（< 15%）时故意不说话，避免误导。

自测：`node skills/ego-game-daemon/scripts/test-strategy.mjs`（45 项）。
真机验证：5 分钟一轮里第 0 步即发出 `strategy_change -> rebuild（刚复活 0 秒，还很脆）`，
收尾 summary 记录 `strategyModes: ["rebuild","farm"]`。

## 换装：**选哪 5 张上场**交给它，**合成**留给玩家

职责边界是明确划开的：

| 事情 | 谁决定 | 为什么 |
|---|---|---|
| **合成**（消耗 5 张同名卡赌成功率） | **玩家** | 要花材料、要赌概率，这是玩家的取舍；`craft` 只负责打开面板看看 |
| **哪 5 张上场** | **自动驾驶** | 有明确规则可依（保命卡硬约束 + 稀有度），判断错了当场能改回来 |

| 命令 | 作用 |
|---|---|
| `ui.sh <game> loadout` | **预演**：认卡 + 算方案，**一格都不动**（放权之前先看几轮） |
| `ui.sh <game> loadout apply` | 真换：只换"确实更强"的那几张 |

后台挂机默认 **off**（`daemon.sh <game> --loadout on` 才开），开了之后还有两个保护：
**只在刚复活时做**（要开面板站着不动认卡，挑新一条命刚开始、附近怪最少的时候），
**一轮最多动 3 个槽位**。

决策规则：① 至少留 1 张治疗/防御（唯一硬约束，全输出会被高爆发怪秒杀）；
② 其余按稀有度从高到低填；③ 功能卡最多 1 张（候选不够时允许突破，宁可多带也不空格子）；
④ **只有严格更优才换**——同稀有度不换，除非是为了补硬约束。

### 四个"不这么写就会翻车"的点

1. **身上那张卡必须算进候选池**。第一版只看背包，结果背包里没有更好的回血卡时，
   保命卡的位置没人填，"把 1 号槽的稀有回血换成传奇输出"被算成升级——等于**亲手拆掉保命卡**。
2. **按「同名同稀有度」对齐，不是按下标对齐**。玩家摆的顺序和计划的顺序不同，
   按下标比会把它误报成"卡变了"，于是每轮都白拖动一遍。
3. **认不出就不动**。识别靠 VLM，一定会出错；拖错代价不对称（少换一张无所谓，
   拿普通卡把好卡顶掉是反方向的）。所以原卡名字读不出、或稀有度读不出的，一律跳过。
4. **模型说的"这格是空的"默认不信**。真机实测模型把 4 个「基本」全看成空格子
   （于是计划变成"往空格里放玫瑰"）。修法两层：提示词里点明「基本」是最常见的花瓣、
   并把实测的中文名→英文名对照表喂给它（改完槽位识别从 1/5 变成 5/5）；
   同时默认把"空"当成"认不出"处理，只有显式开关才真的填空位。

自测：`node skills/ego-game-daemon/scripts/test-loadout.mjs`（100 项）。
其中最后两节是**端到端**的：自己按像素画一张真 PNG 当截图，把浏览器和 VLM 全换成假的，
验证"拖的确实是该拖的那一格"以及"该不拖的时候一次都不拖"——上面第 1、4 点都是这两节先发现的。

## 进阶 UI 操作：天赋树 / 卡组 / 合成

打架之外还有几件"值钱但不属于打怪流程"的事，做成了独立命令，随时可单跑：

| 命令 | 作用 |
|---|---|
| `ui.sh <game> talents` | 打开天赋树 → 把可用天赋点分配掉 → 关掉（daemon 默认每 5 分钟自动跑一次） |
| `ui.sh <game> backpack` | 打开背包，列出识别到的花瓣格子（卡组编辑用） |
| `ui.sh <game> loadout` | 换装预演：认卡 + 算方案，一格都不动 |
| `ui.sh <game> loadout apply` | 换装：只换"确实更强"的那几张（合成永远归玩家） |
| `ui.sh <game> equip '[[0,0],[1,1]]'` | 手工指定：背包第 0 格拖到卡组 1 号槽 |
| `ui.sh <game> craft` | 打开合成面板（不替你花材料） |
| `ui.sh <game> uimap` | 打印注册表里的画布 UI 坐标 |

### 为什么这些功能要专门做像素分析

画布游戏（florr.io 这类）的 UI 全画在 canvas 上，**抓不到 DOM**。
之前唯一的办法是让 VLM 看整屏报坐标，实测误差常几十像素、经常点空。
现在 `pixels.mjs` 用 Node 自带的 `zlib` 把截图解开、按颜色找连通块，
坐标是算出来的；VLM 只留着做它擅长的**认字**（而且要把小字裁出来放大 4 倍再问，
否则模型直接答 `null`）。

### 一个必须知道的坑：天赋节点是"开关"

实测：单击天赋节点完全没反应；**长按已分配的节点会把它取消掉**（点数 1→2→1 来回横跳）。
所以"闭眼长按每个能点的节点"会把已经加好的天赋**撤销掉**——第一版就是这么写的，
日志显示连着"分配 +1"了 11 次，实际净效果是 0。

现在的做法是每按一次都重新读一次「N 天赋点」，用数字变化判断这次按了什么：
下降=分配成功；**上升=按到了已分配的节点，立刻再长按一次装回去**；不变=换下一个。
读不到点数就放弃（**绝不能当 0**，否则会开始撤销）；没有 VLM key 时整个功能跳过。

"装回去"这一步是**按完再读一次点数确认**的，不是按一次就算数——万一那一次长按丢了，
玩家的天赋就永久少一个。最多重试 3 次，还回不去就停手并如实上报，不做更多可能破坏的操作。

这个判断逻辑单独抽成了纯函数 `judgeTalentPress(prev, next)`（在 `talents.mjs` 里），
就是为了能脱离浏览器做单元测试——判错的后果是弄丢玩家已加的天赋，所以不能只靠现场试。

自测：`node skills/ego-game-daemon/scripts/test-talents.mjs`（124 项，不需要浏览器）。

## 提高大模型使用率：**像素提议 + 模型复核**（+ 自愈链的整帧诊断）

需求是"增加大模型的使用率以增加鲁棒性"。**加在哪里比加多少重要**：主循环本来就每步调一次模型，
而且实测 **14.4s/步的节奏是被模型延迟撑出来的**（`--interval` 默认 1200ms 根本不是瓶颈）——
往高频路径再加只会更慢。所以模型被加在**低频、高影响、原本纯像素**的点上：

| 打在哪 | 频率 | 原本的风险 |
|---|---|---|
| **天赋分配**（按压前 / 按压后 / 开局点数多读投票） | 4~7 次/轮 | 按错一次 = **撤销**玩家已加的天赋 |
| **装备换装**（面板判据冲突 / 认不出的槽位换大框补认） | 1~2 次/轮 | 拖错就**顶掉玩家的好卡**（不可回滚） |

### 一条铁律：**复核不到 ≠ 模型反对**

模型超时 / 回垃圾 JSON → 一律 `null` → **退回像素结论**。绝不把"没问到答案"当成"模型否决"，
否则模型一抖动，天赋那格就从"可点"变成"永不点"，而日志里一个错都看不到。
配套四条保险：① 决定永远是**纯函数**（模型只回答是/否）；② 所有模型封装失败**一律 `null`、绝不抛**；
③ 冲突时**以模型为准**（这才是"提高使用率"的语义）；④ **预算封顶**（天赋 4 次、装备补认 3 次）。

账会写进 `reason`：`｜模型复核 N 次（推翻像素 M 次）`。

### 自愈链上的第二层：**只记证据，不改变行为**

自愈链最贵的动作是**整页重载**（直接作废这一轮），而重载前后只有像素判据和自己的屏幕分类。
现在每次「跑偏 / 重载前 / 等级跳级被拒」都会让模型看一眼**整帧**并记一条 `frame_diag`：

```json
{"event":"frame_diag","i":128,"why":"level_up_rejected","kind":"other","used":3,"budget":8}
```

`kind: "other"` 就是"跑偏到别的网页"的直接证据（这一条以前只能靠推测）。
**这一层刻意不参与任何分支** —— 它答得再离谱也不会改变 bot 的行为，只把"只有结论"的日志补成证据。
预算 `diagBudget`（默认 8，设 0 关闭）。页面冻结（`page_hung`）时**故意不诊断**：那时模型也调不通，只会白等一个超时。

自测：`node skills/ego-game-daemon/scripts/test-review.mjs`（70 项，不需要浏览器、不需要真模型）。

## 关键约束：同站点只留一个会话

io 类游戏（florr.io 等）服务端**每个客户端只允许一条活跃会话**。
如果浏览器里同时开着多个同站点标签页，新连接会**永远卡在「连接中……」**，
表现得像服务器挂了，实际是自己在跟自己抢。

`ego-browser-core` 的 `dedupeOriginSessions()` 已自动清理 agent 遗留的多余会话，
只保留当前一个，并且**不碰用户自己手开的标签页**（只上报）。

如果你接手后仍然遇到一直连不上，先按这个排查，不要去改连接超时：

```js
// 数一数浏览器里到底有几个同站点的标签页
const r = await task.cdp("Target.getTargets");
console.log(r.targetInfos.filter(t => t.type === "page").map(t => t.url));
```

## 使用示例

- 帮我玩 florr.io
- 打开 https://florr.io 并自动玩，升到 5 级再停
- 给一个新游戏加上自动游玩支持

## 安全边界

ego lite 使用的是**用户已登录的真实浏览器环境**。本专家默认只玩游客 / 免登录模式，
不代替用户登录、充值、购买、发消息或改动账号设置；确需时会先征求用户同意。

自动游玩必须设置硬性停止条件（用户叫停 / 达成目标 / 到达时间或轮次上限）。

## 头像

头像已自动生成在 `avatars/expert.png`（512×512，468KB）。如需替换：
格式 PNG（推荐）或 JPG，尺寸 512×512 px，单张不超过 500KB。

## 部署与运维文档（并入）

`docs/dsh-deploy/` 是**原先独立的部署文档线**（仓库 `dsh-nuro-control`，GitHub 上为 `auto-florr`）
**整体并入**本专家包的结果 —— dsh 侧的部署、配置、排障知识都在这里，内部相对路径保持原样、链接继续有效。

| 文件 | 内容 |
|---|---|
| `docs/dsh-deploy/README.md` | 部署存档总览：策略决议、架构分层、关键实测事实 |
| `docs/dsh-deploy/docs/DEPLOY.md` | **从 0 部署指南**（前置 / 装 dsh / 配模型端点 / 部署 VLM / 装插件 / 授权 / 端到端验证 / 崩溃重建） |
| `docs/dsh-deploy/docs/PLUGINS.md` | dsh 插件清单与说明（含本包新增的两个自建插件） |
| `docs/dsh-deploy/dsh-nuro-computer-control-plan.md` | 完整方案：可行性、风险、实测修正 |
| `docs/dsh-deploy/dsh-interface-spec.md` | dsh 插件接口规范 |
| `docs/dsh-deploy/florr-loading-tls-diagnosis.md` | 一次「卡 loading」的 TLS 排障记录 |
| `docs/dsh-deploy/config/` `scripts/` | 指南里引用的配置样例与运维脚本（含经 `api.github.com` 推送的脚本） |

> 这些文档描述的是**本机 dsh 部署**（端点、网关 token、Tailscale 主机名等），
> 是运维参考，不是使用本文专家包的前置条件。

## 安装

将专家包目录放到专家目录下：

```
/Users/claw/.workbuddy/plugins/marketplaces/my-experts/plugins/web-game-autoplay/
```

然后在 `expert-manager` skill 的 `scripts/` 目录下运行注册 / 打包脚本
（脚本不在本仓库内，随 `expert-manager` 一起分发）：

```bash
python3 <expert-manager>/scripts/register_expert.py <expert-dir>
```

## 打包分享

```bash
python3 <expert-manager>/scripts/package_expert.py <expert-dir> [output-dir]
```

打包结果是 **118 个文件** / 约 **1.42 MB** 的 zip，解包后顶层目录为 `web-game-autoplay/`。
其中 7 份提示词（6 个 `SKILL.md` + `agents/web-game-autoplay.md`）一并在包内，不依赖外部文件。
