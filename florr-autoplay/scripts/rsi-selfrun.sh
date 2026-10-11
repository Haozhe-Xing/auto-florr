#!/bin/bash
# rsi-selfrun.sh —— RSI 挂机「自己运行」包装（替代 florr-watchdog.sh）。
#
# 为什么不用看门狗了：
#   florr-watchdog.sh 是一条**常驻后台循环**，每隔 60s 判断 daemon 日志是否还新鲜，
#   不新鲜就杀掉当前的 autopilot/daemon 再拉起一个新的。问题在于——这条看门狗本身是被
#   沙箱以「受限」方式拉起来的，它的孙进程（autopilot → daemon.sh → ego-browser nodejs）
#   在跑出第一轮的那个工具调用窗口之后，做子进程孵化时会撞上
#   「Brokered program policy check unavailable」，于是 daemon 永远起不来，
#   autopilot 卡在「没拿到日志路径 → 30s 后重试」里空转（本次现场就是这么空窗了 21 小时）。
#
#   修法（见工作记忆 / ego-game-daemon 技能注释）：**这种常驻监督器必须用
#   dangerouslyDisableSandbox 起**——它们语义上不能在沙箱里跑。于是本脚本就是那个
#   「自己跑着的循环」，但它被以外层 unsandboxed 的方式拉起一次，整棵进程树都带孵化授权，
#   ego-browser nodejs 不再报 brokered policy，挂机就一直能续上。
#
# 职责边界（和看门狗一致，但更简单）：
#   · autopilot.sh 一轮正常结束 / 卡死 / 崩了 → 本脚本 5~30s 后拉起下一轮；
#   · autopilot.sh 自己只管「单轮内的自愈」（判活 / 杀旧的 / 起新的 / 体检），
#     它不退出（--total 999999），所以正常情况本脚本几乎不会触发重拉，只是个兜底；
#   · 检测到 STOP 就同步收工（人要让这条路歇着）。
#
# 单实例：起之前先按 autopilot.pid 清掉本路残留，绝不起两个 autopilot 抢同一页。
set -u

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNS="${EGO_RUNS_DIR:-/Users/claw/.dsh/florr-runs-rsi}"
AUTOPILOT="$SELF_DIR/autopilot.sh"

# —— 取密钥（bash 安全，不 source zshrc）——
KEY="$(grep -E '^export LOCAL_API_KEY=' "$HOME/.zshrc" 2>/dev/null | head -1 | sed -E 's/^export LOCAL_API_KEY="?([^"]*)"?$/\1/')"
if [ -n "$KEY" ]; then
  export LOCAL_API_KEY="$KEY"
elif [ -z "${LOCAL_API_KEY:-}" ]; then
  echo "[rsi-selfrun] ERROR: 未能取得 LOCAL_API_KEY（~/.zshrc 没有，环境变量也没有）" >&2
  exit 1
fi

# —— PATH：node 自己在的目录优先，其次常见 bin；ego-browser 在 ~/.local/bin ——
NODE_DIR="$(dirname "$(command -v node 2>/dev/null || echo /usr/bin/node)")"
export PATH="$NODE_DIR:/opt/homebrew/bin:$HOME/.local/bin:$HOME/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

# 运行目录：autopilot.sh 经 locations.sh 的 resolve_runs 读这个变量决定落哪。
export EGO_RUNS_DIR="$RUNS"
export FLORR_RUNS="$RUNS"

mkdir -p "$RUNS"
echo "$$" > "$RUNS/rsi-selfrun.pid"

cleanup_stale() {
  # 起新一轮之前，先按 autopilot.pid 清掉本路可能还活着的旧 autopilot。
  # （daemon 残留交给 autopilot.sh 自己的 wait_no_live_daemon 处理，不在这里重复造轮子。）
  AP="$(cat "$RUNS/autopilot.pid" 2>/dev/null || echo "")"
  if [ -n "$AP" ] && kill -0 "$AP" 2>/dev/null; then
    kill "$AP" 2>/dev/null && echo "[rsi-selfrun] 清掉旧 autopilot pid=$AP"
    sleep 3
  fi
}

echo "[rsi-selfrun] 启动  runs=$RUNS  autopilot=$AUTOPILOT"

while true; do
  # STOP 在位 → 人要让这条路歇着，本脚本也同步收工（不要在 STOP 上死循环空转）。
  if [ -f "$RUNS/STOP" ]; then
    echo "[rsi-selfrun] STOP 在位，收工"
    rm -f "$RUNS/rsi-selfrun.pid"
    exit 0
  fi

  cleanup_stale

  echo "[rsi-selfrun] $(date +%H:%M:%S) 起 autopilot（rsi 路）"
  # 🔴 这一串开关与旧看门狗的拉起命令逐字一致（那是线上验证过能跑的那份）：
  #    --petal-stats off / --bag-inventory on / --region-classify on / --region-provider local-region
  #    / --doctor on / --ui-probe on --ui-probe-keys obs,stance,field。
  #    autopilot.sh 有「未知开关直接 exit 2」的硬闸，所以只能传它认的，不能随手加。
  #    本脚本本身被外层 unsandboxed 拉起，autopilot → daemon.sh → ego-browser nodejs
  #    整条链都带孵化授权，不会再撞 brokered policy。
  bash "$AUTOPILOT" florr.io \
    --total 999999 --round 60 \
    --loadout off --talents on --petal-stats off \
    --bag-inventory on \
    --reflect on --afk on --hud on \
    --region-classify on --region-provider local-region \
    --doctor on \
    --ui-probe on --ui-probe-keys obs,stance,field \
    >> "$RUNS/rsi.autopilot.log" 2>&1
  rc=$?

  if [ "$rc" -eq 0 ]; then
    # autopilot 干净退出（只可能是 STOP 或到点；--total 999999 不会到点）→ 同步停下。
    echo "[rsi-selfrun] $(date +%H:%M:%S) autopilot 干净退出 rc=0 → 收工"
    rm -f "$RUNS/rsi-selfrun.pid"
    exit 0
  fi

  echo "[rsi-selfrun] $(date +%H:%M:%S) autopilot 异常退出 rc=$rc，30s 后重起"
  sleep 30
done
