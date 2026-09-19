# dsh-florr-watchdog

**dsh（DeepSeek Harness）插件**：挂机的**进程级看门狗** —— 只在「整个挂机真的死了」的时候把它拉起来。

## 为什么需要它（它补的是哪个洞）

dsh 侧原本**没有任何进程级守护**，三块各管一段，都不管"拉起来"：

| 组件 | 管什么 | 不管什么 |
|---|---|---|
| `florr-doctor`（dsh skill） | 每轮**体检 / 会诊行为退化** | **不管进程**——进程都死了它自己也不会跑 |
| `dsh-self-heal.sh`（launchd，每 60s） | **dsh 本体**活着 | 不管 florr |
| `florr-autoplay`（dsh skill） | 手动启停挂机 | 没有 watchdog 角色 |

**之前这一步是 WorkBuddy 的每小时自动化在做**（用 Bash + 禁用沙箱去拉起 autopilot）。
按用户决议 —— 「运行期功能一律写成 dsh 插件、项目要能脱离 WorkBuddy 运行」——
这块搬到 dsh 侧，WorkBuddy 那条已停掉。

## 判活口径（关键：能容忍过期的 pid 文件）

pid 文件常常是**旧的或错的**（`autopilot.sh` 会重写，但任一步崩了就可能留旧值），所以判活看三个信号：

```
STOP 标记存在                                  → 不拉起（这是用户主动停的）
autopilot.pid 或 daemon.pid 任一 kill -0 存活   → 健康
或 最新 daemon-*.log 在 staleSec 内被改写        → 健康（日志才是实况）
两者都不满足（两个 pid 都死 且 日志超期）        → 拉起
```

先看冷却：距上次拉起不足 `cooldownSec` 就**不动**（防抖动/防雪崩）。

**为什么"任一 pid 活着就绝不拉起"**：`autopilot.sh` 自己会处理"单轮卡死"（看日志判 `end`/240s 停滞就换新一轮）。
如果看门狗也去拉，就会出现**两个 autopilot 抢同一个浏览器页**——这正是之前真实踩过的
"多实例互踩"事故（四个孤儿 daemon 驱动同一页 → 面板互相开关、拖拽坐标乱飞、渲染器过载到视口塌缩）。
看门狗只处理"整体死亡"这一种情况，绝不与 autopilot 的卡死处理重叠。

## 它怎么跑

| 项 | 默认 |
|---|---|
| 首次巡检 | dsh 起来后 **60 秒** |
| 之后 | 每 **5 分钟** |
| 判定"日志超期" | 最新 `daemon-*.log` **420 秒**没动 |
| 拉起冷却 | **600 秒**（两次拉起之间） |
| 拉起时给的时长 | `--total 1440`（全天） |
| 拉起时附带参数 | `--round 60 --talents on --afk on --hud on --loadout on` |

> ⚠️ `extraArgs` 必须和正常跑的配置**一致**。漏掉 `--loadout on` 会让 bot 静默降级成
> "永远不换更高稀有度花瓣"——这正是用户报过的 bug 的成因之一。默认值已含。

定时用 cordis 惯例：全局 `setInterval` + `timer.unref()` + `ctx.effect` 析构（卸载时清干净）。
拉起用 `spawn(..., { detached: true })` + `unref()` —— **脱离 dsh 的进程组**，dsh 重启/退出都不带走它。

## 装 / 体检 / 卸

```bash
bash install.sh              # 安装（幂等；已装的先备份再覆盖）
bash install.sh --check      # 只体检
bash install.sh --uninstall  # 卸载（摘条目 + 包挪到 .bak-<时间戳>）
```

安装做两件事，**两件都要**：

1. 把包拷到 `~/.dsh/profiles/web/node_modules/dsh-florr-watchdog/`；
2. 在 `~/.dsh/profiles/web/cordis.patch.yml` 末尾插入 Loader 条目（带受管标记块，可精确回滚）。

