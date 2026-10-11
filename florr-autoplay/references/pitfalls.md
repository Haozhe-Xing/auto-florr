# 读挂机结果的坑

**在解释任何数字之前读一遍。** 下面每一条都是真踩过的：看着像故障，其实是设计如此；
或者反过来 —— 看着正常，其实每轮都在白干。

## 一、"没做事"其实是设计如此

- **换装一次都没做**：换装只在**刚复活**时做 —— 要开面板站着不动，挑附近怪最少的时候。
  其他时候会主动跳过（日志里是 `loadout_wait`）。这不是故障。
- **天赋写着"没有可用天赋点"**：真的没攒够点数，不是识别失败。
- **等级卡在 3 级不动**：几分钟的短轮次本来升不动。要看进展用 `stats.sh` 看累计，
  别拿单轮的等级说事。

## 二、看着正常、其实白干（diag.sh 抓的就是这些）

- **天赋点每轮都花不出去**：日志里应能看到
  「颜色判据的节点都试过了 → 改用模型圈区域再找一遍可点节点」—— 这是兜底在干活。
  如果连这句话都没有，且 `diag.sh` 报「分配 0 / 撤销 N」，那才是真没找到节点。
- **"死 0 次"不代表安全**：`time_cap` 收尾的轮次往往还没来得及死。
  别拿单轮死亡数当稳定性指标。
- **模型失败 / 单步异常**：`vlm_fail` 偶发正常；`step_error` 已被单步 try/catch 兜住，
  不会让整轮挂掉，连续到上限（默认 8）才收手。看数量，不看有无。

## 三、放进侧边栏时

- **侧边栏浏览器默认拦掉所有本机地址**（`localhost` / `127.0.0.1`），地址栏会直接拒绝
  —— 这不是面板的问题，是 `dsh-better-sidebar` 的安全策略，靠 `browserAllowedLoopback`
  白名单放行。用 `scripts/sidebar.sh` 加白名单，沙箱隔离仍然生效。
- **改了 `cordis.patch.yml` 并不会进到正在跑的 dsh 里。** 实测文件改完、跑
  `settings.get` 读回来白名单仍是空的 —— `patchReload: live` 说的不是这回事。
  要么打 `settings.update` API（`sidebar.sh` 已做），要么重启 dsh。
- 想自查有没有通：`POST /sidebar/api/browser.probe {"url":"http://127.0.0.1:8787/"}`
  → 通过返回 `reachable`，没加白名单的本机端口返回 `local addresses are not probed`。
  token 从 `~/.dsh/dsh.stdout.log` 里那行 `dsh web: http://...?token=...` 取。**请求要绕过代理。**
- **别手动复制插件去挂载侧边栏**：重复挂载会让 `/sidebar/api` 注册两次，整个插件树
  启动失败。要覆盖配置就按 `id` 合并（`- id: web-ui-better-sidebar` + `config:`），
  正是 `sidebar.sh` 的做法。
- 要写自己的侧边栏 tab 才需要写插件（`ctx.betterSidebar.registerTab`）——
  只是"显示一个网页"用不着，白名单 + 内嵌浏览器就够了。
- **地址栏能进 ≠ 数字能出来**：内嵌浏览器用**沙箱 iframe**（不给 `allow-same-origin`），
  页面拿到 opaque origin，页内 `fetch('/api/state')` 变跨域 —— 没有
  `Access-Control-Allow-Origin` 就被浏览器拦掉，页面出得来但数字全空。面板对所有响应
  （含 `/shot`）都回了该头并答 `OPTIONS` 预检，**别删**。实测：把面板塞进
  `sandbox="allow-scripts"`（无 `allow-same-origin`）的 iframe 里，数据照常填充才算过。
- 侧边栏只有三成宽，面板检测到 `window.self !== window.top` 会自动切**紧凑单列版**；
  桌面直接开 URL 仍是宽版，想手动看紧凑版加 `?preview=1`。

## 四、判断"在不在跑"

- **不要用 `ps` / `kill -0`**：部分沙箱 `ps` 被禁用（`operation not permitted`），
  detached 进程的 pid 也不可靠。**看日志 mtime**，这是唯一准的。
  `progress.sh` / 面板的状态灯已经这么判了：日志有 `end` 事件 = 已结束，
  否则 90 秒内有更新 = 正在跑。
- **探活本地服务要加 `--noproxy '*'`**：环境里有 `HTTP_PROXY` 时，到 `127.0.0.1`
  的请求会被代理拦下并回 502，**而 curl 退出码仍是 0** —— 于是"假活"。
  曾经因此误报"面板关不掉"。
- **面板最新截图时间突然变大**：说明画面已经停了（面板上会标"画面可能已经停了"），
  配合状态灯一起看。

## 五、不要乱修

- **不要改 `games.json` 的坐标去"修"定位问题。** 定位是**模型驱动**的：
  模型说语义 → 相对二分定方位 → 像素定精确位置 → 验证结果进缓存自学。
  注册表里的坐标只是**提示**，改它对"找不到元素"通常无效。
