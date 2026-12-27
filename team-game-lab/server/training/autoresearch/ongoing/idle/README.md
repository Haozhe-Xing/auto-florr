# 空闲研究任务

服务器目录为 ~/.dsh/team-game/training/autoresearch/ongoing 。local.autoplay.lumine-research 由用户会话的 launchd 每 30 秒唤醒检查，忙时直接返回。一个任务在运行时不会并行启动第二个研究任务。每批由 WorkBuddy 项目 Agent 从三款训练游戏选择两款，生成采集方向，Qwen 生成游戏提示词，Lumine2 独立操作本地隔离网页。限时点击留作泛化对照。

## 状态与停止

    cd ~/.dsh/team-game/training/autoresearch/ongoing
    cat idle.json
    tail -20 idle/output.log
    launchctl print gui/$(id -u)/local.autoplay.lumine-research
    touch STOP

删除 STOP 后，下一次空闲检查可继续。后台任务需要服务器用户已登录，AutoPlay 状态接口可访问。启动前须桌面空闲至少 90 秒、CPU 占用不超过 25%、GPU 低于 35%，没有 AutoPlay 游玩、待运行的后台游戏或检测到的本地推理连接。运行中每约 2 秒检查桌面、服务、内存、磁盘和 CPU，发现竞争时让出。系统调用、MLX 算子和浏览器清理可能延迟退出。没有硬件资源隔离保证。

## 数据与验证

每批 8 步，保留画面与动作，记录采样种子、参数及游戏反馈。只有真实得分增加、画面变化、无异常输入并可重复推理的动作才进入去重筛选。无新增时继续采集。上次训练后累计至少 4 条且来自两款游戏，或累计 10 条时再触发 LoRA 对照实验。训练和验证程序保留原版及其复跑校验，拒绝自动发布。查看 runs/sample-*/report.json、pool/records.jsonl 和 runs/编号/report.json。验证集不随新采集自动扩大。

磁盘至少保留 45 GiB，研究目录达到 900 MiB 暂停。内存压力异常、空闲和非活动内存合计少于 24 GiB 时暂停。MLX 峰值保护 18 GiB，研究进程 RSS 峰值保护 24 GiB。内存保护不涵盖所有独立进程。重复帧在同批内硬链接，仅归档通过复查的候选数据。保留旧版本定时配置 previous.plist 供回滚。

从 sample-300003 起，隔离采集的奇数批次使用历史 conservative.safetensors 作为探索策略，偶数批使用原模型。policy.json 保存来源哈希。历史权重不接管正常服务。连续两批都缺少某款训练游戏时，下一批优先补足覆盖。coverage.json 记录实际选择，proposal.json 保留原始建议。未经采纳的交互仅留在 raw/，训练数据以 pool/records.jsonl 为准。采集与正式对照测试的速度不可直接比较。
