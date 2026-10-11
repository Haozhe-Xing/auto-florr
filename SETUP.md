# florr-autoplay 配置指南（凭仓库地址自主部署）

> 本仓库是一个 dsh 能力存档。`florr-autoplay` 是其中的 **florr.io 无人值守挂机自动驾驶**技能
> （RSI 强化学习 + 策略状态机 + 卡组自动管理 + betterflorr 识别兜底）。
> 本文件让**另一个 agent 仅凭本仓库地址**就能把它装起来、配起来、跑起来。
>
> 同仓库另有 `dsh-nuro-control`（电脑自主控制）能力；本指南只讲 `florr-autoplay`，两者互不依赖。

---

## 0. 一句话安装（最可靠路径）

```bash
git clone <本仓库地址> auto-florr && cd auto-florr
bash florr-autoplay/install.sh        # 把预装配技能装进 ~/.dsh/skills/florr-autoplay/
```

`florr-autoplay/` 是**已经装配好、相对自身定位、可直接运行**的技能（含 RSI 改动），
`install.sh` 幂等，只复制 `SKILL.md / references / scripts / vendor` 四个目录。
装完即可跳到 §4 运行。

> 若你想从源码重建（而非用预装配目录），可参考 `tools/publish-dsh.sh`，但它依赖仓库 `skills/`
> 处于「未装配」形态；当前仓库的 `skills/` 已经是装配后的形态，直接跑 publish 会断言失败。
> 对「只想跑起来」的 agent，用上面的 `florr-autoplay/` 即可，无需 publish。

---

## 1. 前置条件

| 依赖 | 说明 |
|---|---|
| **macOS** | OCR 用 macOS Vision；daemon 经 **ego-browser（ego lite）`nodejs`** 驱动浏览器 |
| **dsh 运行时** | 已安装，`~/.dsh/skills/` 可写 |
| **ego-browser / ego lite** | 已在 PATH，或靠 `EGO_CLI` 指向可执行文件（florr-autoplay 跑在它里面，不是 Playwright） |
| **Node.js 22+** | daemon / VLM 网关 |
| **Python 3.13+** | 自愈医生、OCR 辅助 |
| **florr.io 登录态** | 由 ego lite 的 profile 持有（首次需人工登录一次） |

---

## 2. 安装（二选一）

**A. 预装配目录（推荐，零依赖）：**
```bash
bash florr-autoplay/install.sh
```
等价于：`cp -R florr-autoplay/{SKILL.md,references,scripts,vendor} ~/.dsh/skills/florr-autoplay/`

**B. 从源码装配（仅当你改了 `skills/` 源码）：**
```bash
bash tools/publish-dsh.sh        # 需要 rsync；会把 skills/ + extras/dsh/florr-autoplay/ 装配进 ~/.dsh/skills/florr-autoplay/
```
⚠️ 当前仓库 `skills/` 已是装配形态，`tools/publish-dsh.sh` 的 core.mjs 补丁会断言失败；
改源码前先把 `skills/ego-browser-core/scripts/core.mjs` 还原成
`export const RUNS_DIR = \`${HOME}/.workbuddy/ego-game-runs\`;`，或用路径 A。

---

## 3. 配置（环境变量 / 开关）

绝大多数旋钮走环境变量或 `daemon.sh` / `autopilot.sh` 的命令行开关。
**改完盘下一轮 autopilot 自动生效**（每轮重新 import daemon.mjs），不必重启看门狗。

### 3.1 运行数据目录
| 变量 | 默认 | 说明 |
|---|---|---|
| `EGO_RUNS_DIR` | `~/.workbuddy/ego-game-runs` | 日志 / 截图 / 状态文件根。**看门狗也按此解析**，换目录看门狗会误判「挂机死了」 |

### 3.2 RSI / Bandit 旋钮（`vendor/ego-game-daemon/scripts/rl.mjs`）
| 变量 | 默认 | 说明 |
|---|---|---|
| `RL_EPS` | `0.15` | ε-greedy 探索率。**学浅 / 收益打平时 `adaptiveEps` 自动抬高**，上限 `0.5` |
| `RL_MIN_N` | `5` | Q 表进入「足够样本」的最小观测数 |
| `RL_LR` | `0.2` | TD(0) 学习率 |
| `RL_FORCE_EXPLORE_EVERY` | `15` | 每 N 步**强制探索一次**非最优臂，打破局部最优（只作用于 farm/explore 收益臂，不影响安全语义） |

### 3.3 卡组自动管理
- 开关：`--loadout on`（默认开）。
- 行为：daemon 按 `loadoutEveryMs`（默认 `240000`=240s）周期，**只在「刚复活 90s 内 + 模型判安全」时**开背包换装。
- 提醒：策略层会在 explore 进新区 / 距上次换装过久时，往提示词注入「该换卡组了」（**只提醒，不改安全语义**）。

