# AutoPlay × Minecraft 项目交接说明

> 更新时间：2026-12-26 11:50（GMT+8）
> 适用对象：接手开发 / 运维 / 继续评测的人
> 一句话定位：macOS 原生 AutoPlay 应用，内含**零桌面占用的 Minecraft 后台自动玩闭环**（本地离线服 + Mineflayer 协议 bot + 攻略官自动刷新 + 每轮统计），另附 Lumine2 本地 VLM 评测博客。

---

## 1. 当前状态快照

| 项目 | 状态 |
|---|---|
| 安装版 `/Applications/AutoPlay.app` | 已重建，与源码 / 运行目录三层一致 |
| Web UI 服务 `127.0.0.1:8791` | 运行中（待机），`mcLoop=False`，未启动后台循环 |
| MC 本地离线服 `127.0.0.1:25565` | 运行中（Java 26.1，离线模式，进程组由 `mc_server.py` 管理） |
| Lumine2 推理服务 `127.0.0.1:8909` | 运行中 |
| Ollama `127.0.0.1:11434` | 运行中（`gemma4:latest` 为降级模型） |
| 最近有效轮次 | 第 513 轮，2026-12-25 03:59:58；此后循环因推理断连停止 |
| 累计统计（恢复自 `mc-rounds.jsonl`） | 513 轮 / 1486 次脱困 / 2742.67 格位移 / 退出码全 0 |
| 单测与 QA 冒烟 | 85/85 OK；QA 冒烟 19 PASS / 0 FAIL / 0 WARN |
| GitHub | `alexjingwen/auto-florr`（private）`main` 分支已同步，最新提交 `f6e2eb8d`（远端） |

> **注意**：`:8791` 服务重启后，`/api/state` 的 `mcStats.escapes/travel` 表示「上一轮」故为 0；累计值在 `mcStats.totalEscapes` / `mcStats.totalTravel`，由 `mc_stats.load()` 从 JSONL 正确恢复，不是丢数据。

---

## 2. 三层目录与操作入口

| 层 | 路径 | 说明 |
|---|---|---|
| 源码（唯一事实来源） | `/Users/claw/WorkBuddy/2026-09-13-15-36-12/team-game-lab` | git 仓库根目录即其父目录 `2026-09-13-15-36-12` |
| 运行目录 | `~/.dsh/team-game/app` | 实际执行的服务从这里加载代码；改完源码必须同步 |
| 安装版 | `/Applications/AutoPlay.app/Contents/Resources` | Swift `NSWindow + WKWebView` 原生壳，零 Chrome 依赖 |

**关键坑**：`desktop_play.py` 启动 `mc_controller.py` / `mc_bridge.js` 时优先加载 `.app` 里的副本，只同步运行目录会导致新代码不生效。改完代码请三步走：

```bash
SRC=/Users/claw/WorkBuddy/2026-09-13-15-36-12/team-game-lab
DST=~/.dsh/team-game/app
for f in mc_guide.py mc_guide_refresh.py guide_lookup.py mc_controller.py mc_bridge.js webui_server.py build_app.sh test_mc_auto.py; do cp "$SRC/$f" "$DST/$f"; done
cp "$SRC/web/"*.html "$SRC/web/"*.css "$SRC/web/"*.js "$DST/web/"
mkdir -p "$DST/guides/cache" && cp "$SRC/guides/cache/"*.md "$DST/guides/cache/"
bash "$DST/build_app.sh"            # 重建 /Applications/AutoPlay.app 并同步资源
```

启动服务（后台常驻）：

```bash
unset PYTHONPATH PYTHONSTARTUP
/Users/claw/.workbuddy/binaries/python/versions/3.13.12/bin/python3 -S ~/.dsh/team-game/app/webui_server.py
```

常用 API（前端与自动化统一入口）：

