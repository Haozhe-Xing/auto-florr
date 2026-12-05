#!/bin/bash
# autopilot.sh —— 无人值守循环挂机（把"人在旁边一轮轮重启"换掉）
#
# 为什么需要它：daemon.sh 一次只跑**一轮**，到点就自己收尾。
# 要挂一整晚，原本得有人盯着、一轮结束了再手动起下一轮；
# 中途崩了或卡死更是直接就停在那儿了。
# 这个脚本就是把那个"人"换掉：
#   · 一轮正常结束 → 自动起下一轮
#   · 日志长时间没有新内容（卡死）→ 杀掉重起
#   · 进程崩了 → 下一轮照样起来
# 直到总时长用尽，或者你放了 STOP 标记。
#
# 用法：
#   autopilot.sh florr.io --total 480                 # 总共挂 8 小时，每轮 60 分钟
#   autopilot.sh florr.io --total 120 --round 30 --loadout on
#
# 停止：stop-daemon.sh（放 STOP 标记，本脚本下一轮检测到就收工）
set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNS="${HOME}/.workbuddy/ego-game-runs"
NODE="${NODE:-$HOME/.workbuddy/binaries/node/versions/22.22.2-3/bin/node}"

GAME=""
TOTAL=480          # 总时长（分钟）
ROUND=60           # 单轮时长（分钟）
LOADOUT="off"
TALENTS="on"
# ⚠️ 这一组才是**真正生效的默认值**（看门狗的 extraArgs 里没有 --petal-stats，
#    所以下面 `set --` 里那个 `${PETAL_STATS:-on}` 的 fallback **永远不会被触发** ——
#    变量在这里已经被赋成非空值了。改默认值要改这里，改那里没用（2026-09-23 踩到）。
#    开着会每 10 分钟开一次背包、逐朵点开详情面板读数值（VLM 调用增加、换装变慢），
#    换来的是**同稀有度内能按真实强度排**，而不是只看稀有度。玩家 2026-09-23 拍板开启；
#    要临时关：看门狗 extraArgs 里加 "--petal-stats", "off"。
PETAL_STATS="on"
REFLECT="on"
AFK="on"
HUD="on"
# 等级数字用**专用识别器**读屏幕上的那个数字当真值（2026-09-26）：模型回报的 stats.level
# 有系统性误读（像素风的 8 被答成 3，实测占 43%），会被"只能 +1"的跳级护栏当成噪声杀掉。
# off = 退回旧行为（等级只信模型），仅用于对照与排障。
LEVEL_OCR="on"
# 区域分类（2026-09-26 新增）：让模型先把画面切成几个**大块**（底部卡组栏、左上 HUD），
# 像素识别只在块内做。默认 on —— 原来那些搜索带是写死的常量，UI 一改版就**静默**读错位置
# （探不到就回落常量、读不到就报 no_bar，两边都不报错）。采信顺序是
# 模型稳票 → 注册表 fallback（= 原来那段常量）→ 旧默认，所以模型一次都没答对时行为与
# 关闭这一层完全相同。要临时关：这里改 off，或看门狗 extraArgs 里加 "--region-classify", "off"。
#
# 🔴 2026-09-26 追加（玩家定调「降低使用频率、提高模型大小」）：这一层**单独用一个强模型**，
# 且默认**低频**（10 分钟一次、每次最多问 2 次）—— 理由见 daemon.sh 顶部那段实测数据
# （3b 给 deck 的框 0/4 命中且方差极大；122B 4/4 覆盖真值，14~18s）。
# ⚠️ 下面这两个变量的默认值**必须和 daemon.sh 一致**，否则无人值守跑的是另一套配置。
REGION_CLASSIFY="on"
REGION_PROVIDER="local-region"   # providers.json 条目名（= qwen3.5-122b）；传 none 走主 provider
REGION_RETRY=""                  # 空 = 用 daemon.mjs 默认 600000（10 分钟）
REGION_MAX=""                    # 空 = 用 daemon.mjs 默认 2
REGION_TIMEOUT=""                # 空 = 用默认超时；大模型慢就填 MS
# ⚠️ 花瓣栏阈值（判"这一帧在不在局内"）：**已删掉这里的 export，走代码默认 0.011**。
#    这里曾经 export 0.03（2026-09-23，因为当时代码默认 0.04 比局内区间还高）。2026-09-24
#    再查时卡组栏又往下挪了一截，问题变本加厉：**局内每一帧都被判成"不在局内"**，
#    `petal_names` 全被跳过，日志里 `hudFrac:0.0144 / min:0.03` 连着三次一模一样。
#    根因不是阈值而是**取样窗**（黄框现在落在 y 0.83H~0.95H，旧窗只盖到 0.92H）——
#    已把窗下移到 y0.80-1.00 并按真帧重新量出谷底，默认值随之改成 0.011（详见
#    daemon.mjs::hudBarFrac 的长注释）。这行 export 因此成为**历史包袱**：
#    两处各写一个数，下次 UI 一动必然只改一处 → 干脆删掉，只留代码里那一个实测值。
#    临时覆盖仍然可以：`export HUD_BAR_MIN=<值>` 即可（daemon.sh 会透传）。
INTERVAL=""
MODEL=""
HANG=240           # 日志多久没新内容就判定卡死（秒）
GUIDES=""          # 每轮开局是否联网查攻略刷新知识库
DOCTOR="on"        # 每轮结束是否让医生自检自愈（默认开；见下方说明）

