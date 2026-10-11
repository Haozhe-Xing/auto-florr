#!/usr/bin/env bash
# open-dashboard —— 在浏览器里打开 florr 挂机实时面板。
#
#   open-dashboard.sh [port]
#
# 做两件事：
#   1. 确保面板在跑（转给 dashboard.sh，已在跑就只拿地址）
#   2. 用 dsh 自带的 ego lite 浏览器打开 http://127.0.0.1:<port>/
#      （没有 ego lite 就退回系统默认浏览器 / xdg-open）
#
# 这是「在 dsh 界面里打开挂机面板」的可靠入口：在 dsh 里说
# 「打开挂机面板 / 给我开个面板窗口」就会触发本脚本。无需重启 dsh，
# 比侧边栏固定标签（要重启才加载）更稳，作为主入口使用。
set -u

REAL="$(cd "$(dirname "$0")" && pwd)"
PORT="${1:-8787}"
RUN_URL=""
# 🔴 2026-10-02：日志提示原来写死 ~/.workbuddy/ego-game-runs —— 面板一旦跑到别的 runs 目录
#    （四路隔离 / dsh 自留地），这条提示就把你往错的目录指。统一跟 locations.sh 同口径。
RUNS="${EGO_RUNS_DIR:-${DSH_RUNS_DIR:-$HOME/.dsh/florr-runs}}"

if [ ! -f "$REAL/dashboard.sh" ]; then
  echo "没找到 $REAL/dashboard.sh（先装 web-game-autoplay 专家）" >&2
  exit 1
fi

# ── 1. 确保面板在跑 ───────────────────────────────────────────────
RUN_URL="$(bash "$REAL/dashboard.sh" florr.io "$PORT" 2>&1 | grep -o 'http://127\.0\.0\.1:[0-9]*/' | head -1)"
if [ -z "${RUN_URL:-}" ]; then
  echo "面板没起来，看日志： $RUNS/dashboard.log" >&2
  exit 1
fi
echo "面板已在跑： $RUN_URL"

# ── 2. 打开浏览器 ─────────────────────────────────────────────────
if [ -d "/Applications/ego lite.app" ]; then
  echo "用 ego lite 打开面板…"
  open -a "ego lite" "$RUN_URL"
elif command -v xdg-open >/dev/null 2>&1; then
  xdg-open "$RUN_URL"
elif command -v open >/dev/null 2>&1; then
  open "$RUN_URL"
else
  echo "没找到可用浏览器，请手动打开： $RUN_URL"
fi
echo
echo "面板 1.5 秒自刷新：实时画面 / 状态灯 / 本轮步数·等级·死亡 / 事件流 / 累计战绩。"
echo "（侧边栏固定「挂机面板」标签需重启 dsh 才加载；此命令随时可用、无需重启。）"
