# AutoPlay 连续研究

服务器目录为 `~/.dsh/team-game/training/autoresearch/ongoing`。macOS 用户任务 `local.autoplay.lumine-research` 每 21600 秒触发，要求用户会话可用。任务按轮次串行运行。WorkBuddy 随附 CLI 加载项目 Agent `lumine-research`，使用现有 custom-local:auto。Agent 只输出两个采集游戏、研究方向和参数；脚本校验参数后执行。Qwen3.8-Flash-Next 只生成研究用提示前缀。候选均与正式服务隔离。

## 数据与验收
- 采集范围为本机已授权的游戏记录和隔离网页游戏。未接管物理键鼠，不主动开启用户 MC 存档。
- pool/records.jsonl 按真实画面像素去重。legacy 为原数据，converted 将成功的历史输入事件转换为时间片，按键持续时间是估计值。trajectory 记录缺少精确操作时序，单独归档。native 为 Lumine2 原始动作和结果，计分正向变化、前后画面不同且无拒绝输入才可入池。历史扫雷安全翻格不等于逻辑上必然安全。不能由这些动作推断通关能力。
- 每游戏最多取最近 24 条训练、8 条验证。按整款游戏留一，另检查固定验证集。每轮两款采集游戏加一款训练外游戏进行基线和候选对照，固定场景种子，交替运行顺序。实测候选组合使用 LoRA 合并重量化与新提示，无法单独归因。保留有效动作和无效动作供审计。每组仅 6 步，延迟只能作为筛查。
- 任一游戏损失、得分、总体延迟中位数或最慢延迟退化，或初始画面不一致，均不能通过。没有得分增长也不能通过。没有发布路径。
- 用户游玩、内存压力异常、磁盘可用低于 40 GiB、训练进程 RSS 峰值超过 24 GiB、MLX 峰值超过 18 GiB 或项目超过 960 MiB 时停止。保护点按步骤检查，独立浏览器和模型服务占用不计入进程峰值。保留历史文件，达到上限需先归档才能继续。

## 查看和控制
在原服务器用户会话下执行。暂停标记会在下一个检查点生效，取消暂停后等待下个周期。

    cd ~/.dsh/team-game/training/autoresearch/ongoing
    cat state.json
    tail -30 schedule.log
    launchctl print gui/$(id -u)/local.autoplay.lumine-research
    touch STOP
    rm STOP

## 复现
使用服务器原有的 lora1、app、lumine2 和 pool。保留原始模型、依赖、训练样本与代码版本。环境变动时校验会阻止混用不同版本。复现使用已保存的研究提案和提示词，不重新查询模型。固定帧复跑验证输出、权重和损失。实时游戏帧、模型服务响应与延迟会受系统负荷影响，不能逐位复现。

    ./start.sh replay 001

每轮 runs/编号 下可查 agent-request.json、agent-response.json、proposal.json、prefix.json、manifest.json、validation.json、capture.jsonl、live.jsonl、report.json 和资源记录。replay- 开头的目录存放复跑结果。下载包不包含基础权重、WorkBuddy 安装文件或原应用。