usage() {
  cat <<'EOF'
用法: autopilot.sh <game> [--total 分钟] [--round 分钟] [--loadout on|off]
                          [--talents on|off] [--petal-stats on|off] [--interval 毫秒] [--model 名] [--hang 秒]
                          [--doctor on|off]

  --total    总时长（分钟，默认 480）。用完就收工。
  --round    单轮时长（分钟，默认 60）。每轮结束会写一份 summary。
  --loadout  是否允许自动换装（默认 off；合成永远归玩家）
  --petal-stats  只读地扫每朵花瓣的战斗数值（伤害/生命）落盘 petals.json，供配装按真实强度排序（默认 off）
  --afk      是否自动解除挂机检测（默认 on；关掉就会被踢下线）
  --hud      是否做 HUD 进度监控——经验条等级进度% + 卡组花瓣（默认 on）
  --hang     日志超过这么久没写入就判定卡死并重起（秒，默认 240）
  --doctor   每轮结束后让"值班医生"自检：发现退化就会诊自愈、没好就撤回、反复失败就交人。
             默认 on。想纯手动就 --doctor off。

停止：stop-daemon.sh
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --total) TOTAL="$2"; shift 2 ;;
    --round) ROUND="$2"; shift 2 ;;
    --loadout) LOADOUT="$2"; shift 2 ;;
    --talents) TALENTS="$2"; shift 2 ;;
    --petal-stats) PETAL_STATS="$2"; shift 2 ;;
    --region-classify) REGION_CLASSIFY="$2"; shift 2 ;;
    --region-provider) REGION_PROVIDER="$2"; shift 2 ;;
    --region-retry) REGION_RETRY="$2"; shift 2 ;;
    --region-max) REGION_MAX="$2"; shift 2 ;;
    --region-timeout) REGION_TIMEOUT="$2"; shift 2 ;;
    --reflect) REFLECT="$2"; shift 2 ;;
    --afk) AFK="$2"; shift 2 ;;
    --hud) HUD="$2"; shift 2 ;;
    --level-ocr) LEVEL_OCR="$2"; shift 2 ;;
    --interval) INTERVAL="$2"; shift 2 ;;
    --model) MODEL="$2"; shift 2 ;;
    --hang) HANG="$2"; shift 2 ;;
    --guides) GUIDES=on; shift ;;
    --doctor) DOCTOR="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) GAME="$1"; shift ;;
  esac
done

[ -z "$GAME" ] && { usage >&2; exit 2; }
[ -z "${LOCAL_API_KEY:-}" ] && { echo "LOCAL_API_KEY 未设置" >&2; exit 2; }

# 写自己的 pid —— 看门狗 / 自动化靠它判活。
# ⚠️ 不写的话 autopilot.pid 会**一直是旧值**（只被别的工具写过一次），
#    而看门狗读到的就是"已死的 pid"，从而误判"挂机死了"→ 重复拉起一个，
#    两个 autopilot 驱动同一个浏览器页会互相查封对方页面（真实踩过：
#    页面对同一 origin 只留一个会话，双方反复关闭对方 → 起来即崩的风暴）。
mkdir -p "$RUNS" 2>/dev/null
echo $$ > "$RUNS/autopilot.pid" 2>/dev/null

