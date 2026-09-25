---
name: dsh-profile-tuning
description: Install a fixed dsh sidebar tab, or diagnose/fix a dsh that will not boot. Covers how dsh loads client plugins (enabled Loader entries, NOT node_modules scanning), the live-watched patch layer, launchctl restart, verifying the boot graph, and the "disabled vs enable" / entry-id traps. Use when the user says a dsh sidebar tab/plugin does not appear, or dsh restarts in a crash loop / fails with "plugin tree failed to load".
metadata:
  version: "1.0.0"
  date: "2026-09-14"
  agent_created: true
---

# dsh-profile-tuning

调 dsh（DeepSeek Harness）的 profile：**装一个固定侧边栏标签**，或**救一个起不来的 dsh**。
下面的每一条都是 2026-09-14 实测得出的（读过 dsh 自己的源码），别再靠猜。

## 0. 关键路径

| 东西 | 位置 |
|---|---|
| dsh 本体（读源码用） | `/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/`（`lib/profile-boot-*.js`、`lib/plugin-*.js`） |
| 客户端模块系统 | `…/dsh/node_modules/@deepseek-ai/dsh-client-modules/`（README 讲清了加载机制） |
| profile | `~/.dsh/profiles/web/`（`package.json` 的 `dsh.profile.bundles` + `cordis.patch.yml`） |
| 启动方式 | **launchd**：`~/Library/LaunchAgents/com.deepseek.dsh-web.plist`（`KeepAlive`） |
| 日志 | `~/.dsh/dsh.stdout.log` / `dsh.stderr.log`（plist 里指定） |
| 端口 | web UI `127.0.0.1:3080` |

## 1. 机制：什么才会被加载（最重要的一条）

**dsh-web 只扫描「已启用的 Loader 条目」**，把每个条目的包按 `dsh.client` 声明 served 到
`/plugins`，浏览器再懒加载执行 `lib/client.js` 里的 `apply()`。

**Loader 条目 = `dsh.profile.bundles` 层栈 ＋ 用户补丁层 `cordis.patch.yml` 里 `insert` 的条目。**

于是：

- ❌ **「把包拷进 `node_modules` 就会被自动发现」是错的。** 包必须是 Loader 条目。
- ❌ 「`dsh-ego-browser` 能加载 ⇒ 靠依赖闭包」也是错的 —— 实测它**不是**任何 bundle 的依赖，
  它压根没被加载（只是躺在 `node_modules` 里）。
- ✅ 包要成为条目，有两条路：进 `dsh.profile.bundles`（要重启），
  或**在 `cordis.patch.yml` 里 insert 一行**（**热生效，不用重启**）。

## 2. 装一个固定侧边栏标签（推荐：补丁层 insert）

1. 插件包放进 `~/.dsh/profiles/web/node_modules/<name>/`，`package.json` 里声明：
   ```json
   { "main": "./lib/index.js",
     "exports": { ".": "./lib/index.js", "./client": "./lib/client.js" },
     "dsh": { "bundle": { "patch": "./cordis.patch.yml" },
              "client": { "platform": "web", "inject": [] } } }
   ```
   - `lib/client.js` 必须是 `window.__ModuleLoader__.load({ id, factory })` 形式
     （去抄一个**已加载**的插件，例如 `node_modules/dsh-better-sidebar/lib/client.js`）。
   - 里面 `apply(ctx)` 做 `ctx.betterSidebar.registerTab({id,title,order,single,component})`。
     `TabDescriptor` 定义在 `dsh-better-sidebar/lib/types/client/service.d.ts`。
   - ⚠️ **`dsh.client.inject` 只写你真正 require 的非基线模块。** 只 require
     `react`（基线）时写 `[]`。**声明一个解析不到的模块名会让 composition 拒绝整个 bundle**，
     客户端插件静默不激活 —— 实测踩过（写了 `@deepseek-ai/dsh-client-runtime`，该包不存在）。
2. 在 `~/.dsh/profiles/web/cordis.patch.yml` 末尾 insert：
   ```yaml
   - insert:
       - id: <entry-id>
         name: <package-name>
   ```
   已有的实现可直接用：`web-game-autoplay` 专家包的
   `extras/dsh/_tab_entry.py add|remove|check`（幂等、带备份、带受管标记）。

