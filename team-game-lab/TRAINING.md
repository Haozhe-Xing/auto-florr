# Lumine2 单帧动作数据

在服务器的 AutoPlay 源码目录运行。每轮使用本地游戏和独立的 Ego Lite 任务空间，结束后关闭该空间。不要把数据目录放在 Git 仓库中。

```sh
ROOT="$HOME/.dsh/team-game/training/$(date +%Y%m%d-%H%M%S)"
PY="$HOME/modelscope-env/bin/python"
"$PY" collect_games.py "$ROOT" --rounds 3 --steps 28
"$PY" probe_games.py "$ROOT" --limit 4
"$PY" play_samples.py "$ROOT" --steps 2
"$PY" export_games.py "$ROOT"
```

- `collect_games.py` 使用本地可见状态策略执行游戏。每局的 `episode.json` 记录操作、前后可见状态和耗时。每步配套 `N.png` 和 `N-after.png`。可以追加局数，追加后须重新导出。
- `probe_games.py` 在每款最早一局的有动作帧上运行本地 Lumine2 Instant 模式。`predictions.jsonl` 保存预测，动作未发送。该文件已存在时拒绝覆盖。此项用于诊断，不作独立测试集。
- `play_samples.py` 直接让本地 Lumine2 以 Adaptive Thinking 模式玩六款游戏。`live/每局/attempts.jsonl` 记录原始键鼠预测、适配器转换后的指令、实际发送标志和页面结果。发送成功不代表命中。两种模型记录都不自动进入训练集。
- `export_games.py` 依赖 Pillow 和上游 Lumine2 源码，支持 `--upstream` 指定路径。按游戏整局留出验证数据，固定坐标题仅用于训练，按输入画面像素去重。仅保留命中、停靠、成功关灯或接近亮灯、移至更安全的跑道，以及根据相邻已知零格能确定安全且成功翻开的扫雷步骤。

## 使用限制

`train.jsonl` 和 `valid.jsonl` 含 messages、images、game、episode、step。图片路径相对于数据根目录。系统提示采用上游 Instant 模板。训练时保留原有视觉模板与动作特殊词元，仅计算 assistant 动作的损失。按所选训练器适配图片字段，避免重复加入视觉占位符。

这是策略生成的单帧模仿数据。浏览器操作按意图转换为 6 段动作标签，未按 33 毫秒采样真人输入。点击统一标在最后一段，拖拽以飞船中心为光标起点，按住左键移动到港口，释放由执行端完成。方向键为一次短按。位移以原始视口的 CSS 像素计，缩放坐标时须保持执行端一致。验证集用于检查相同小游戏上的表现。它无法代表 Florr 重进、三维导航或长程协作能力。
