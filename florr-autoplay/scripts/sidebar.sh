#!/usr/bin/env bash
# ── 发布时注入：本 skill 的根与能力层（vendor/）───────────────────────────
SKILL_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SKILLS_ROOT="$SKILL_ROOT/vendor"
# sidebar.sh —— 把挂机面板放进 dsh 侧边栏。
#
#   sidebar.sh [port]
#
# 做两件事，都幂等：
#   1. 起面板（转给 dashboard.sh，已在跑就只拿地址）
#   2. 把 127.0.0.1:<port> 写进侧边栏的**回环地址白名单**
#
# 第 2 步是必须的：dsh-better-sidebar 的内嵌浏览器默认**拦掉一切本机地址**，
# 地址栏会直接拒绝 localhost / 127.0.0.1。它的 `browserAllowedLoopback` 就是白名单，
# 默认空 —— 不加这一条，面板在侧边栏里根本打不开。
set -u

S="$(cd "$(dirname "$0")" && pwd)"
REAL="$SKILLS_ROOT/ego-game-daemon/scripts"
PORT="${1:-8787}"
PATCH="${HOME}/.dsh/profiles/web/cordis.patch.yml"

# ── 1. 起面板 ─────────────────────────────────────────────────────
if [ ! -f "$REAL/dashboard.sh" ]; then
  echo "没找到 $REAL/dashboard.sh —— 先装 web-game-autoplay 专家" >&2
  exit 1
fi
URL="$(bash "$REAL/dashboard.sh" florr.io "$PORT" 2>&1 | grep -o 'http://127\.0\.0\.1:[0-9]*/' | head -1)"
if [ -z "${URL:-}" ]; then
  echo "面板没起来，看日志： ${EGO_RUNS_DIR:-${HOME}/.dsh/florr-runs}/dashboard.log" >&2
  exit 1
fi
echo "面板： $URL"

# ── 2. 加白名单 ───────────────────────────────────────────────────
python3 "$S/_allow_loopback.py" "$PORT"

echo
echo "现在到 dsh 里：右侧栏 → 🌐 浏览器 tab → 地址栏输入"
echo "  $URL"
echo
echo "profile 的 patchReload 是 live，白名单改动即时生效，不用重启 dsh。"
echo "（万一没生效：设置页 → 侧边卡片 → 浏览器 →「允许访问的本机地址」确认一下）"