**热生效**：profile 里 `patchReload: live` ⇒ `runProfile` 会装 `cordis-plugin-hmr` 并
`watchUserPatches()` 同时盯 **profile 补丁**与 **`~/.dsh/cordis.patch.yml`（home 层）**，
`composeLive()` 每次重读。实测 insert 一个**新条目**后数秒内 host 模块被 import、`apply()` 执行。

⚠️ 但**改已有条目的 `config` 值不会重新初始化插件**（所以 v1.7.0 曾误判"补丁不生效"）。
区分：**新增/删除条目是热的；改 config 值对已挂载插件无效**。
⚠️ **包元数据按 specifier 缓存到下次重启** —— 改了 `package.json` 后同一 specifier 不会重新解析。

## 3. 自查：条目到底加载了没有（权威）

```bash
TOK=$(grep -o 'token=[A-Za-z0-9_-]*' ~/.dsh/dsh.stdout.log | tail -1 | cut -d= -f2)
```
token **只在本次启动有效**；`GET /?token=$TOK` 会 **303 + Set-Cookie**，所以要带 cookie jar
（`urllib` 用 `HTTPCookieProcessor`）。拿到 HTML 后搜 `__DSH_BOOT__`，应出现：
```json
{"id":"<pkg>","url":"/plugins/??<pkg>/client.js&rev=…","inject":[]}
```
再取那个 URL 应能拿到含 `registerTab` 的 JS。
**`/plugins/<pkg>/client.js` 会 404** —— combo URL 必须带 `??`。

技巧：造一个**探针包**（新包名 + 新条目 id + 顶层 `appendFileSync` 写日志的 `index.js`）插进去，
数秒内出现日志就证明整条链路通；验证完删掉。这比反复猜快得多。

## 4. dsh 起不来 / 崩溃循环怎么修

**dsh 启动会断言"所有条目必须激活"** —— 一个条目 pending 就能让整个 dsh 起不来。
launchd `KeepAlive` 于是无限重启（表现为 `dsh.stdout.log` 里 `[amnesia] …` 一行行刷）。

```bash
# 干净重启（唯一正确方式）
launchctl kickstart -k gui/$(id -u)/com.deepseek.dsh-web
# 看真错误（成功的那次启动不写 stderr，所以"最后一个 block"可能是旧的失败）
grep -n "failed to \(import\|apply\) loader entry\|did not activate" ~/.dsh/dsh.stderr.log | tail
# 判断是否还在循环：隔 20 秒数两次，不变才算稳住
grep -c amnesia ~/.dsh/dsh.stdout.log
```
成功的那次启动会在 `[amnesia] …` 之后打一行 `dsh web: http://127.0.0.1:3080/?token=…`。

### 四类典型病因（都实测过）

| 症状 | 真相 | 修法 |
|---|---|---|
| `Cannot find package 'x'` | 包自己的 patch 用了**未加 scope 的 name**（如 `@scope/x` 里写 `name: x`） | 从 `dsh.profile.bundles` 移除该 bundle |
| `invalid config: Unrecognized key: "k"` | 插件 schema 不认这个键 | 删掉那个键（或整段 config） |
| 条目 pending / `1 entry did not activate` | 它 `inject` 的 cordis 服务**没人提供** | 装 provider，或 `disabled: true` |
| 以为禁用了却还在报错 | **`enable: false` 是无效键！Loader 只认 `disabled: true`** | 改成 `disabled: true` |

### 两个"打空"陷阱

- **`disabled: true` 要写在真实 entry id 上，而 id 常常 ≠ 包名。** 必须翻那个包自己的
  `cordis.patch.yml` 看 `insert: - id:`。实测：`dsh-memory-vault` 的 id 是 `dsh-memory`；
  `dsh-loom` 是 `meta-validate`；`dsh-obsidian` 是 `obsidian`；而 `dsh-memory` 反而是 `memory`。
  对着包名写 `disabled` 不但无效，还可能误伤同名的别的条目。
- 改前必备份：`cp cordis.patch.yml cordis.patch.yml.bak-$(date +%Y%m%d-%H%M%S)`。

## 5. 环境坑

- 本机 shell 里 **`curl`/`grep`/`head` 不在 PATH**；**Bash `grep` 对含中文的文件返回空**
  （locale 问题）→ 一律用 Python `urllib` + Grep 工具。
- 访问 `127.0.0.1` 要**绕代理**：`urllib` 用 `ProxyHandler({})`。
- `ps` 被禁；查进程用 `lsof -nP -iTCP:3080 -sTCP:LISTEN` 或 launchd 的 `pid`。
- 改 profile 配置属于**用户环境改动**：动手前备份、动手后说明改了什么、为什么。

