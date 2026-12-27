# Lumine2 研究记录

服务器工作目录为 ~/.dsh/team-game/training/autoresearch 。实验使用 WorkBuddy 随附的 Agent CLI，按项目配置加载 lumine-research。使用已有 custom-local:auto，本次研究会话实际路由到 qwen4-35b-a3b-omlx。提示词实验单独使用 qwen3.8-flash-next。未创建后台定时任务。

## 在原环境复现
保留服务器目录和同级 lora1 数据集及模型。该归档包含实验记录和脚本，未分发模型、历史训练集和 WorkBuddy 会话上下文。environment.json 固定本次模型分片、特征、数据和脚本摘要。verify.py 在复跑前检查这些摘要、平台和主要依赖版本。模型运行速度会随负载变化。

    cd ~/.dsh/team-game/training/autoresearch
    export PATH="$HOME/modelscope-env/bin:/opt/homebrew/bin:$PATH"
    python verify.py train
    python verify.py prompt 6adfa3e1c5c31845bf28d60ce317604ea5ac2290dc838cde5c88d8ad4a7a2686
    python compare_replay.py

训练复跑读取每轮保存的提案，逐组核对留一损失与已生成的候选权重。提示词复跑按 manifest 固定原文、候选、样本与顺序，不重新调用 Qwen。时间不参与一致性判定。样本来自旧版历史轨迹，部分旧任务含按键说明。精确匹配只检验动作是否与单一参考完全一致，不能替代游戏成绩。

## 新实验
./run.sh 启动两轮以内的串行搜索，分别最多两组参数。创建 STOP 文件会在下一次资源检查退出。脚本限制研究 Agent 只能提出参数。每轮在独立目录保留记录，未通过留一验证的候选提前结束。第一轮额外做了诊断性实测。脚本不会自动发布模型或提示词。浏览器实测依赖本机 Ego Lite，种子固定，实时画面和耗时可能不同。门槛包含各游戏留一损失、验证损失、延迟中位数和 P95、游戏得分及起始画面可比性。
