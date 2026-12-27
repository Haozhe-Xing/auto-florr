# Lumine2 游戏示范 01

用于单帧监督微调的小规模试验，采自同一个 Ego Lite 内的六款本地游戏。模型权重没有修改。
采集与导出代码 https://github.com/alexjingwen/auto-florr/tree/c49a095001c92d899aaf912ad3e20163f6793e90/team-game-lab

| 游戏 | 示范局数 | 训练 | 验证 |
|---|---:|---:|---:|
| 定点点击 coord | 3 | 28 | 0 |
| 飞船停靠 dock | 3 | 16 | 8 |
| 关灯 lights | 8 | 157 | 21 |
| 扫雷 mine | 8 | 24 | 6 |
| 换道 runner | 3 | 7 | 1 |
| 限时点击 target | 3 | 56 | 28 |
| 总数 | 28 | 288 | 64 |

529 步包含 453 次策略输入。415 步符合筛选条件，去掉 63 张像素相同的输入帧后保留 352 条。只用 train.jsonl 训练，使用 valid.jsonl 验证。目录中原始轨迹包含空动作与失败记录。不要把目录内全部 JSON 文件混合用于训练。

每个动作均通过本机上游 sash.protocol.action_validation.parse_output 解析和默认 Lumine2 tokenizer 编码解码校验。操作标签经过时间归一化，不能用来拟合真人按键时长。请查看 TRAINING.md 中的处理细节。关灯样本占训练集一半以上，建议按游戏平衡采样。固定坐标题没有单独验证，跑酷验证只有一条。

## 当前模型诊断

Apple M3 Ultra，256 GiB 统一内存，Lumine2 BF16，mlx 0.32.0，mlx-vlm 0.6.13。Florr 任务同时运行。

- predictions.jsonl 含 21 次离线 Instant 预测。7 次无动作，中位耗时 3.554 秒，只有一次含鼠标按键。预测没有执行，画面与示范数据重叠。
- live 目录记录 6 局 Adaptive Thinking 实操，共 12 次预测，页面收到 3 次鼠标移动，没有点击或按键。跑酷距离会随时间自动增长，不能作为模型动作成功的证据。
- 以上诊断只用于查错，不计入监督微调，也不能据此比较量化精度。
