#!/bin/bash
# regress-gate.sh —— 部署前回归闸门。
#
# 为什么要有：2026-09 连续踩了好几轮"代码改完没测就重启 → 线上静默降级效率"
# （天赋点花不出去、强卡掉进副槽、menu 误读白丢一局）。这条闸门把能离线跑的
# 回归套件一次性跑完，任一红就非零退出，拦在"重启/发版"之前。
#
# 用法：
#   bash regress-gate.sh            # 跑全部离线套件；全绿 exit 0，有红 exit 1
#   bash regress-gate.sh --quiet    # 只打印失败摘要
#
# 设计约束：
#   · 只跑**离线**套件（不依赖真实 VLM / API key），所以快且确定性好。
#     -live 类套件（test-*-live）要真模型、会间歇性变红，故意排除。
#   · 每个套件独立计 exit code，互不拖累；一个崩了不影响其它套件的结果汇总。
#   · 这套件清单若新增离线套件，直接往下面的 SUITES 里加。

set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE="${EGO_NODE:-$(command -v node || echo node)}"
QUIET=0
[ "${1:-}" = "--quiet" ] && QUIET=1

# 离线、确定性、部署前必过的套件
# test-dashboard 走的是 node → 本地 python3 调 dashboard.py::health_check（见 dashboard-alerts.py），
# 它钉的是"静默退化"的告警规则本身 —— 2026-09-21 那些规则因为判据被读数误读掩盖而漏报过一次。
# ⚠️ 最后一项是**绝对路径**：test-petal-census 住在兄弟 skill `petal-census/` 里
#    （它是独立 skill，但复用本 skill 的像素能力，两边必须一起过闸）。
#    以 "/" 开头的条目按绝对路径解析，其余按本目录解析 —— 这样跨 skill 的套件也能进同一道闸。
# test-petalnames = 认名投票表（2026-09-24 新增，15 套）。它钉的是"多帧投票 + stable 门槛"
#   这套判定规则：哪些名字能进决策、哪些因为自相矛盾两边都不计票、平票怎么选才确定。
#   注意它**不进线上样本**（真模型那部分属于 -live 套件），只保证 Voting 层不退化。
# test-sidetasks = 旁路任务队列（16 套）。认名/区域命名与决策并行之后，"关键路径到底等不等"
#   这件事全靠这几条断言兜着 —— 并行退化成串行是不会报错的（事件照发、结果照常），
#   只让每步多等一次模型往返。所以它同时也要守住"并行边界"：会改页面的任务不许进来。
# test-ocr = 专用文字识别层（17 套，2026-09-25 新增）。它钉死的是"卡名到底由谁来认"：
#   专用识别器（macOS Vision）的读数必须压过模型的读数、读全时一次模型都不许调、
#   无识别器时行为与旧版一致。这些都是**静默**规则 —— 破了不会报错，只会让名字重新变糊，
#   所以必须有离线断言兜着。真识别器缺失时它自己会跳过真帧那一段（不算失败）。
# test-colorvec = 颜色的向量空间（19 套，2026-09-27 新增，用户定调"颜色不再考虑具体的名字，
#   而是通过转为 RGB 的向量在向量空间中找相似"）。它钉死三条实测标定（原始 RGB 不归一化 /
#   最近邻不做聚类 / 判据是边距）+ 锚点准入三道闸 + 落盘回装。
# test-planner = 作战计划层（20 套，2026-09-27 新增，用户定调"决策这种频率不高的都用 122B"）。
#   它钉死：坏形状的计划一律拒收（出界坐标不夹回、像素坐标不猜回）、注入块带保命让位条款、
#   重规划触发（到期/换命/换打法）与失败退避（别拿 122B 当心跳）。
#   这些全都是**静默**性质：破了不会报错，只会让操控层拿着坏计划/旧计划跑。
# test-layout = 区域分类层（18 套，2026-09-26 新增，用户点题"UI 改变导致像素错位"）。
#   模型先把画面切成几个大块，像素识别只在块内做。它钉的是三条**性质**：
#     ① 退化等价 —— 模型一次都没答对时，采信的框逐字等于原来那段写死的常量；
#     ② 不许半途采信 —— 单帧/抽风帧/跨视口的框都不能生效；
#     ③ 闭环 —— 模型框在框里认不出东西就撤掉退回常量。
#   上线当天它就抓到两个"整层形同虚设"的真 bug（见本 skill 的 MEMORY/日志）：
#     采信了模型框、却把探测到的位置又吸回旧常量；以及贴着搜索带边缘的假缝让两排缝数对不上。
# test-tab = dsh 侧边栏「挂机面板」tab 插件（18 套，2026-09-28 新增，相对路径条目）。
#   它钉的是两条**静默**性质：① tab 契约 —— registerTab 的字段名拼错不报错，只是 tab
#   不出现；sandbox 少了 allow-same-origin 会让面板 fetch 落到不透明源 → 整页白屏。
#   ② 安装器幂等 + 旧块迁移 —— 同一个 Loader 条目 id 出现两次是 'duplicate loader
#   entry id'，**dsh 直接起不来**（launchd 还会反复重试），所以早先手工装的那套旧标记
#   必须是「迁移」而不是「再插一条」。用临时副本验证，不动真身 ~/.dsh。
#   ⚠️ 这条走相对路径：只在仓库里跑得到（extras/ 不随技能分发），装到技能目录时是 SKIP。
# test-instruct = 玩家指令通道（34 套，2026-09-28 新增，dsh 对话 → 决策模型的写方向）。
#   它钉的是几条**静默**性质，破了不报错：① 让位条款 —— 玩家指令再急也不能压过保命，
#   少了这句"去沙漠"就可能让它半血硬穿怪堆；② TTL 是硬约束 —— 过期后 block() 必须为空，
#   否则一条忘了撤的指令会把模型**永久**往一个方向拧（这条通道最容易出的事故）；
#   ③ 状态机要真**落盘**（面板/CLI 才看得到回执），不是只在内存里变。
# test-baginventory = 背包卡牌统计（2026-09-29 新增，用户报"卡牌统计有误"）。它钉死三件事：
#   ① 数量必须读格子右上角的 xN 徽标（旧实现数格子，292 被数成 14）；
#   ② 稀有度必须按**格子底色逐格**读，不采信模型按分区标题的推断（实测底部「稀有」行的
#      玉米/重被模型判成下一区的「罕见」）；
#   ③ 清单是**可滚动**的，一屏只是切片 —— 从顶翻到底才敢宣称读全（滚不动就必须报未覆盖）。
#   三条都是"不报错但数字系统性偏错"的静默故障，只能靠离线断言兜住。
# test-autopilot = autopilot.sh 的**单实例闸门**（28 套，2026-10-01 新增）。它钉死的是
#   "现在到底有几个 daemon 在跑"这个判断本身 —— 因为 2026-10-01 两个 daemon 并发跑了 8 分钟，
#   两套决策循环同时抢一个浏览器、同时打同一个模型网关，且**全程不报错**，只是静默降级。
#   两个缺陷都有断言：① 判活窗口 20s 太短（实测 decision 间隔 max=228.5s，9.7% 的间隔 > 20s）；
#   ② 只看 .log 不看 .jsonl（而 pgrep 在本沙箱里永远返回 0，判活全押在文件新鲜度上）。
#   还钉住反过度修正：窗口放宽后必须排除"本轮自己"的产物，否则每轮白等 4~5 分钟。
# test-talenttree = 天赋作用知识（2026-10-01 新增，53 套）。它钉的是「决策模型在点天赋时
#   知道自己在点什么」这件事本身：chooseTalentNode 原先只给模型「候选 i 在画面 (x%, y%)，
#   颜色三档」，模型只能按坐标盲选 —— 「保守求生」和「极限输出」在它的 prompt 里长得一模一样。
#   本套件锁三条：① laneOf 认不出就返回 null，绝不硬猜支路（天赋树随版本重排，猜错是静默 wrong）；
#   ② describeNode 认不出时返回 null，review 层自动退回「只报位置」而不是编一句作用；
#   ③ laneHint 速查表里的每条 lane 都必须有 tag 和 effect，不能有空壳条目骗过长度断言。
#   另有一条源码契约：review.mjs 必须真的 import talenttree，否则这份知识只活在测试里。
# test-ops = 运维脚本（daemon-restart.sh / watch-deck.sh）的**源码契约**（2026-10-01 新增，28 套）。
#   这两份脚本第一次实跑就各炸一个"不报错、只是 quietly 做错"的 bug（node -e 裸 return 让判定静默
#   退化成假绿；启动器判定写成 -x 而它其实是 644 → 删了 STOP 却没拉起来 = 挂机凭空空窗），而它们跑
#   真帧才能发现问题、纯靠人肉实跑。所以钉的是源码级契约 —— 踩过的坑逐条变断言。
# test-cfgknobs = shell 环境变量 → daemon.sh heredoc → runDaemon(cfg) 的**端到端**契约（18 套，
#   2026-10-02 新增）。前 30 套钉的都是"模块内部"的行为，唯独这一条钉的是**启动器通到 cfg 的那段
#   shell 管道** —— daemon.sh 是未加引号的 heredoc，环境变量在 shell 展开时就被写进 .mjs，
#   展开不成功不会报错、只会静默拿不到那个数（"?? " 陷阱、新增 cfg 项忘了透传、heredoc 里手滑
#   写了反引号或 # 注释，全是这类）。所以这里把 heredoc 正文原样交给 bash 展开，SKILLS_ROOT /
#   SELF_DIR 指到一个桩 daemon.mjs（runDaemon 把收到的 cfg 打到 stdout），真跑一遍再断言。
# test-flagalign = 启动器三层的**开关契约 + 清场边界**（2026-10-02 新增，16 套）。
#   它钉两条都不报错、只会 quietly 做错的性质：
#     ① 开关集合对齐 —— autopilot 现在对未知开关 exit 2，只认白名单。于是风险翻了个面：
#        看门狗/手工调用里任何一个 daemon 支持、autopilot 没接的开关（--level-ocr / --bag-inventory
#        都属此类）会被当场拦死，daemon 起不来 ⇒ .log 永不生成 ⇒ 看门狗只按 .log 的 mtime
#        判定"300s 没动"再拉一次 ⇒ 每 5 分钟死一次的循环。
#        所以调用点实际用了哪些 flag、autopilot 转发给 daemon 的哪些 flag 都必须有人盯着。
#     ② 清场边界 —— 两路并存（florr-runs / florr-runs-rsi 互为前缀），而 `pkill -f` 是**子串**
#        匹配：裸 `pkill -f "$RUNS"` 会把对手路一起杀，两路轮流互掐；同一模式还会匹配到
#        调用它的那个 shell 自己（stop-daemon.sh 实测把自己打出 `RUNS: unbound variable`）。
#        现在两边都收窄成 `$RUNS/` + 路径边界 + 具体文件名，并用两条真 dummy 进程做正向/负向验证。
# test-bfstandard = 「用 betterflorr 作为标准」的口径（2026-10-04 新增）。它钉三件从
#     Crystal-awa/old_betterflorr 真代码里抄回来的事实：① 等级读数 = 锚点 'Lvl' + 紧跟抽数，
#     抽不到就 null；② 服务端协议**没有** level/rarity/inventory/xp 字段（别再去协议里翻，
#     也别把"协议没这字段"当 bug 修）；③ `preventMultiLoginStatus` 是唯一能自动发现"被顶号"
#     的协议消息 —— 正好对应「不要开两个 florr」那条硬约束的自检口。
SUITES=(test-talents test-talenttree test-loadout test-afk test-monitor test-strategy test-rl test-xp test-zones test-zonenav test-focus test-policy test-daemon test-knowledge test-review test-prompts test-dashboard test-zone test-petalstats test-baginventory test-petalnames test-reflection test-sidetasks test-ocr test-layout test-colorvec test-planner test-instruct test-autopilot test-ops test-cfgknobs test-flagalign test-noworkbuddy test-bfstandard test-bf-recognition test-bfread "../../petal-census/scripts/test-petal-census" ../../../extras/dsh/florr-dashboard/test-tab)

