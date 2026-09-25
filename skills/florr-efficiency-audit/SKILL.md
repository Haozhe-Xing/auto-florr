---
name: florr-efficiency-audit
description: 体检 florr.io 挂机 bot 的「升级效率」，把 daemon JSONL + VLM 网关日志折算成可复算的百分比指标（占空比、VLM 失败率、空转回合、每小时决策区间），产出自包含 HTML 报告。当用户说"检测升级效率 / 感觉升级太慢 / 挂机效率怎么样 / 性能体检 / 跑得对不对 / 建个 RL 基线"，或需要任何关于 florr 挂机产出的客观数据时使用。它是 RL 自迭代架构的 S0 层（Rewarder/度量），只读、不碰任何运行中的进程。Triggers: 升级效率, 升级太慢, 效率体检, 挂机效率, 占空比, duty cycle, VLM 失败率, RL 基线, efficiency audit.
metadata:
  version: "1.0.0"
  date: "2026-09-19"
  agent_created: true
---

# florr-efficiency-audit —— 升级效率体检（只读度量层）

把"感觉升级很慢"变成**可复算的数字**。全部数据来自本地日志，不启动进程、不发请求、不改任何代码。

## 何时用

- 用户问"升级效率怎么样 / 是不是比正常玩家慢 / 挂机有没有在干活"
- 要给 RL 自迭代架构建基线（S0 Rewarder），或对比改前/改后
- 要排查"bot 在跑但没收益"（典型：卡主菜单、VLM 报错空转）

## 一条命令

```bash
python3 <SKILL_DIR>/scripts/audit.py --date 2026-09-19 --json
```

参数：

| 参数 | 默认 | 说明 |
|---|---|---|
| `--date` | 今天 | 统计日 `YYYY-MM-DD`（按事件绝对时间切窗口，不按文件名） |
| `--runs-dir` | `~/.workbuddy/ego-game-runs` | daemon 日志目录 |
| `--gateway-log` | `/private/tmp/token-gateway.log` | VLM 网关日志 |
| `--out` | `<cwd>/reports/florr-leveling-efficiency-<date>.html` | HTML 输出 |
| `--json` | 关 | 末尾多打一行 JSON（给仪表盘/自动化用） |

脚本只依赖标准库（`json/glob/re/html/datetime/collections/statistics/argparse`），图表是**内联 SVG**，报告单文件自包含、可离线打开。

## 数据来源与口径（关键，别猜）

- **daemon 日志**：`~/.workbuddy/ego-game-runs/daemon-<epoch>.log`，文件名 epoch = 该次运行起点；每行是 JSON，字段 `ms` 是**相对该起点的毫秒**。
  → 事件绝对时间 = `文件名epoch + ms/1000`。**只按文件名日期归档会漏掉跨午夜的长跑。**
- 关注事件：`decision`（真正做决策）、`vlm_fail`、`level_up`、`death`、`strategy_change`、`login_fill`。
- **网关日志**：`Model:<name> Tokens:<n> 用时:<s>s`；用它算均耗时、慢模型排行、每小时请求量。
- 「真实触键时长 / 占空比」= 决策占用时间 ÷ 挂机总时长。**这是核心指标**，比"决策次数"难被刷。

## 已知基线（2026-09-19，历史对照用）

健康时段的正常值 vs 出事时的值，用来一眼判断"今天是不是又在空转"：

| 指标 | 出事时的值 | 说明 |
|---|---|---|
| 真实触键占空比 | **1.09%** | 绝大多数时间角色站着不动 |
| 在局内占比 | 45.8% | 其余耗在主菜单/加载 |
| VLM 失败率 | **85%** | HTTP 429 `too_many_requests` 连环爆 |
| 空转回合 | 1346 回合里 1183 空转（88%） | 每回合 `consecutiveFail>=5` 就 break |
| 决策区间中位/均值 | 42.4s / 71.2s | 模型思考期间角色不动 |
| 最慢模型 | muse-glimmer 平均 517s | 应移出候选列表 |

## 高频坑（踩过，别再踩）

1. **`pgrep -f "a|b"` 在本沙箱返回空**（shim 不支持 `\|`/alternation）。查进程用**单一模式**分别 `pgrep`，或 `lsof -nP -iTCP:<port>`；探活本地服务用 `kill -0 <pid>`。
2. **`curl` 探本地端口必须加 `--noproxy '*'`**，否则代理会回 502 且 `exit 0` —— 死服务看起来是活的。
3. **本沙箱 `ps` 被禁**（operation not permitted），别依赖它。
4. 脚本**绝不**去 restart/kill 任何东西。用户明确说过「WorkBuddy 不介入 dsh 的运行」——发现 429 空转要在报告里**指出**，由用户决定停不停。
5. 失败率这类分母要**同时给出分子分母**（失败数/成功数），否则 85% 看起来像 100% 失败。脚本已在报告中披露。

## 与 RL 自迭代架构的关系

本 skill = 设计文档 `docs/florr-rl-self-improvement.md` 里的 **S0（Rewarder / 度量）**：

- 它产出的 `XP/分钟`、`占空比`、`VLM 失败率` 就是 reward 与 health gate 的输入；
- `--json` 那行是喂给 transitions/episodes 汇总的机器可读出口；
- **先有 S0 才能谈调优**：没有客观基线，"改好了"只是感觉。
- 边界：**RL 修不了基建 bug**。占空比 1% 的主因是「串行等模型（每步都要等一次 VLM）+ 429 限流 + 热重启」，这些必须**手工修**，只有修完之后的策略优化才轮到 RL 层。

## 「效率≈0」的三处高频真凶（2026-09-19 实战复盘）

报告里数字难看时，按这个顺序查，**别先去怀疑模型笨**：

1. **网关并发槽位被"幽灵请求"占死** → 所有客户端拿瞬时 429。
   查：`curl -s --noproxy '*' http://127.0.0.1:3000/api/admin/status` 看
   `active_concurrency / max_concurrency`；再 `lsof -nP -iTCP:3000 | awk '{print $NF}' | sort | uniq -c`
   看是不是一堆 `CLOSED`/`CLOSE_WAIT` 而 ESTABLISHED 只有几个。
   若顶满但连接很少 ⇒ 槽位泄漏（客户端超时走人，网关线程还阻塞在上游）。
   修：网关加"客户端已断开就回收槽位"的巡检 + 给多模态请求单独设短租约（详见 `docs/florr-fix-2026-09-19.md`）。
2. **supervisor 每几秒误判"卡死"重起**。查 autopilot 输出里有没有
   `日志已 1.7e9s 没有新内容` 这种**巨大的 AGE** —— 那是 `stat` 读不到 mtime 时用 0 冒充导致的。
   同时用「20 秒内有写入的 daemon 日志数」数一下**并发 daemon**；正常应当是 1。
3. **隐藏的 45s 超时**。`decide.mjs` 用 `opts.timeoutMs ?? provider.timeoutMs ?? 45000`，
   只配模型级 `timeoutMs` 会静默回落到 45000；而 `router.mjs` 用的是**模型级** `entry.timeoutMs`。
   两套并存 ⇒ 必须两边都配。日志里认 `模型调用超时 45000ms（模型名）` 这个格式。

## 交付

跑完后用 `present_files` 把 HTML 报告给用户，并在回复里**复述关键百分比**（用户看不到工具原始输出）。