> ⚠️ **只做第 1 步是不生效的。** dsh-web 的 `@deepseek-ai/dsh-client-modules` 只扫描
> **「已启用的 Loader 条目」**；包躺在 `node_modules` 里永远不会被加载。

**dsh 不需要重启**：profile 是 `patchReload: live`，**新增/删除条目**数秒内热生效。
（但**改已有条目的 `config` 值不会重新初始化插件** —— 要改配置得先删条目再重新 insert。）

> 🔻 **卸载不会杀掉正在跑的挂机进程。** 看门狗只是"没人活着才拉起"，摘掉它不影响已有进程。

## 验证

状态与日志写在自己目录里，**不用翻 dsh 主日志**：

```bash
cat  ~/.dsh/dsh-florr-watchdog/status.json   # 最近一次巡检：结果 / 日志年龄 / pid / 拉起记录
tail -n 40 ~/.dsh/dsh-florr-watchdog/run.log # ASCII 标记，可直接 grep
```

期望看到类似：

```
2026-09-19T… [dsh-florr-watchdog] active game=florr.io every=5m stale=420s
2026-09-19T… check trigger=boot -> healthy (pid alive (autopilot=28095:true, daemon=28247:true))
2026-09-19T… check trigger=interval -> healthy (log fresh (37s))
2026-09-19T… check trigger=interval -> unhealthy (logAge=618s) -> LAUNCHED pid=…
```

本插件是**纯服务端**插件（无 `lib/client.js`），不会出现在 `__DSH_BOOT__` 的 client 列表里 ——
判据以 `run.log` 出现 `check trigger=…` 为准。

## 停 / 启挂机（与看门狗配合）

```bash
touch  <runs>/STOP     # 停：看门狗看到 STOP 就不拉起了（现有进程请自行 kill）
rm -f  <runs>/STOP     # 启：看门狗下一轮（≤5 分钟）自动拉起，或手动跑 autopilot.sh
```

`<runs>` 默认为 `~/.workbuddy/ego-game-runs`（见下）。

## 运行目录与脚本解析

**运行目录**按顺序取第一个命中者：

1. 显式配置的 `runsDir`；
2. 环境变量 `EGO_RUNS_DIR`；
3. `~/.workbuddy/ego-game-runs` —— **如果它已存在**（bot 当前实际在读写的目录）；
4. 否则 `~/.dsh/florr-runs`。

**拉起哪个 autopilot**：先找 `~/.dsh/skills/florr-autoplay/scripts/autopilot.sh`，
再退回 `~/.workbuddy/skills/ego-game-daemon/scripts/autopilot.sh`。

> 这两条只是**数据/脚本路径**，不构成"依赖 WorkBuddy 运行"——WorkBuddy 进程不在也不影响。
> 等 bot 本体也搬到 dsh 侧后，把第 3 条去掉、或显式配置即可。

## 配置

默认值都在 `lib/index.js` 的 `DEFAULTS`。要改就在 profile 补丁条目里加 `config:`：

```yaml
- insert:
    - id: florr-watchdog
      name: dsh-florr-watchdog
      config:
        intervalMinutes: 5
        staleSec: 420
        cooldownSec: 600
        initialDelaySec: 60
        totalMinutes: 1440
        # runsDir: /abs/path/to/ego-game-runs
        # autopilotScript: /abs/path/to/autopilot.sh
```

改完记得**移除再重新 insert 该条目**（新增/删除是热的，改 config 值对已挂载插件无效）。

## 依赖

无第三方依赖。只用 Node 内置（`child_process` / `fs` / `os` / `path`）。要求 Node ≥ 18。

## 已知边界

- **不检测"半死不活"**：如果 autopilot 进程活着但完全不干活，本插件不管（那是 `florr-doctor` 的活）。
- **不保证 VLM 凭据**：拉起时继承 dsh 进程的 `process.env`。若 dsh 是被 launchd 拉起、环境里没有
  网关 key，重启出来的 bot 可能起不来 —— 这种部署请把 key 写进 profile 的环境或配置。
- 任何一步失败都记日志跳过、不抛错 —— 看门狗绝不能把 dsh 拖崩。
