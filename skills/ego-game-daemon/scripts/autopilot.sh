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
NODE="${NODE:-/Users/claw/.workbuddy/binaries/node/versions/22.22.2-3/bin/node}"

GAME=""
TOTAL=480          # 总时长（分钟）
ROUND=60           # 单轮时长（分钟）
LOADOUT="off"
TALENTS="on"
AFK="on"
HUD="on"
INTERVAL=""
MODEL=""
HANG=240           # 日志多久没新内容就判定卡死（秒）
GUIDES=""          # 每轮开局是否联网查攻略刷新知识库
DOCTOR="on"        # 每轮结束是否让医生自检自愈（默认开；见下方说明）

usage() {
  cat <<'EOF'
用法: autopilot.sh <game> [--total 分钟] [--round 分钟] [--loadout on|off]
                          [--talents on|off] [--interval 毫秒] [--model 名] [--hang 秒]
                          [--doctor on|off]

  --total    总时长（分钟，默认 480）。用完就收工。
  --round    单轮时长（分钟，默认 60）。每轮结束会写一份 summary。
  --loadout  是否允许自动换装（默认 off；合成永远归玩家）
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
    --afk) AFK="$2"; shift 2 ;;
    --hud) HUD="$2"; shift 2 ;;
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

# 组装 daemon 参数。
# ⚠️ 用 `set --` + `"$@"` 而不是字符串拼接：本沙箱的 shell 是受限 shim，
#    未加引号的变量**不做词分割**，拼成字符串会整个变成一个参数。
set -- "$GAME" --minutes "$ROUND" --loadout "$LOADOUT" --talents "$TALENTS" --afk "$AFK" --hud "$HUD"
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

while [ "$(date +%s)" -lt "$DEADLINE" ]; do
  if [ -f "$RUNS/STOP" ]; then echo "[autopilot] 检测到 STOP，收工"; exit 0; fi

  round=$((round + 1))
  LEFT=$(( (DEADLINE - $(date +%s)) / 60 ))
  echo "[autopilot] ── 第 $round 轮开始（还剩约 ${LEFT} 分钟）"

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
      echo "[autopilot] 第 $round 轮正常结束"
      break
    fi
    MTIME=$(stat -f %m "$LOG" 2>/dev/null || echo 0)
    AGE=$(( $(date +%s) - MTIME ))
    if [ "$AGE" -gt "$HANG" ]; then
      echo "[autopilot] 日志已 ${AGE}s 没有新内容（> ${HANG}s），判定卡死 → 杀掉重起"
      PID=$(cat "$RUNS/daemon.pid" 2>/dev/null || echo "")
      [ -n "$PID" ] && kill "$PID" 2>/dev/null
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