pass=0; fail=0; failed_names=()
for s in "${SUITES[@]}"; do
  if [ "${s#/}" != "$s" ]; then f="$s.mjs"; else f="$SCRIPT_DIR/$s.mjs"; fi
  [ -f "$f" ] || { echo "SKIP  $s (文件不存在)"; continue; }
  # 日志名用 basename：绝对路径条目里带 "/"，直接拼进 mktemp 模板会指向不存在的子目录。
  sname="$(basename "$s")"
  # 🔴 模板里必须带 $$（+随机位）：原来写死 `/tmp/regress_${sname}_XXXX.log`，同一套件跑第二遍
  #    就 `mktemp: mkstemp failed … File exists` → `$out` 为空 → 重定向到空名 → 这一套被
  #    **误判成 FAIL**（实测 test-loadout：同一份代码，首次 31/0 全绿，第二轮就红一个），
  #    属"看门狗报假警"，会白白挡住发版。
  out=$(mktemp /tmp/regress_${sname}_$$_XXXXXX.log 2>/dev/null)
  [ -n "$out" ] || out="/tmp/regress_${sname}_$$_${RANDOM:-0}.log"
  : > "$out" 2>/dev/null || { fail=$((fail+1)); failed_names+=("$s"); echo "FAIL  $s  (临时日志建不出来)"; continue; }
  if "$NODE" "$f" >"$out" 2>&1; then
    pass=$((pass+1))
    summary=$(grep -E "全部通过|结果:" "$out" | tail -1)
    [ "$QUIET" = 0 ] && echo "PASS  $s  ($summary)"
  else
    fail=$((fail+1)); failed_names+=("$s")
    echo "FAIL  $s  (exit=$?)"
    # 打出失败断言，方便定位
    grep -E "✗|失败|Error|AssertionError" "$out" | head -8 | sed 's/^/        /'
    echo "        ↳ 详见 $out"
  fi
  rm -f "$out"
done

echo "────────────────────────────────────"
echo "回归闸门：$pass 通过 / $fail 失败 / 共 ${#SUITES[@]} 套件"
if [ "$fail" -gt 0 ]; then
  echo "❌ 闸门拦截：以下套件红了，先修再部署 -> ${failed_names[*]}"
  exit 1
fi
echo "✅ 闸门通过：可以安全重启 / 发版"
exit 0
