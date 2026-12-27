# AutoPlay 服务器与实验复现

在 Git 检出的 `team-game-lab/` 中运行下列命令。记录 `git rev-parse HEAD`，使用干净的工作树。导出器按 Git 的文件列表读取工作树，展开旧脚本中的 `__HOME__`，只写入全新目录。核验按文件内容计算 SHA-256，忽略额外的运行文件。它不安装服务、不发送消息、不训练模型。

```sh
python3 -B -m unittest discover
node test_inputs.cjs && node test_geometry.mjs && node test_hold.cjs
OUT=$(mktemp -d)/team-game
python3 -B repro/snapshot.py export "$OUT"
python3 -B repro/snapshot.py verify "$OUT"
# 已部署机器上的只读检查
python3 -B repro/snapshot.py verify "$HOME/.dsh/team-game"
```

## 环境与私有依赖

- 参考环境为 Apple Silicon、macOS 26.7.3、Python 3.14.6 和 WorkBuddy Node 22.23.4。使用统一内存。[requirements-mac.txt](requirements-mac.txt) 是服务器 MLX 环境的包版本快照。新环境可用 `python3.14 -m venv ~/modelscope-env` 和 `~/modelscope-env/bin/python -m pip install -r repro/requirements-mac.txt`。现有环境请先对比版本。Minecraft 桥在导出后的 `minecraft/mineflayer-bridge` 目录执行 `npm ci`。
- 旧脚本依赖固定的 `~/.dsh/team-game` 布局、WorkBuddy CLI、已配置的 custom-local:auto、Ego Lite、浏览器和本地服务。请使用独立测试账号或隔离机器。导出目录本身无法隔离绝对路径、端口和外部服务。不要批量执行历史脚本，尤其是 deploy、switch、actorsync 或游戏启动脚本。
- 在本机准备有使用权的 Lumine2 模型、分片索引、tokenizer、处理器配置和上游协议源码，放在 `lumine2/`。量化变体、适配器与历史数据按各实验指定路径提供。不要把私有目录复制到 Git 工作树。
- [templates](templates/) 只提供空模板。将 cordis 示例的字段合入本机 `~/.dsh/profiles/desktop/cordis.patch.yml` 的对应段，旧网关读取 `~/.dsh/florr-autoplay.env`。autoplay.env 中两项可分别关闭攻略和 Qwen。通知仅在本地配置 `training/autoresearch/ongoing/idle/recipient.json`，recipient 为已授权账号标识的 SHA-256，after 为排除的末轮编号。DSH 令牌由本机网关管理。

## 实验入口

以下位置相对导出目录。先准备私有输入，使用新输出目录，避免覆盖既有结果。

| 实验 | 入口和验收 |
|---|---|
| 单帧与指针 | 按 [TRAINING](../TRAINING.md) 采集并验证动作格式。指针实验按 [pointer_lab](../pointer_lab/README.md) 单独训练、回放和计分。 |
| 量化与提示词 | 在空目录中运行 `~/modelscope-env/bin/python ~/.dsh/team-game/training/bench01/bench_lumine.py 4 base`，另建目录对比 adaptive 等变体。需要 batch01 的私有训练、验证和画面文件。用 score_lumine.py 计分。prompt-check 和 qwen-live 保留规划器版本及测试。 |
| LoRA | 在 training/lora1 中用上述 Python 执行 run.py。需要原始 dataset.jsonl 和 frames，或由 collect.py 按历史记录生成数据。保留特征、验证集及 loss 记录。 |
| 初代自动研究 | 按 [autoresearch](../server/training/autoresearch/README.md) 用原始 environment.json 执行 verify.py。缺少历史输入时不要重建基准覆盖原记录。 |
| 连续研究 | 在 training/autoresearch/ongoing 中运行 `./start.sh initial` 仅适用于没有首轮的新环境。准备原数据池和模型后，按 [idle](../server/training/autoresearch/ongoing/idle/README.md) 检查空闲条件。仅 idle 下的 plist 对应当前策略，父目录的六小时任务已停用。每 30 秒检查，单任务串行。 |
| 游戏对照 | v2、v3、hybrid 和 stage-review2 保留旧测试工具。training/mc-20261226-160342/code 保存该轮代码。在线游戏需要同版本、存档和初始状态。历史策略和特定游戏提示仅反映对应版本，不能据此推断泛化性能。 |

## 001 历史复跑

[recipe.json](001/recipe.json) 记录随机种子、训练参数、平台和依赖摘要。导出会覆盖为该轮的七个脚本及旧版 Qwen 规划器，并在新目录中链接本机模型依赖和原始轮次。原清单使用绝对路径，需保留原始帧位置。不要分享或打包链接后的目录。

```sh
PRIVATE="$HOME/.dsh/team-game"
REPLAY=$(mktemp -d)/team-game
~/modelscope-env/bin/python -B repro/snapshot.py export "$REPLAY" --replay-001 "$PRIVATE"
~/modelscope-env/bin/python -B repro/snapshot.py verify "$REPLAY" --replay-001 "$PRIVATE"
# 仅在独占、空闲的测试环境执行重训练
(cd "$REPLAY/training/autoresearch/ongoing" && ./start.sh replay 001)
```

轻量检查会比对历史源码、参数和私有帧哈希。实际复跑还会校验模型分片、依赖、验证指标、逐帧原始输出和 LoRA 张量。检查生成的 replay-001-*/match.json 和 state.json。复跑一致并不代表候选通过上线门槛。

每轮在私有存储保留 Git 提交、环境与模型摘要、种子、配置、提示词、模型请求与回复、数据划分、初始状态、动作及验证报告。外部模型、网页和实时负载会变化。缺少原始输入、未完成的轮次或没有版本记录的旧实验只能重跑流程，无法保证逐项还原。切勿提交原始清单、训练帧、日志、权重、账号或密钥。
