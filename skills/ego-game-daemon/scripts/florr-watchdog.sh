#!/bin/bash
# florr 看门狗：autopilot / daemon 挂了就拉回，不靠 launchd。
#
# 为什么需要它：agent 环境连不上 launchd（launchctl bootstrap 一律 exit 5），
# 长驻只能靠"自己跑着的循环"。它覆盖的是**崩溃/被杀/卡死**这一类；
# 真正"重启机器后自动起"仍然要走 launchd（见同目录的 install-launchd.sh）。
#
# 判活口径跟 autopilot.sh 保持一致（🔴 只看日志推进，别信 pid）：
#   pid 文件里存的是 bash 包装壳，杀掉它 daemon 还活着；反过来也一样不能信。
#   → 于是判据就是 daemon-*.log 的 mtime，停 > STALE 秒 = 该拉回了。
#
# 🔴 拉回之前先清场：spawn 出来的 daemon 是 <...>/ego-browser nodejs，
#    `pkill -f daemon\.mjs` 从来没匹配对过（代码在重定向输入里，不进 cmdline），
#    残留不清会和新 daemon 抢同一个浏览器页面（#28）。这里统一走 killer.sh（跟着仓库走）。
#
# 🔴 别重复拉：日志已经在新推进 = 有人（自己/launchd）在管，直接睡。

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

RUNS="${FLORR_RUNS:-$HOME/.ego-game/runs}"
# killer.sh 跟着仓库走；找不着也不硬崩（下面 [ -x ] 那一句会跳过清场）。
KILLER="$SELF_DIR/killer.sh"
[ -x "$KILLER" ] || KILLER="${FLORR_KILLER:-}"
LAUNCH="$SELF_DIR/florr-autopilot-launch.sh"
STALE=300          # 日志超过这么多秒没新内容 = 认为挂了
LIMIT=43200        # 最多拉回这么多次（一个月量级），防止无限重启刷日志

echo "[watchdog] start  runs=$RUNS  stale=${STALE}s"

n=0
while true; do
  sleep 60
  LOG="$(ls -t "$RUNS"/daemon-*.log 2>/dev/null | grep -v '\.old-' | head -1)"
  if [ -z "$LOG" ]; then
    echo "[watchdog] $(date +%H:%M:%S) 还没有任何日志 → 先拉一次"
  else
    M=$(stat -f %m "$LOG" 2>/dev/null || echo 0)
    # stat 读不到（文件刚被移走）时以 0 冒充会导致下一轮立刻误判"挂了"，
    # 这里直接认"读不到 = 没在推进"，让它再等一轮。
    NOW=$(date +%s)
    AGE=$(( NOW - M ))
    if [ "$M" -eq 0 ] || [ "$AGE" -lt "$STALE" ]; then
      continue   # 还活着（或读不到），什么都不做
    fi
    echo "[watchdog] $(date +%H:%M:%S) 日志 ${AGE}s 没新内容 → 拉回"
  fi

  [ -x "$KILLER" ] && bash "$KILLER"
  sleep 3
  if [ "$n" -ge "$LIMIT" ]; then
    echo "[watchdog] 已拉回 ${n} 次，到上限，停手（人工看看）"; exit 1
  fi
  n=$(( n + 1 ))
  # 🔴 **不能写 `setsid`**：本沙箱里 `setsid` **根本不存在**（command -v 为空，
  #   2026-10-01 重拉时实测报 `setsid: command not found`）。写上去的后果特别阴 ——
  #   看门狗照样每隔 60s 醒来、照样打印"已拉回 autopilot"，而**那一行从来没执行过**，
  #   挂机就一直空着，日志里只有这一句自欺欺人的"已起"。
  #   本脚本自己是常驻后台任务（父进程还在，子子进程跟着它活着），
  #   所以直接 `&` + `disown` 就够了：不需要再脱离进程组。
  bash "$LAUNCH" >/dev/null 2>&1 &
  disown 2>/dev/null || true
  echo "[watchdog] 第 ${n} 次拉回：已起 autopilot（wait 90s 后看日志）"
  sleep 90
  LOG="$(ls -t "$RUNS"/daemon-*.log 2>/dev/null | grep -v '\.old-' | head -1)"
  if [ -n "$LOG" ]; then
    AGE=$(( $(date +%s) - $(stat -f %m "$LOG" 2>/dev/null || echo 0) ))
    if [ "$AGE" -lt "$STALE" ]; then
      echo "[watchdog] ✅ 拉回成功（${AGE}s 前有新内容）"
    else
      echo "[watchdog] ❌ 拉回后日志仍 ${AGE}s 没动静 —— 现场比预见复杂，交给人工"
    fi
  fi
done
