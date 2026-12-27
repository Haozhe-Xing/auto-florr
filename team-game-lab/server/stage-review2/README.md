# AutoPlay 阶段记录与验收

在单人网页自主模式、窗口自主模式或 Mineflayer 模型直控中选择 Lumine2，保持 Qwen 开启。打开对应存档后，在目标输入框中使用以下任意一种格式。

- 普通目标会新建独立记录，日志的「阶段记录」指向 JSON 文件，文件中的 slot 可用于续跑。
- `[save=demo] 完成当前关卡` 会为本次计划命名。再次用 save 指定同一名称和目标会替换这份记录。
- `[resume=demo] 完成当前关卡` 从同名记录读取目标、路线、前阶段与证据，重新按画面验收。游戏、目标、当前可用的版本及存档标识必须匹配。无稳定存档 ID 时请为不同进度使用不同名称。不会重放按键，也不会自动加载游戏世界。
- `AUTOPLAY_RESEARCH=0` 可在启动进程前关闭外部检索。检索使用公开游戏名称、版本及玩法关键词。来源来自 Bing RSS，feedDate 仅表示订阅数据中的日期。候选摘要可能无关，引用须匹配原文。无法确定版本和发布时间时请核查来源。

在服务器终端执行 `python3 ~/.dsh/team-game/stage-review2/status.py` 可查看正式及测试进度、训练调度和统一内存。运行时在 AutoPlay 日志中查找「攻略」「Qwen 路线」「阶段」「验收」「阶段记录」。阶段文件保留最近 40 条规划记录和画面哈希，视觉验收属于模型判断。原生动作记录由执行层单独保存。双角色团队流程不经过该单人规划模块。

- 正式计划位于 `~/.dsh/team-game/app/guides/qwen/progress/sessions/`
- 资料缓存位于 `~/.dsh/team-game/app/guides/qwen/progress/guides/`
- 正式应用首轮实测日志位于 `~/.dsh/team-game/stage-review2/verify.log`，优化与续跑实测见同目录 `resume.log`。每局的 native.jsonl 和截图位于以游戏名开头的子目录。smoke.log 属于先前隔离测试，因资源忙主动结束。
- 训练调度位于 `~/.dsh/team-game/training/autoresearch/ongoing/idle.json`，日志为同目录下的 `idle/output.log`。
