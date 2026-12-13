# Team-Game Lab 桌面控制台

把 `~/.dsh/team-game` 下的全部研究成果封装成一个 macOS 应用，双击即用，零额外依赖、零 API token。

## 安装 / 启动

- 已安装：`/Applications/Team-Game-Lab.app`
- 源码与重建脚本：`~/.dsh/team-game/app/`
  - `console_app.py` — 控制台主程序（Python 标准库 + tkinter）
  - `build_app.sh` — 重新构建 `.app`（改完代码后运行 `./build_app.sh` 并重新复制到 /Applications）

## 界面

- **顶部状态灯**：网关 :3000 / 推理服务 :8909 / node / ego-browser / cliclick，实时刷新；右侧「服务」按钮一键启停 Lumine2 推理服务。
- **左侧导航**：总览、v1 基线、v2 通用框架、v3 研究合约、Lumine2、Hybrid、Minecraft、论文与报告。
- **命令卡片**：每个模块列出真实可跑的命令，输入框可改参数，「▶ 运行」执行，长任务有黄色标记。
- **输出终端**：实时回显 stdout/stderr，按成功/失败/警告着色；可清空、复制、中途「■ 停止」。
- **报告页**：内置 12 份 Findings / Result / Verdict 的 Markdown 渲染，可系统打开、复制全文。

## 命令真实性

所有命令与 README 一致，已实测：

| 命令 | 结果 |
|---|---|
| 环境自检 | 15 项全 ✓ |
| v2 `node test-actions.mjs` | 13 通过 / 0 失败 |
| Lumine2 `node test-tools.mjs` | 21 PASS / 0 FAIL |
| Hybrid `node test-aim.mjs` | 11 PASS / 0 FAIL |

## 进程判断（防止多开 / 进程堆积）

这一版加了三层进程守卫，实测连续 `open` 两次始终只有 1 个进程：

1. **单实例锁** — `SingleInstance` 用 `fcntl.flock` 文件锁 + PID 校验（`.app.lock`）。第二个实例启动时读到存活 PID，会激活已有窗口后自身退出；锁随进程退出由内核释放，残留的死 PID 锁会自动覆盖恢复。
2. **命令互斥 + 孤儿清理** — 同一实例内不允许并发命令；每个命令把进程组 PGID 写入 `.command-pgid`，异常退出/下次启动时按 PGID 终止上次遗留的命令进程组。
3. **退出回收** — 关窗口时若仍有命令执行，会询问并终止其进程组，避免子进程越积越多。

## 已知边界

- 推理服务由 `workflow.py` 内部切到 `~/modelscope-env/bin/python`（带 MLX），GUI 本身用自带 Python 3.13（带 tkinter）。
- 长任务（对照实验、批跑、FPS 闭环）在终端后台线程执行；关窗口时会询问并终止，不需手动补刀。
- 需要真实浏览器/游戏的命令依赖网关 :3000 与 ego-browser 处于运行状态。
- 本目录只归档源码；`.app` bundle、锁文件、`__pycache__` 不入库。构建产物在本机 `~/.dsh/team-game/app/` 生成。
