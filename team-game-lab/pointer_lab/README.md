# Lumine2 鼠标定位实验

实验独立于 AutoPlay 在线角色。使用 Ego Lite 在本机四个小型网页游戏中采集图像。星星、果实、开关要求点击，港口要求把船拖入目标。没有目标时应保持不动。任务类型预先给定，鼠标从中心出发，执行器把单步位移分成四段。实验考查落点和是否按键，不评价路径平滑度、动态跟踪或长程规划。

## 数据和对照

训练种子 37 每款 28 个命中示范，90 每款 5 个无目标画面。示范由网页元素中心生成。评测种子 1007 每款 6 个目标，1090 每款 2 个无目标画面。评测时模型只接收截图及必要的任务或视口信息，坐标标签用于事后核验。用关卡实际加分计命中，未动作按原点算误差。F1 将误点和点偏计作错误按键，未得分的目标计作漏检。

| 单步方案 | 命中 | 空白误按 | 平均误差 | 中位误差 |
| --- | ---: | ---: | ---: | ---: |
| 原版 Instant，语言层 4-bit，输出层 8-bit | 0/24 | 0/8 | 239.12 px | 241.16 px |
| 冻结视觉特征，训练定位头 | 24/24 | 0/8 | 3.45 px | 3.00 px |
| 视觉合并层 LoRA 和定位头 | 24/24 | 0/8 | 3.41 px | 3.16 px |

原版只取一次输出，16 次移动，无有效按键。专用头直接从图像预测热图、空目标和格内偏移，采用 24×15 网格。LoRA 以 rank 8 更新视觉 merger.linear_fc2 的等效输出。两个训练分支均用 16 轮 AdamW，学习率 0.0007。第一次试验偏移饱和，两个分支都只命中 2/24。第二次改为线性回归除以 16，仅推理时限幅。使用同一批评测关卡排错，不能作为独立泛化成绩，也无法证明 LoRA 比单独定位头更优。基础模型与专用头的输入缩放和动作接口也不同。

第二轮采用 Ego Lite 截图离线推理，在本机 Chrome 离屏逐条重放全部三组动作。按原点统一游戏区域，核对目标位置、大小、视口和各组游戏区域像素，忽略计分栏和每通道最多 1 级的渲染差异。跨浏览器仅核对场景几何。没有测量连续游戏或端到端延迟。额外种子 7123 和 7190 因服务器内存压力中断，排除在统计外。

## 复现

使用独立空目录，复制 pointer_lab 到其中。沿用服务器 macOS、MLX、mlx-vlm、Pillow、Ego Lite、WorkBuddy 和 ~/.dsh/team-game 下已有的 app 与 lumine2。训练机器使用 ~/modelscope-env/bin/python。每阶段先检查 WorkBuddy 审查结果，给对应的阶段名.txt 写入摘要。审查器仅接收摘要和资源统计，未获准时退出非零。资源保护器独立运行，磁盘少于 45 GiB、当前目录达到 400 MiB、压力值不是 1、已用交换大于 10240 MiB、MLX 采样峰值超过 12 GiB 或存在 STOP 文件时停止。目录上限仅覆盖当前工作目录，MLX 统计不代表全机内存。

```sh
set -e
run_guarded() { script=$1; shift; python3 pointer_lab/limits.py "pointer_lab/$script.py" "$@"; }
echo '{}' > none.json
python3 pointer_lab/review.py preflight
run_guarded play train 37 28 teach
run_guarded play negatives 90 5 none.json
run_guarded play eval 1007 6 none.json
run_guarded play blank 1090 2 none.json
python3 pointer_lab/review.py training
run_guarded base
run_guarded fit
# 已有权重时可单独用 run_guarded infer 重新预测。
for arm in base head merger; do
  run_guarded play "${arm}_eval" 1007 6 "$arm.json"
  run_guarded play "${arm}_blank" 1090 2 "$arm.json"
done
python3 pointer_lab/score.py
python3 pointer_lab/review.py final
```

本机复放使用单独目录，复制 eval、blank、三份动作 JSON 和 pointer_lab，安装 Playwright、Pillow 和 Chrome。运行 python3 pointer_lab/limits.py pointer_lab/chrome.py，再用 python3 pointer_lab/score.py --chrome 复核。复放会重写对应分组的记录。仅将代码纳入版本库。原始截图、模型权重与审查记录保存在本地实验包中。
