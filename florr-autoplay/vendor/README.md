# vendor/ —— 能力层的**发布产物**，不要手改

这个目录（连同 `../scripts/`）是 `tools/publish-dsh.sh` **生成**的，重新发布会被覆盖。
要改行为，改仓库里的 `skills/`，然后重新发布：

```bash
bash tools/sync-skills.sh pull      # 本机 ~/.workbuddy/skills → 仓库 skills/
bash tools/publish-dsh.sh           # 仓库 skills/ → 这里
```

## 里面有什么

| 路径 | 来源 |
|---|---|
| `ego-game-daemon/` | 仓库 `skills/ego-game-daemon/`（主循环与全部智能模块） |
| `ego-browser-core/` | 仓库同名 skill（`core.mjs` 只补一行 `EGO_RUNS_DIR`，见下） |
| `ego-game-registry/` | 仓库同名 skill（`games.json`：UI 坐标 / 入口步骤 / 提示词素材） |
| `ego-vlm-decide/` | 仓库同名 skill（模型网关与动作解析） |
| `ego-ui-locate/` | 仓库同名 skill（UI 元素定位） |
| `petal-census/` | 仓库同名 skill（花瓣盘点；回归闸门里也用它那一套测试） |

发布时**就地**给 `vendor/ego-browser-core/scripts/core.mjs` 补一行 `EGO_RUNS_DIR`：
`RUNS_DIR` 是**模块加载期**读的（`core.mjs` 顶层直接拼 `${HOME}/.workbuddy/ego-game-runs`），
外层没法覆盖，而测试要能隔离日志目录。改成
`process.env.EGO_RUNS_DIR || \`${HOME}/.workbuddy/ego-game-runs\``，**只动这一份、只动这一行**。
2026-09-26 之前是"另存一份 `core-pure.mjs` 副本再补" —— 那份副本**没有任何代码 import 它**，
是个死文件，RUNS_DIR 的隔离能力等于没有；已删除，一份代码一个开关。

🔴 **`core.mjs` 就是 ego lite 里跑的那份，不要另做一套后端。** 它依赖的
`taskSpace()` / `page.*` 全部由 ego lite 的运行时提供（`url/info/cdp/targetId/label/
waitForTimeout/screenshot/mouse/keyboard/...`）。2026-09-26 之前这一层塞过一个
Playwright 版 `core.mjs` 去覆盖它，结果自开的 Chrome 既继承不了登录态
（`ctx.cookies()` = 0 个，永远卡在 Cloudflare / Loading）、进程还会被沙箱在十几秒后回收。
那条路已删除：同一个浏览器，用同一份代码。

## 已知的"文档路径"偏差

各 `*/SKILL.md` 是 **WorkBuddy 侧的原文**，里面的示例路径按 `/Users/claw/.dsh/skills/florr-autoplay/vendor/…` 写。
在本树里，同一份东西位于**本目录**（`vendor/`）。也就是说：

- **代码**已经全部改成相对自身定位（`new URL("../..", import.meta.url)`），
  在一台没装 WorkBuddy 的机器上也能跑、能测；
- **文档**里的路径只是给人看的例子，照抄时把 `/Users/claw/.dsh/skills/florr-autoplay/vendor/` 换成
  `<本 skill 根>/vendor/` 即可。

发布脚本的自检会把"可执行文件里仍指向 WorkBuddy 的路径"当成**告警**列出来，
而文档里的路径只做说明、不判失败。
