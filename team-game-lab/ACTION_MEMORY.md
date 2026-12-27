# Lumine2 的本地示范引导

AutoPlay 的内置网页游戏在存在 `~/.dsh/team-game/training/batch01/train.jsonl` 时使用这条推理路径。只安装自己审核过的示范库。设置环境变量 `AUTOPLAY_ACTION_MEMORY=0` 可切回旧流程。每个角色使用独立的本地 MLX 进程，语言层临时量化为 4 位，输出层为 8 位。无需改写模型权重文件。MC 和在线游戏保持原路径。

## 工作方式

1. Qwen 仍负责规划。只有 play 任务使用示范，wait 不发送输入，recover 走原有流程。
2. 开始时最多读取训练文件前 1500 行。记录需含 images 的第一帧、messages 末条的 Lumine2 动作。鼠标示范还需在首条消息的当前目标段提供起始指针坐标 `[x, y]`。不读取验证集。
3. 当前截图与示范缩略图按平均绝对像素差排序。仅保留同尺寸且画面接近的示范。点击和拖动还需局部图像匹配，用匹配位置和实际指针重算相对位移。无法匹配时不加分。检索不使用游戏名、得分、DOM、棋盘状态或目标列表。
4. 在 Lumine2 的下一词元分数上对最多三个候选前缀给予有限加分。模型仍可以保持空动作或走非候选路径。选中匹配的非空前缀后，后续解码限制在对应的完整候选中，防止位移数字拼接和按键缺失。输出仍通过原动作解析和输入白名单。
5. Ego Lite 每轮重连后先恢复指针，持续按下左键的拖动分成多段。若动作返回时游戏已经结束，丢弃过时的游玩输入。

## 复测

在已配置 Ego Lite、MLX 和 AutoPlay 的服务器上，从代码目录执行以下命令。输出目录必须是新目录。旧版基线需要原有的 8909 服务。

```sh
python3 bench_actor.py before --seed 8347
python3 bench_actor.py improved --seed 8347 --memory ~/.dsh/team-game/training/batch01
```

要单独测量解码引导的贡献，可在另一个终端运行以下第一条命令，等待服务就绪后依次运行后两条。测完关闭测试进程。

```sh
~/modelscope-env/bin/python compact_act_server.py --port 8939 --memory ~/.dsh/team-game/training/batch01
python3 bench_actor.py control --strength 0 --seed 8347
python3 bench_actor.py guided --strength 12 --seed 8347
```

脚本固定网页随机种子和目标文字以隔离规划变化，每款默认两步，终局提前结束。分别检查 results.jsonl 的 valid、command、after.sent 和实际得分。sec 仅计推理请求耗时。实时游戏的计时和帧率没有冻结，自动增长的距离不能作为操作成功的证据。

示范来自同一批游戏。固定画面可能与训练图片相同，相似界面也可能有不同目标。当前检索只看视觉相似性，键盘示范尤其容易在不同局面下误用。分辨率变化、陌生界面或缺少示范时仍可能返回空动作。短测只能说明这些布局上的表现。