- **不要替玩家做合成决策**：要花材料、赌成功率，那是玩家的取舍。换装（选哪几张上场）
  可以做，合成不做。
- **不要用 `daemon.sh` 去做无人值守**：它一次只跑一轮，到点就停在那儿，中途崩了也没人管。
  一律 `autopilot.sh`。

## 六、游戏里的几个具体陷阱

- 死亡页上有**两个按钮**：绿色「继续」= 原地复活，灰色「关闭」= 不复活。
  点错就不复活了。刷页面更糟 —— 这局的等级和花瓣全清零。
- florr.io 的教程「继续」是**点不动的死按钮**，已被 `inertClicks` 拉黑，
  日志里是 `click_skipped`，不用管。
- 模型有很强的**站桩倾向**（实测 21 步里 21 步都想站着不动），
  连续 2 步贴屏幕中心就触发 `anti_idle` 强制改向。看到 `anti_idle` 是在正常工作。

## 七、dsh 侧边栏标签 & profile 配置（2026-09-14 实测补充）

- **只把包拷进 `node_modules` 不会让侧边栏出现插件标签。**
  dsh-web 的 `@deepseek-ai/dsh-client-modules` **只扫描「已启用的 Loader 条目」**，
  把条目的包按 `dsh.client` 声明 served 到 `/plugins`。Loader 条目 =
  `dsh.profile.bundles` 层栈 **＋ 用户补丁层 `cordis.patch.yml` 里 insert 的条目**。
  → 包必须是个 Loader 条目（`_tab_entry.py add` 干的就是这件事）。
- **不需要重启 dsh**：profile 里 `patchReload: live` ⇒ `cordis.patch.yml` 被 watch，
  保存即热生效。实测 insert 一个**新**条目后几秒内 host 模块被 import、`apply()` 执行。
  （但**包的元数据按 specifier 缓存到下次重启**：改了 `package.json` 后同一个 specifier
  不会重新解析；要立刻验证就换个新 specifier 或重启。）
- **禁用条目用 `disabled: true`，不是 `enable: false`。**
  Loader 只认 `disabled`；`enable: false` 是**无效键**（被忽略）——配置文件里这么写
  等于没禁用，坏插件照旧加载。
- **Loader 条目的 `id` 常常 ≠ 包名**，必须翻那个包自己的 `cordis.patch.yml` 才知道。
  踩过：`dsh-memory-vault` 的条目 id 是 `dsh-memory`；`dsh-loom` 是 `meta-validate`；
  `dsh-obsidian` 是 `obsidian`；`dsh-memory` 反而不是（它是 `memory`）。
  对着包名写 `disabled` 会**打空**，还会误伤同名的别的条目。
- **一个条目 pending 就能让整个 dsh 起不来。** 启动会断言"所有条目必须激活"，
  于是 `@yeesy369/dsh-tool-browser`（inject 里要 `browser` 服务，而当前**没有任何包提供它**）
  永远 pending → `dsh: 1 entry did not activate` → launchd `KeepAlive` 无限重试（崩溃循环）。
  这属于"预置的配置腐烂"：老进程一直没重启，所以从没暴露。
- **dsh 是 launchd 托管的**（`~/Library/LaunchAgents/com.deepseek.dsh-web.plist`，
  `KeepAlive`）。干净重启 = `launchctl kickstart -k gui/$(id -u)/com.deepseek.dsh-web`；
  stdout/stderr 就是 plist 里写的 `~/.dsh/dsh.stdout.log` / `dsh.stderr.log`。
  日志里那行 `dsh web: http://127.0.0.1:3080/?token=…` 的 token 只在**该次启动**有效。
- **读 boot 图定位"插件到底加载没有"**：拿启动日志里的 token 开首页（`GET /?token=…`，
  会 303 + Set-Cookie，要带 cookie jar），HTML 里搜 `__DSH_BOOT__`。
  能看到 `{"id":…,"url":"/plugins/??…/client.js&rev=…","inject":[]}` 才算真被服务了。
  只查 `/plugins/<pkg>/client.js` 会 404（combo URL 必须带 `??`）。
- **别把 `@zhujunpeng12/dsh-memory-system` 留在 bundles 里**：它自己的 patch 用
  **未加 scope 的** `name: dsh-memory-system`，解析不到 → boot 直接失败。

## 八、移植到 dsh 原生后端（`ego-browser nodejs`）时的坑

这一节是 2026-09-26 把能力层从 WorkBuddy 迁到 dsh 时**真踩出来**的，改那套移植层前必读。

- **正确的后端是 ego lite，不是自开 Chrome。** 生产上的通道就是
  `~/.local/bin/ego-browser nodejs < 脚本`（`overlay/scripts/daemon.sh` 里那句
  `"$CLI" nodejs < "$TMP"`）。`core.mjs` 那 900 行**依赖的 Page API 全是 ego lite 提供的**
  （`url/info/cdp/targetId/label/waitForTimeout/screenshot/mouse/keyboard/...`），
  所以**一行都不用改** —— 它本来就是跑在里面的。想在 `overlay/` 再塞一套"另一后端"，
  就是把整套能力层复制成会分叉的第二实现。
