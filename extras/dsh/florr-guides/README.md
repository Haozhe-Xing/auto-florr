# dsh-florr-guides

**dsh（DeepSeek Harness）插件**：按天定期联网抓 florr.io 攻略，写进挂机 bot 的知识库 —— 让 bot 每一轮决策都参考到新攻略。

## 为什么是 dsh 插件，而不是别的东西

- **不建 WorkBuddy 定时任务。** 功能/定时需求一律做成 dsh 插件。
- **自包含、可脱 WorkBuddy 运行。** `lib/index.js` 只用 Node 内置能力（`fetch` / `fs` / `path` / `os`），
  **不 import 任何 WorkBuddy 的脚本或包**，也不假设 WorkBuddy 进程在跑 —— 它只是往一个数据目录写 `.md`。
- 对照：dsh 侧已有的 `florr-autoplay` skill 的脚本是**转发**到
  `~/.workbuddy/skills/ego-game-daemon/`（`exec bash "$S/kb.sh"`），那条路径**依赖 WorkBuddy**。本插件刻意不这么做。

## 它怎么跑

| 项 | 默认 |
|---|---|
| 首次运行 | dsh 起来后 **45 秒**（避峰） |
| 之后 | 每 **24 小时** 一轮 |
| 每轮话题数 | **3** 个（**轮转**，8 个话题约 3 天走完一遍） |
| 写入方式 | 每话题写**固定文件名** `<话题>.md`（**覆盖**旧的） |

**幂等是关键**：注入决策时只取 top-2 份攻略，如果每轮都堆一份带时间戳的新文件，
近重复内容会把相关性稀释掉。所以这里固定文件名、覆盖写。

定时机制用 cordis 惯例：全局 `setInterval` + `timer.unref()` + `ctx.effect` 析构（卸载时清干净）。

## 装 / 体检 / 卸

```bash
bash install.sh              # 安装（幂等；已装的先备份再覆盖）
bash install.sh --check      # 只体检
bash install.sh --uninstall  # 卸载（摘条目 + 包挪到 .bak-<时间戳>）
```

安装做两件事，**两件都要**：

1. 把包拷到 `~/.dsh/profiles/web/node_modules/dsh-florr-guides/`；
2. 在 `~/.dsh/profiles/web/cordis.patch.yml` 末尾插入 Loader 条目（带受管标记块，可精确回滚）。

> ⚠️ **只做第 1 步是不生效的。** dsh-web 的 `@deepseek-ai/dsh-client-modules` 只扫描
> **「已启用的 Loader 条目」**；条目来源 = `dsh.profile.bundles` 层栈 ＋ profile 补丁层 `cordis.patch.yml`
> 里 `insert` 的条目。包躺在 `node_modules` 里永远不会被加载。

**dsh 不需要重启**：profile 是 `patchReload: live`，**新增/删除条目**数秒内热生效。
（但**改已有条目的 `config` 值不会重新初始化插件** —— 要改配置得先把条目删掉再重新 insert。）

`install.py` 还会检查补丁文件里**别处**是否已有同 `id: florr-guides` 的条目 ——
重复 id 会触发 `duplicate loader entry id` 让 dsh 起不来。

## 验证

插件把状态与日志写在自己的目录里，**不用去翻 dsh 主日志**：

```bash
cat  ~/.dsh/dsh-florr-guides/status.json   # 上一轮：写了哪些话题、耗时、错误
tail -n 40 ~/.dsh/dsh-florr-guides/run.log # ASCII 标记，可直接 grep
```

期望看到类似：

```
2026-09-19T… [dsh-florr-guides] active game=florr.io every=24h first=45s topicsPerRun=3
2026-09-19T… run start trigger=boot game=florr.io topics=快速升级,配卡流派,天赋加点 dir=…
2026-09-19T… topic 快速升级 ok hits=3 -> 快速升级.md
2026-09-19T… run done wrote=3 errors=0 tookMs=…
```

确认 Loader 条目真的被 dsh 接纳（权威、可复现）：从 dsh 启动日志取 token 打开首页，
搜 `__DSH_BOOT__`。本插件是**纯服务端**插件（没有 `lib/client.js`），所以它**不会**出现在
`__DSH_BOOT__` 的 client 列表里 —— 判据以 `run.log` 出现 `run start` 为准。

## 攻略写到哪

按顺序解析，第一个命中者生效：

1. 显式配置的 `guidesDir`；
2. 环境变量 `EGO_RUNS_DIR`（bot 的运行目录可以被搬走）；
3. `~/.workbuddy/ego-game-runs/<game>/guides` —— **如果它已存在**（bot 正在读的位置）；
4. 否则 `~/.dsh/florr-runs/<game>/guides`（没有 WorkBuddy 的机器上自持）。

> 第 3 条只是**数据路径**，不构成对 WorkBuddy 的依赖。等 bot 本身也搬到 dsh 侧后，
> 把第 3 条去掉/改配置即可。

## 配置

默认值都在 `lib/index.js` 的 `DEFAULTS`。要改就在 profile 的补丁条目里加 `config:`：

```yaml
- insert:
    - id: florr-guides
      name: dsh-florr-guides
      config:
        game: florr.io
        intervalHours: 12
        initialDelaySec: 60
        topicsPerRun: 2
        top: 3
        excerpts: 3
        # guidesDir: /abs/path/to/guides
```

改完记得**移除再重新 insert 该条目**（新增/删除是热的，改 config 值对已挂载插件无效）。

## 依赖

无第三方依赖。只用 Node 内置。要求 Node ≥ 18（需要全局 `fetch`；本机 dsh 用的 Node 满足）。

## 已知边界

- 检索走 `www.bing.com`（实测本沙箱里 duckduckgo / google / brave 被墙），抽不到时回退内置 curated 源清单。
- 抽取是**确定性**的（正文切句 + 词元重合度打分），**不调模型** —— 所以离线可跑、可复现；
  中文 2-gram 的疑问词（"怎么""什么"）已用停用词表滤掉，否则会疯狂误命中无关句子。
- 任何一步失败都跳过、不抛错 —— 攻略是补充，绝不能拖垮 dsh。