# 组装 daemon 参数。
# ⚠️ 用 `set --` + `"$@"` 而不是字符串拼接：本沙箱的 shell 是受限 shim，
#    未加引号的变量**不做词分割**，拼成字符串会整个变成一个参数。
# ⚠️ `--petal-stats` 这里的默认值是 **on**（2026-09-23 玩家拍板开启），和 daemon.sh 里
#    的 off **不一样**，别照着那边改：无人值守挂机由**本脚本**拼参数，而看门狗的
#    `extraArgs` 里**没有**这一项（它只给了 round/talents/afk/hud/loadout），
#    所以真正生效的就是这个默认值。要临时关掉：显式传 `--petal-stats off`。
#    开着会每 10 分钟开一次背包、逐朵点开详情面板读数值（VLM 调用增加、换装变慢），
#    换来的是**同稀有度内能按真实强度排**，而不是只看稀有度。
set -- "$GAME" --minutes "$ROUND" --loadout "$LOADOUT" --talents "$TALENTS" --petal-stats "${PETAL_STATS:-on}" --reflect "${REFLECT:-on}" --region-classify "${REGION_CLASSIFY:-on}" --afk "$AFK" --hud "$HUD"
# 区域分类的模型与节流（2026-09-26）：默认强模型 + 低频。⚠️ 这三个的默认值在**本文件顶部**，
# 不在这里 —— 受限 shell 的 `:-` 只在变量真的 unset 时才生效，而顶部已经赋过值了。
set -- "$@" --region-provider "${REGION_PROVIDER:-local-region}"
[ -n "$REGION_RETRY" ] && set -- "$@" --region-retry "$REGION_RETRY"
[ -n "$REGION_MAX" ] && set -- "$@" --region-max "$REGION_MAX"
[ -n "$REGION_TIMEOUT" ] && set -- "$@" --region-timeout "$REGION_TIMEOUT"
# 等级读数（2026-09-26）：默认走识别器当真值；只有显式 --level-ocr off 才退回"只信模型"。
set -- "$@" --level-ocr "${LEVEL_OCR:-on}"
[ -n "$INTERVAL" ] && set -- "$@" --interval "$INTERVAL"
[ -n "$MODEL" ] && set -- "$@" --model "$MODEL"
# 上一轮刚写完日志，daemon.sh 的"防重复启动"会拦（它看日志 90 秒内有没有在写），
# 而我们就是要连着起下一轮 —— 所以必须 force。
set -- "$@" --force
[ -n "$GUIDES" ] && set -- "$@" --guides

DEADLINE=$(( $(date +%s) + TOTAL * 60 ))
round=0
echo "无人值守循环挂机"
echo "  game    = $GAME"
echo "  总时长  = ${TOTAL} 分钟（每轮 ${ROUND} 分钟）"
echo "  loadout = ${LOADOUT}   talents = ${TALENTS}   afk = ${AFK}   hud = ${HUD}"
echo "  卡死判定= 日志 ${HANG}s 无新内容"
echo "  停止    = $SELF_DIR/stop-daemon.sh"

# ── 单实例闸门 ────────────────────────────────────────────────────────────────
# 踩过的坑（真实事故 2026-09-19）：daemon 是用 setsid **脱离进程组**起的，而收尾时
# 只 `kill $(cat daemon.pid)` 杀一个 pid —— 脱离会话的子进程（浏览器/在飞的模型调用）
# 照样活着。于是"上一轮还在跑"的同时下一轮又起来了，几十个 daemon 叠在一起：
# 每个都去调模型，模型被压到 50s+，每一步都判定超时，连败 5 次触发 vlm_fail_cap，
# 整轮 steps=0，日志看上去"每几秒重启一次"却查不出原因。
# 所以在起新一轮之前，必须先确认**没有任何 daemon 还活着**。
live_daemons() {
  # ① 进程名（最直接）
  local byps n=0 now m
  byps=$(pgrep -f "daemon\.mjs" 2>/dev/null | wc -l | tr -d ' ')
  # ② "日志最近 20 秒还被写过"兜底 —— pgrep 在受限 shell / 沙箱里可能返回 0，
  #    而日志新鲜度是纯文件系统信号，一定看得见。
  now=$(date +%s)
  for f in "$RUNS"/daemon-*.log; do
    [ -f "$f" ] || continue
    m=$(stat -f %m "$f" 2>/dev/null || echo 0)
    [ "$((now - m))" -le 20 ] && n=$((n + 1))
  done
  [ "${byps:-0}" -gt "$n" ] 2>/dev/null && n=$byps
  echo "$n"
}

wait_no_live_daemon() {
  local n waited=0
  while :; do
    n=$(live_daemons)
    [ "$n" = "0" ] && return 0
    [ "$waited" = "0" ] && echo "[autopilot] ⚠️ 还有 $n 个 daemon 在跑，先等它们结束（多实例叠加会把模型压垮）"
    if [ "$waited" -ge 60 ]; then
      PID=$(cat "$RUNS/daemon.pid" 2>/dev/null || echo "")
      if [ -z "$PID" ] || ! kill -0 "$PID" 2>/dev/null; then
        echo "[autopilot] daemon.pid 已失效但仍有 $n 个残留 daemon → 强制清理"
        pkill -f "daemon\.mjs" 2>/dev/null
        sleep 3
      fi
    fi
    sleep 10; waited=$((waited + 10))
    if [ "$waited" -ge 300 ]; then
      echo "[autopilot] 等了 ${waited}s 仍有 $n 个残留 daemon → 强制清理后继续"
      pkill -f "daemon\.mjs" 2>/dev/null
      sleep 5
      return 0
    fi
  done
}