- **`page.url()` 是异步的**（返回 Promise）。照旧写的 `await page.url().catch(() => "")`
  会抛 `TypeError: ... .catch is not a function` —— 而它恰好在 **URL 守卫的第一行**，
  等于整个 `ensureSpace` 一起挂。正确写法是 `await page.url()`，不是给它加 `.catch()`。
  同类风险：任何"看起来像异步"的方法。
- **`registry.game(name)` 返回的是 `{key, def}`，不是 def**。写成单参调用拿到的是
  `undefined`，然后 `def.url` 恒空 → URL 守卫形同虚设。要 def 就 `const { def } = await game("florr.io")`。
- **别假设"首屏就是标题页"**：全新 profile 的游客流程首屏是**登录页**
  （以游客身份游玩 / Discord / Apple），标题页在那之后。冒烟里"直接等「开始」按钮"必然红。
  判据要用**草地绿占整屏的比例**（Loading 页是纯深色底 ≈ 0，任何真界面都是大片绿地），
  这样不用猜是哪一页；真要走到标题页就跑注册表的 `def.entry`。
- **`goto(waitUntil:"commit")` 立刻返回**，紧接着截图会拿到一整屏「Loading…」的深色底。
  看着像"识别坏了"，其实只是**截早了**。florr.io 加载很慢，只能轮询等画面。
- **测出来的"全绿"可能是另一份代码**：`test-core` / `test-registry` / `test-petal-census`
  原来用 `~/.workbuddy/skills` 拼兄弟 skill 路径 —— 在装过 WorkBuddy 的机器上照样全绿，
  但**测的是 WorkBuddy 那份，不是 vendor 里的**；没装 WorkBuddy 的机器上直接"找不到模块"。
  发布时必须改成相对自身定位（`new URL("../..", import.meta.url)`）。
  见 `tools/publish-dsh.sh` 的 P1/P1b/P1c 三条替换。
- **`RUNS_DIR` 是在模块加载期读的**（`core.mjs` 顶层拼 `${HOME}/.workbuddy/ego-game-runs`），
  所以想在测试里隔离日志目录，必须**在 import 之前**设好 `EGO_RUNS_DIR`
  （发布时已把这一行补成 `process.env.EGO_RUNS_DIR || ...` 的写法）。
- **全局 state 文件 `~/.workbuddy/ego-game-state.json` 路径写死、是共享的**。
  冒烟测试调 `saveSpace` 前先备份、`finally` 里还原。
- **`vendor/` 是生成产物**：手改下次发布就被覆盖回去。改代码去 `skills/` 侧，跑
  `bash tools/publish-dsh.sh`；它带模式断言 + 自检（语法 / 兄弟引用 / 不复现 WorkBuddy 路径），
  而且补丁是**幂等**的（靠"新写法在不在树里"区分"打过了"和"上游漂移了"）。
- **别假设"首屏就是标题页"**：真实开局首屏是**登录页**（以游客身份游玩 / Discord / Apple），
  标题页在那之后。判据用**草地绿占整屏的比例**（Loading 页是纯深色底 ≈ 0，任何真界面都是
  大片绿地），这样不用猜是哪一页；真要走到标题页就跑注册表的 `def.entry`。
- 📌 **已经走死、不要重走的路（2026-09-26 实测，留档避免复发）**：

  | 走法 | 实测结果 |
  |---|---|
  | 自开 Chrome（`launchPersistentContext` + 临时 profile） | 全新 profile **没有登录态**，`ctx.cookies()` = **0 个** → 永远停在 Cloudflare / `Loading…`（canvas 出了但草地占比 0%，等 120s 还是 0%） |
  | 抹掉自动化指纹想绕过拦截 | 对照实验：抹干净 **3/3** 进得去，**保留默认也 3/3** 进得去 → 是 IP 信誉/频率层面的间歇拦截，跟指纹无关。**别做无证据的"绕过"改动** |
  | 复制 ego lite 的 profile 给 Playwright 用 | cookie 被它自己的钥匙串加密，读回来是 **0 个** |
  | 沙箱里跑自开 Chrome | 进程约 **15s** 后被回收，之后一切调用都是 `Target page, context or browser has been closed` |

  这三件事的**共同根因**就是"自开了一个不属于生产的浏览器"。换回 ego lite 之后全部消失。
- **SKIP 要留在记录里**：SKIP 表示"这次**没证明到**"，退出码可以仍是 0，但必须在末尾列出
  未验证的断言。把 SKIP 偷偷算 pass，等于把环境问题伪装成通过。
  同时，判据（比如 Cloudflare 正则）要先拿纯断言自检，再去判真页面 ——
  顺序反了就会出现"因为判据写错了所以跳过"的自欺。