| 接口 | 用途 |
|---|---|
| `GET /api/state` | 全局状态、日志、`mcLoop`、`mcStats`、`mcGuide`、`mcServer` |
| `POST /api/play {"mode":"mc","steps":20}` | 启动 MC 后台循环（每轮 20 步，默认无限循环） |
| `POST /api/stop` | 停止当前循环 |
| `POST /api/mc/server {"action":"start\|stop"}` | 启停本地 26.1 离线服 |
| `GET /api/mc/stats?limit=20` | 累计统计 + 最近 N 轮明细 |
| `GET /api/mc/guides` | 当前攻略知识库、策略规则、最近刷新报告 |
| `POST /api/mc/guides/refresh {"force":true}` | 手动触发攻略官联网刷新（每轮异常且过 15 分钟冷却时也会自动触发） |

**GitHub 推送**：本机代理拦截 `github.com:443` 的 CONNECT，`git push` 不可用；`api.github.com` 放通。一律走 Git Data API：

```bash
cd /Users/claw/WorkBuddy/2026-09-13-15-36-12
/Users/claw/.workbuddy/binaries/python/versions/3.13.12/bin/python3 -S \
  tools/push-via-api.py --sync-tree --message "说明"
```

PAT 在 `~/.git-credentials`（权限 600，仅内存使用）。详见桌面《GitHub更新指南.md》。

---

## 3. 架构与文件职责

```text
[Swift 原生壳 mac_launcher.swift]  ── WKWebView ──>  [webui_server.py :8791]
        │ 原生浮窗 / JS 桥接                              │  /api/*
        └──────────────────────────────────────────────┘
                                                          │
        ┌─────────────────────────┬───────────────────────┴──────────────────┐
        │ 网页/棋盘/网页FPS 链路    │ MC 后台链路（零窗口、零键鼠）               │
        │ autoplay.py             │ desktop_play.py -> mc_controller.py       │
        │ console_app.py（底座）   │   └─ stdin JSON -> mc_bridge.js (Node)    │
        │ models.py（模型库）      │        └─ Mineflayer + pathfinder@2.4.5   │
        └─────────────────────────┘        └─ TCP -> server-26.1 :25565       │
                                                  │
             攻略官闭环：mc_guide_refresh.py + guide_lookup.py
             └─ 诊断 mc-rounds.jsonl → 联网查攻略 → guides/*.md → mc_guide_policy.json
                → 热生效于 mc_controller.py 与 mc_bridge.js
```

| 文件 | 职责 |
|---|---|
| `mac_launcher.swift` | 原生主窗口、可拖动置顶浮窗、关窗时 POST `/api/shutdown` 回收进程组 |
| `webui_server.py` | Web UI 后端；命令构造复用 `console_app` 纯函数；MC 循环、统计落盘、异常自动触发攻略刷新、关闭时 `shutdown_cleanup()` |
| `web/index.html` / `style.css` / `app.js` | 深色控制台；MC banner（本地服启停、轮次/脱困/位移、攻略策略数、刷新攻略按钮） |
| `console_app.py` | 逻辑底座、CLI 自检、严格参数校验、`MC_AUTO_INSTRUCTION`、模型降级策略 |
| `desktop_play.py` | 决策循环 `decide_with_retry()`（瞬断最多重试 3 次、MLX 500 降级 Ollama gemma4）、步数/结果落盘 |
| `mc_controller.py` | 相对朝向状态示意图、净进展判据、三级脱困 `repath → jump → backoff`、启动时幂等给 pathfinder 2.4.5 打 PR #393 补丁 |
| `mc_bridge.js` | Mineflayer bridge；A* 寻路、真停并复用 goal 对象、多层向上找干燥落脚点、区块采样早停、0 候选挖穿兜底 |
| `mc_server.py` | 本地 26.1 离线服管理，复用已运行服，只回收自己启动的进程组 |
| `mc_stats.py` | 每轮追加 `mc-rounds.jsonl`，`load()` 恢复累计脱困/位移 |
| `mc_guide.py` | 按 mtime 热加载 `guides/mc_guide_policy.json`，驱动判卡阈值、脱困阶梯与 Movements 参数 |
| `mc_guide_refresh.py` + `guide_lookup.py` | 按最近 8 轮诊断症状 → 5 个子问题联网检索 → 主题词抽要点入库 → 合并 8 条可执行策略 |
| `build_app.sh` | 重建安装版的完整文件清单 |
| `test_*.py` | 85 项契约与单元测试 |
| `blog/lumine2-mc-review.html` | Lumine2 × Minecraft 评测博客（单文件，配图已内联） |

