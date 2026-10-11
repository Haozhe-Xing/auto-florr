---
name: petal-census
description: Take a full inventory of every petal the player currently holds in florr.io (and sibling canvas games) - equipped deck slots plus backpack, counted by name x rarity, rolled up by rarity and by role, printed as a terminal table and an HTML report. Use when the user asks "how many petals do I have", "what's in my bag", "is my deck structure reasonable", or wants a one-off data snapshot for analysis. Requires the AFK daemon to be stopped first.
metadata:
  version: "1.0.0"
  date: "2026-09-23"
  agent_created: true
---

# petal-census

**一次把"我现在到底有哪些花瓣、各几张、结构合不合理"数清楚。**

## 口径（先对齐，不然数出来的数没意义）

- **当前持有量 = 卡组槽位（已装备）+ 背包（未装备）**，按「**名字 × 稀有度**」计数。
  - 同名不同稀有度算**两种**（florr 里普通玫瑰和史诗玫瑰是完全不同的卡，合并会让"我有几张能用的"失真）。
  - 副槽（下标 ≥ `loadout.primary`）也算已装备 —— 它不参战，但**确实在你手上**。
- 再按**稀有度**、按**角色**（输出 / 治疗 / 防御 / 功能）汇总，并单列**保命卡（治疗+防御）合计**。
- 不统计"曾经拥有过"的：这是**此刻**的快照，不是历史流水。

## 怎么跑

```bash
# ① 必须先停挂机（开背包期间人物站着不动，两个进程抢鼠标结果不可信）
touch ~/.dsh/florr-runs/STOP      # 等 1~2 分钟日志停

# ② 扫一遍
bash /Users/claw/.dsh/skills/florr-autoplay/vendor/petal-census/scripts/petal-census.sh --html /tmp/petal-census.html

# ③ 恢复挂机（看门狗会自己拉起）
rm -f ~/.dsh/florr-runs/STOP
```

参数：`--html <路径>` 出 HTML 报表 · `--max-scan N` 背包最多认多少格（默认 48，日常换装只认 12）· `--json` 只吐 JSON。

产出：终端表格 + `~/.dsh/florr-runs/<game>/petal-census.json`（+ 可选 HTML）。

## 三个踩过的坑（都是真机踩的，别再踩）

### ① 必须用 `ego-browser nodejs -e` 包一层，不能裸 `node x.mjs`

`taskSpace` 是 ego-browser 注入的**全局**，裸 node 跑到 `core.ensureSpace` 会报
`taskSpace is not defined`；而 piped stdin 模式（`nodejs < file`）又会让 `import.meta.url`
变成虚拟路径、脚本算不出自己的目录。所以 `petal-census.mjs` **只导出函数、不自动执行**，
由 `.sh` 用 `-e import` 调它 —— 路径对、全局也在。

### ② `LOCAL_API_KEY` 要自己读 `~/.zshrc`

`ego-browser nodejs` 起的运行时**不继承**调用方的环境变量（外层 shell 里 key 有，进去就没了）。
`resolveApiKey()` 先读 `process.env`，miss 了就解析 `~/.zshrc` —— 和看门狗的
`credentialSource: zshrc` 同源。

### ③ 前置必须认**三页**，而且 `hudBarFrac` 阈值取 **0.03**

挂机一停，页面会自己回到**标题页**，标题页上压根没有背包按钮 —— `readBackpack` 会报
"点了没开"，但那不是点击失效，是**不在能开背包的画面上**。老代码只处理死亡页，白等 3 分钟。

`ensureInGame` 按这个顺序认：局内（直接开）→ 死亡页（先复活）→ 标题页（点「开始」后**轮询**等花瓣栏）→ 其余（加载中，等着）。

> ⚠️ **阈值为什么是 0.03 而不是 daemon 的 0.04**（2026-09-23 实测，代价是白等 3 分钟）：
> 点完「开始」hud 从 0.0346 稳在 0.0354 **整整 180s**，一直被判"没进局"，其实早就进去了。
> 真机三页实测：**标题页 0.0000 / 死亡页 0.0228 / 局内 0.0346~0.0364**。
> 0.04 落在局内区间**里面**（"局内最小 0.050"是更早的布局，卡组栏下移后掉到 0.035 一带），
> 0.03 才落在"死亡 0.0228 / 局内 0.0346"的空谷里。
>
> ⚠️ 别拿 `readDeck().ok` 当替代判据 —— 实测标题页上它也返回 `valid=12`
> （找不到真花瓣栏时会兜底成固定网格），一用就变成"永远判在局内"。

## 已知局限（看报表时心里要有数）

- **名字来自 VLM，逐次会有抖动**：同一批格子不同次跑，认出的张数会差几个（实测三次：
  装备 8 / 6 / 4，背包 10 / 11 / 14）。原因是"空格 vs 认不出"边界上模型会给不同答案，
  而不是库存真的在变。看趋势可以，别拿单次结果当精确台账。
- **同稀有度跨行不是错**：`basic rare` 和 `basic unusual` 是两张不同的卡，本来就该分开记。
- 认名字**一格一次模型调用**，34 格（12 卡组 + 22 背包）约 40 秒；`--max-scan` 调小能加快，但会漏背包后面的格子。

## 依赖

复用 `ego-game-daemon` 的像素能力：**不能脱离它单独存在**。
`monitor.mjs`（`detectMenuStart` / `detectDeathRespawn`）、`daemon.mjs`（`hudBarFrac`）、
`loadout.mjs`（`loadoutRules` / `roleOf` / `identifyPetals` / `slotsToBoxes`）、
`talents.mjs`（`readBackpack` / `closeBackpack`）、以及 `ego-vlm-decide`（认卡名/稀有度）、
`ego-browser-core`（截图/点击）。

## 单测

```bash
node /Users/claw/.dsh/skills/florr-autoplay/vendor/petal-census/scripts/test-petal-census.mjs
```

钉的是**纯口径**（`censusOf` 的合并/排序/汇总/脏输入）和**三页前置**（`ensureInGame` 注入
假依赖测四种页面），不碰浏览器、不调模型，所以已挂进 `ego-game-daemon/scripts/regress-gate.sh`。
"开背包 → 认格子 → 认卡组"那条 IO 链属于真帧验证，故意不进闸门。