### 3.4 常用启动开关
```bash
bash ~/.dsh/skills/florr-autoplay/scripts/daemon.sh florr.io \
  --minutes 60 --talents on --afk on --hud on --loadout on
bash ~/.dsh/skills/florr-autoplay/scripts/autopilot.sh florr.io \
  --total 999999 --round 60 --talents on --afk on --hud on --loadout on
```
`--talents` / `--afk` / `--hud` / `--loadout` 分别控制天赋、挂机、HUD 阈值、换装四个子系统。

---

## 4. 运行

```bash
# 方式 A：无人值守循环（崩了卡死自动再起，默认每轮结束跑一次自愈医生）
bash ~/.dsh/skills/florr-autoplay/scripts/autopilot.sh florr.io \
  --total 999999 --round 60 --talents on --afk on --hud on --loadout on

# 方式 B：先起看门狗，再由它拉循环（适合「放着不管」）
bash ~/.dsh/skills/florr-autoplay/scripts/florr-watchdog.sh

# 实时面板（浏览器，1.5s 自刷新）
bash ~/.dsh/skills/florr-autoplay/scripts/dashboard.sh      # → http://127.0.0.1:8787/

# 只看一句「跑到哪了 / 几级了」
bash ~/.dsh/skills/florr-autoplay/scripts/progress.sh

# 停止（放 STOP 标记，下一轮自行收尾，不暴力杀进程）
bash ~/.dsh/skills/florr-autoplay/scripts/stop-daemon.sh

# 自愈医生（每轮自动体检，发现退化会会诊自愈）
bash ~/.dsh/skills/florr-autoplay/scripts/doctor.sh status
```

> `daemon.sh` 一次只跑一轮、到点就停；**无人值守一律用 `autopilot.sh` 或 `florr-watchdog.sh`**。

---

## 5. 硬约束（必须遵守，否则互踩 / 误判 / 丢登录态）

1. **同站点只留一个会话**：不要同时开两个 florr（两个浏览器抢同一个 profile 会互踩、cookie 互相覆盖）。
2. **只跑 rsi 和 betterflorr 两条通道**：不要引入别的挂机 / 浏览器实例。
3. **识别故障 → 用 betterflorr 直接读游戏数据**：不要手改 `games.json` 坐标去「修」定位（定位是模型驱动的）。
4. **不要用 WorkBuddy 定时任务**：全部调度交给 dsh 架构（watchdog / autopilot）。
5. **不要把「没复核到」当成「模型反对」**：VLM 决策链是「像素提议 + 模型复核」，复核没覆盖到候选只代表模型没看到，不代表反对。
6. **不要替玩家做合成决策**：合成要花材料、赌成功率，是玩家的取舍。

---

## 6. 验证

```bash
# 离线回归闸门（纯逻辑/像素，不依赖浏览器）
bash ~/.dsh/skills/florr-autoplay/vendor/ego-game-daemon/scripts/regress-gate.sh

# 真浏览器端到端冒烟（实机开局，断言认得出局内 HUD）
~/.local/bin/ego-browser nodejs < extras/dsh/florr-autoplay/tests/smoke-egolite.mjs
```

> 📌 回归闸门里**图片类用例**依赖 `vendor/**/fixtures/` 参考截图。本仓库为控体积**未打包 fixtures**
> （运行时也不需要）；若要跑全套图片测试，从一次实机运行里把对应截图回填到 `fixtures/` 即可。
> 代码逻辑类用例不依赖 fixtures，可独立跑绿。

---

## 7. 架构速览

四层监督链（每层只做一件事，崩了有人接）：

```
florr-watchdog.sh         进程级看门狗：扫 EGO_RUNS_DIR，挂了/卡死自动重启
   └─ autopilot.sh --total 999999 --round 60   无人值守循环，~每 60 分钟一轮
        └─ daemon.sh → ego-browser nodejs < tmp.mjs   单轮主循环
             └─ vendor/ego-game-daemon/scripts/daemon.mjs   全部智能
                  ├─ rl.mjs        RSI/Bandit（ε-greedy + TD(0)，adaptiveEps + 周期强制探索）
                  ├─ strategy.mjs  策略状态机（farm/explore/cautious/rebuild，安全>效率，卡组提醒）
                  └─ loadout.mjs   卡组自动管理
```

设计细节见 `ARCHITECTURE.md`（若仓库未带，参考 `docs/dsh-deploy/` 与 `extras/dsh/florr-autoplay/`）。

---

## 8. 常见问题

**Q：改了 vendor/ 下的代码，要重启什么？**
A：不用重启 watchdog。autopilot 每轮起全新 node 进程重新 import，改盘即下一轮生效。

**Q：怎么判断还在不在跑？**
A：看 `EGO_RUNS_DIR` 下 daemon 日志的 mtime（`progress.sh` 已替你判了）。**不要用 `ps` / `kill -0`**（沙箱 `ps` 被禁用）。

**Q：换装一次都没做，正常吗？**
A：正常。换装只在刚复活 90s 内 + 模型判安全时才做，平时不碰背包。