## 6. 自己写一个插件：服务端 + 定时（2026-09-19 实测）

第 2 节那个侧边栏标签是**客户端**插件。只做后台活的（例如**定时**联网抓数据、
巡检、清理）写**服务端**插件即可，简单得多：`package.json` **不写** `dsh.client`，只导出 `apply`。

```js
export function apply(ctx, config = {}) {   // config 来自 cordis.patch.yml 的 config:
  // ... 可以 return undefined，也可以 ctx.logger 打日志
}
```

- 日志：`ctx.logger?.info?.(...)` / `?.warn?.(...)` —— **都加 `?.`**，不保证存在。
- **定时**（cordis 惯例，抄 `dsh-factory-scheduler` 的写法）：
  ```js
  const t = setInterval(fn, ms);
  t.unref();                                    // 别漏：否则定时器吊住事件循环
  ctx.effect(() => () => clearInterval(t), "标签");  // 卸载/热重载时清干净
  ```
- **`apply` 里的异常千万别冒出去**：条目加载失败就触到「所有条目必须激活」那条断言
  → 可能连带 dsh 起不来。整段逻辑自己 `try/catch`。
- **装进正在跑的 dsh 之前先冒烟测试**：写个 `/tmp/smoke.mjs`，用**假的 ctx**
  （`{ logger:{info:warn:}, effect:(fn,label)=>{} }`）直接 `import { apply }` 调一次，
  确认不抛错、定时器注册了、真能干活 —— 再往 `node_modules` 里装。
  这比"装上去看 dsh 崩不崩"便宜得多。
- **装机三步，缺一不可**：① 包拷进 `~/.dsh/profiles/web/node_modules/<name>/`；
  ② 往 profile 的 `cordis.patch.yml` `insert` 条目；③ 体检。
  完整可抄的实现：`web-game-autoplay` 专家包的
  `extras/dsh/florr-guides/`（自包含、自带定时；`install.py` 用受管标记块 insert，可精确回滚）。
- ⚠️ **insert 前先全文件搜一遍同 id**：重复 id 会 `duplicate loader entry id` 让 dsh 起不来。
  受管标记块（`# >>> name >>>` / `# <<< name <<<`）比按行改 YAML 稳，卸载时能精确摘掉自己的。
- **只用 Node 内置能力、零第三方依赖**的插件最容易长期存活：不用 npm 就没有依赖漂移，
  也不会像 `dsh-ego-browser` 那样被 peer 版本钉死（见 `docs/PLUGINS.md`）。
- 🚨 **要拉起子进程的插件：凭据必须自己注入**（2026-09-19 实测踩到）。dsh 由 launchd 拉起，
  plist 的 `EnvironmentVariables` 实测**只有 `HOME` / `PATH`** —— 没有 `LOCAL_API_KEY` 之类的 key。
  子进程若依赖它就会**立刻失败**（本项目的 `autopilot.sh` 没 key 直接 `exit 2`），
  于是插件的定时器变成"每 N 分钟制造一次起来即崩"，还白烧冷却。
  做法：按 `config.env` → `process.env` → **`~/.zshrc`**（本机既有约定，`tools/start_autopilot.py` 也从这里读）
  → `envFile` 依次解析，`spawn(..., { env })` **显式传入**；
  **取不到就拒绝拉起并告警**，绝不硬拉。可抄 `extras/dsh/florr-watchdog/lib/index.js` 的 `resolveSpawnEnv()`。
- **拉起长驻子进程**用 `spawn(cmd, args, { detached: true, stdio: "ignore" })` + `child.unref()`，
  才脱离 dsh 进程组（dsh 重启不带走它）。
  ⚠️ 判活口径要**容忍过期的 pid 文件**：实测 pid 文件写着已死的 96303，真正在跑的是 28095
  → 「任一 pid 存活 **或** 最新日志还新鲜 = 健康」，只有两者都不成立才拉起。
  否则会和被守护者**自己**的卡死处理抢，变成两个实例驱动同一个页面（真实踩过：多个孤儿实例互踩）。
- 验证插件真的在跑：让插件把状态写进 `~/.dsh/<name>/run.log` + `status.json`，
  **别只依赖 `ctx.logger`** —— 实测 `ctx.logger.info` 没落到 `~/.dsh/dsh.stdout.log`，
  自带的日志文件才是可靠通道。