while [ "$(date +%s)" -lt "$DEADLINE" ]; do
  if [ -f "$RUNS/STOP" ]; then echo "[autopilot] 检测到 STOP，收工"; exit 0; fi

  wait_no_live_daemon

  round=$((round + 1))
  LEFT=$(( (DEADLINE - $(date +%s)) / 60 ))
  echo "[autopilot] ── 第 $round 轮开始（还剩约 ${LEFT} 分钟）"

  ROUND_T0=$(date +%s)
  OUT=$(bash "$SELF_DIR/daemon.sh" "$@" 2>&1)
  echo "$OUT" | tail -4
  LOG=$(printf '%s\n' "$OUT" | sed -n 's|^ *log *= *\(/[^ ]*\.log\).*|\1|p' | head -1)

  if [ -z "$LOG" ]; then
    echo "[autopilot] 没拿到日志路径（daemon 没起来？），30 秒后重试"
    sleep 30
    continue
  fi

  # 等这一轮跑完：日志出现 end 事件 / 判定卡死 / 到总时限
  while true; do
    if [ -f "$RUNS/STOP" ]; then echo "[autopilot] 检测到 STOP，收工"; exit 0; fi
    if grep -q '"event":"end"' "$LOG" 2>/dev/null; then
      # 日志里可能残留上一轮的 end（daemon.sh 因"防重复"拒绝启动时会回显旧日志路径），
      # 所以不能只看日志就认为本轮结束 —— 必须确认 daemon 真的不在了，
      # 否则会退化成"几秒一轮"的空转循环（今天的故障现场就是这样）
      if [ "$(live_daemons)" != "0" ]; then sleep 10; continue; fi
      echo "[autopilot] 第 $round 轮正常结束"
      break
    fi
    MTIME=$(stat -f %m "$LOG" 2>/dev/null || echo 0)
    # ⚠️ 绝对不能用 0 冒充"读不到 mtime"。踩过的坑（真实事故 2026-09-19）：
    #    日志文件还没落盘时 stat 会失败 → MTIME=0 → AGE = now-0 = 十七亿秒 →
    #    每一轮都在几秒内被判"日志 1789813548s 无新内容 → 卡死"，杀进程重起，
    #    几秒一轮地刷，最后叠出几十个孤儿 daemon 把模型压垮（整轮 steps=0）。
    #    正确做法：读不到就以"本轮开始时间"为基准，让 AGE 从 0 正常增长。
    if [ "${MTIME:-0}" -eq 0 ] || [ "$MTIME" -lt "$ROUND_T0" ]; then
      MTIME=$ROUND_T0
    fi
    AGE=$(( $(date +%s) - MTIME ))
    if [ "$AGE" -gt "$HANG" ]; then
      echo "[autopilot] 日志已 ${AGE}s 没有新内容（> ${HANG}s），判定卡死 → 杀掉重起"
      PID=$(cat "$RUNS/daemon.pid" 2>/dev/null || echo "")
      [ -n "$PID" ] && kill "$PID" 2>/dev/null
      # ⚠️ kill 单个 pid 带不走 setsid 起的子进程，必须按名字把整族清干净，
      #    否则残留 daemon 会和下一轮抢模型/浏览器（见上面 wait_no_live_daemon 的说明）
      pkill -f "daemon\.mjs" 2>/dev/null
      sleep 3
      break
    fi
    [ "$(date +%s)" -ge "$DEADLINE" ] && break
    sleep 15
  done

  [ "$(date +%s)" -ge "$DEADLINE" ] && break

  # 一轮结束（或卡死杀了重起）→ 让值班医生自检一轮。
  # 它做的事：先给上一味药结账（症状没了就保留、没好就撤回），再对当前日志诊断、必要时下新方。
  # 一切改动落在覆盖层（overrides.json），源码 games.json 不动，且每种药都有回滚方案 —— 出错也不怕。
  if [ "$DOCTOR" = "on" ]; then
    DOCTOR_DIR="${HOME}/.dsh/skills/florr-doctor/scripts"
    if [ -f "$DOCTOR_DIR/doctor.mjs" ]; then
      echo "[autopilot] 值班医生自检中…"
      DOUT=$(bash -c "cd '$DOCTOR_DIR' && '${NODE:-node}' doctor.mjs once --no-images" 2>&1)
      echo "$DOUT" | grep -E '"phase"|"type"|"effect"|diagnosis' | head -8
    fi
  fi

  [ "$(date +%s)" -ge "$DEADLINE" ] && break
  echo "[autopilot] 5 秒后起下一轮"
  sleep 5
done

echo "[autopilot] 总时长用尽（${TOTAL} 分钟），共跑 $round 轮"