---

## 4. 数据与资产位置

| 路径 | 内容 |
|---|---|
| `~/.dsh/team-game/app/mc-rounds.jsonl` | 每轮统计：`ts / round / steps / parseOk / commandsSent / escapes / travel / rc` |
| `~/.dsh/team-game/app/runs/local-minecraft-26-4-*` | 每轮 `steps.jsonl`（决策明细与命令）+ `frame-*.png`（朝向对齐状态示意图，非真实 3D 截图） |
| `~/.dsh/team-game/app/guides/*.md` | 攻略知识库（ASCII 文件名，便于 API 推送） |
| `~/.dsh/team-game/app/guides/cache/mc-pathfinder-pr393.md` | 联网抓取的 PATHFINDER.md 要点缓存与出处 URL |
| `~/.dsh/team-game/app/guides/mc_guide_policy.json` | 可执行策略，当前 8 条：`escapeRepath / movements / navigator / progressAnchor / escapeLadder / pathfinderPatch / noBlindJump / giveUpAfter` |
| `~/.dsh/team-game/app/guides/refresh-report.json` | 最近一次自动刷新报告（时间、诊断、命中分数、策略名） |
| `~/.dsh/team-game/minecraft/server-26.1/` | 本地离线服与 `logs/latest.log` |
| `~/.dsh/team-game/minecraft/mineflayer-bridge/node_modules/` | `mineflayer` + `mineflayer-pathfinder@2.4.5`（已打 PR #393 对角跳补丁） |
| `~/.dsh/team-game/lumine2/` | Lumine2 权重、`act_server.py :8909`、`tools.json`、`runs/` 独立测试记录 |

---

## 5. MC 效果复盘与攻略闭环

### 5.1 513 轮实测数据

| 轮次区间 | 平均位移 | 平均脱困 | 零位移轮数 | 关键变化 |
|---|---:|---:|---:|---|
| 1–200 | 1.09 格 | 3.85 次 | 0 | 手写按键试错，顶墙 |
| 201–300 | 4.66 格 | 3.24 次 | 5 | 接入 A* 寻路、净进展判据、三级脱困 |
| 301–400 | **10.60 格** | **1.78 次** | 0 | 攻略刷新、2.4.5 对角跳补丁、多层出口搜索 |
| 401–513 | 8.83 格 | 1.88 次 | 21 | 整体稳定，末尾 03:48–03:57 出现零位移回归 |
| 全部 513 轮 | 5.35 格 | 2.90 次 | 26 | 最高单轮 21.37 格；**513/513 退出码 0** |

### 5.2 攻略官解决过的问题（可复用方法论）

1. **`mineflayer-pathfinder@2.4.5` 对角跳撞角**：反复 `path_reset('stuck')`（上游 PR #393 已修未发版）→ `mc_controller.py` 启动时幂等补 `if (y === 1) return`。
2. **`pathfinder.stop()` 只置标志位**：卡住时 `stop + setGoal(null) + 清控制位` 真停，并用**同一个 goal 对象**重设，避免 `GoalChanged` 拒绝。
3. **Movements 参数**：`canDig=true / digCost=4 / placeCost=12 / liquidCost=10 / allowParkour=false / maxDropDown=3 / allow1by1towers / thinkTimeout=8000`。
4. **地下坑 0 候选**：bot 曾被服务端记住在 `(83.5, 50.0, 164.7)` 石头坑，只扫当前 y 层导致 0 候选 → 改为多层向上找干燥落脚点 + 0 候选挖穿兜底，单轮位移恢复到 10.32 / 11.46 格。
5. 攻略来源：`mcp-mc-agent/PATHFINDER.md`（相关度 0.739 / 0.691）、`mineflayer.com`、CSDN 路径规划指南、上游 `PrismarineJS/mineflayer-pathfinder` PR #393。

### 5.3 Lumine2 评测博客结论（`blog/lumine2-mc-review.html`）

- 综合 **5.5/10**：作为 MC 自动操作器 4.5，作为本地离线视觉判读工具 7.5。
- MC 闭环中 Lumine2 被调用 288 步、输出逐字节相同的 `0 0 0`，位移贡献 0 格；关键根因是 **287 次从第 1 步就因 `history/frames mismatch` 返回 HTTP 500**（单帧请求带累积历史的接线 bug），随后降级到 gemma4。
- 独立网页测试 74 步仅 6 步有效（8.1%）；MC 状态图单步中位 2.74 秒，Ollama gemma4 为 0.95 秒。
- MC 位移真正来自 Mineflayer A* 与攻略策略；gemma4 提供 78,219 步决策。
- 仓库为私有且当前 PAT 无 Pages 权限（403），博客现为源码链接，未在 GitHub Pages 渲染。

---

## 6. 已知问题与接手优先待办

| 优先级 | 问题 | 证据 | 建议动作 |
|---|---|---|---|
| **P0** | 第 514 轮（12/25 04:00）循环终止 | server log：`04:00:02` 登录、`04:00:07` 断连后无重连；此前 MLX 500 后 gemma4 断连 | 检查 8909 / 11434 健康；给 `decide_with_retry` 增加连续失败退避与服务自恢复，避免级联停摆 |
| **P0** | 末尾 17 轮零位移 | 03:48–03:57 仅 2 轮有位移；示意图显示 `BLOCKS 0`、`NET=0.0 LADDER=0 UNREACH=0` | 区块未加载时不要做目标选择；在 `mc_bridge.js` 增加 `waitForChunks` / 空采样等待重试，而不是提交空 explore |
| **P1** | 长期后台饥饿掉血 | 末尾示意图 `HP 7 FOOD 0` | 让桥接层在食物不足时优先拾取/进食，或定期重开新会话，避免死亡丢物 |
| **P2** | 不是真实 3D 第一人称画面 | 缺 `pkg-config / pixman / cairo`，`canvas` 原生模块未编译，回退状态示意图 | 安装依赖后重装 `canvas`，启用 `prismarine-viewer` 离屏渲染 |
| **P2** | GitHub Pages 未开启 | 私有仓库 + PAT 无 Pages 权限，POST 返回 403 | 在仓库 Settings → Pages 手动设为 `main` 的 `/team-game-lab/blog`，或新建公开仓库专门托管 |

---

## 7. 验收命令清单

```bash
PY=/Users/claw/.workbuddy/binaries/python/versions/3.13.12/bin/python3
NODE=/Users/claw/.workbuddy/binaries/node/platforms/darwin-arm64/versions/22.23.4-6/bin/node

# 语法
"$NODE" --check ~/.dsh/team-game/app/mc_bridge.js
"$PY" -S -m py_compile ~/.dsh/team-game/app/mc_controller.py ~/.dsh/team-game/app/mc_guide_refresh.py

# 85 项单测
cd ~/.dsh/team-game && "$PY" -S -m unittest app.test_mc_auto app.test_no_input app.test_gui_commands app.test_model_output app.test_round2

# QA 冒烟（三层一致性 + 单测 + API 契约）
S=~/.workbuddy/plugins/marketplaces/my-experts/plugins/autoplay-qa/skills/autoplay-qa-smoke/scripts
"$PY" -S "$S/qa_smoke.py" --tests

# 查看效果
curl -s "http://127.0.0.1:8791/api/mc/stats?limit=20" | "$PY" -S -m json.tool
curl -s "http://127.0.0.1:8791/api/mc/guides" | "$PY" -S -m json.tool
```

历史 QA 结果：85/85 单测 OK，QA 冒烟 19 PASS / 0 FAIL / 0 WARN；`build_app.sh` 后三层一致。

---

## 8. 相关链接

- 仓库：https://github.com/alexjingwen/auto-florr （private，`main`）
- 评测博客（源码）：https://github.com/alexjingwen/auto-florr/blob/main/team-game-lab/blog/lumine2-mc-review.html
- 交接说明（仓库内）：`HANDOFF.md`（即本文件）
- 桌面副本：`~/Desktop/AutoPlay_MC_项目交接说明.md`
