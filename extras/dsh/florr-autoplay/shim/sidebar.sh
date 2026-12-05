#!/usr/bin/env bash
# sidebar.sh —— 把挂机面板放进 dsh 侧边栏。
#
#   sidebar.sh [port]
#
# 做三件事，都幂等：
#   1. 起面板（转给 dashboard.sh，已在跑就只拿地址）
#   2. 把 127.0.0.1:<port> 写进侧边栏的**回环地址白名单**
#   3. 装「挂机面板」tab 插件（dsh-florr-dashboard）
#
# 第 2 步是给「浏览器 tab 里手输地址」这条**备用**路径用的：dsh-better-sidebar 的内嵌
# 浏览器默认拦掉一切本机地址，它的 `browserAllowedLoopback` 是白名单，默认空。
#
# 第 3 步才是真正的「内嵌」：装完右侧栏「+」里就有「挂机面板」，点开即用，不用输地址。
# ⚠️ 这个 tab 自己挂 iframe，不走浏览器地址栏，所以**白名单为空它也能显示** ——
#    白名单是给备用路径留的，不是 tab 的前提条件。
set -u
. "$(dirname "${BASH_SOURCE[0]}")/../../../../lib/ego-paths.sh"

S="$(cd "$(dirname "$0")" && pwd)"
REAL="$EGO_SKILLS_DIR/ego-game-daemon/scripts"
PORT="${1:-8787}"
PATCH="${HOME}/.dsh/profiles/web/cordis.patch.yml"
PY="$(command -v python3 || true)"
[ -z "$PY" ] && PY=/opt/homebrew/bin/python3

# ── 1. 起面板 ─────────────────────────────────────────────────────
if [ ! -f "$REAL/dashboard.sh" ]; then
  echo "没找到 $REAL/dashboard.sh —— 先装 web-game-autoplay 专家" >&2
  exit 1
fi
URL="$(bash "$REAL/dashboard.sh" florr.io "$PORT" 2>&1 | grep -o 'http://127\.0\.0\.1:[0-9]*/' | head -1)"
if [ -z "${URL:-}" ]; then
  echo "面板没起来，看日志： ${EGO_RUNS_DIR}/dashboard.log" >&2
  exit 1
fi
echo "面板： $URL"

# ── 2. 加白名单（备用路径用） ─────────────────────────────────────
"$PY" "$S/_allow_loopback.py" "$PORT"

# ── 3. 装「挂机面板」tab ──────────────────────────────────────────
# 插件源在 extras/dsh/florr-dashboard。它可能被同步到技能目录里，两个位置都找一下；
# 找不到不致命 —— 退回「浏览器 tab 手输地址」的备用路径。
TAB=""
for cand in "$S/../../florr-dashboard/install.sh" \
            "$EGO_SKILLS_DIR/../extras/dsh/florr-dashboard/install.sh"; do
  [ -f "$cand" ] && TAB="$cand" && break
done

echo
if [ -n "$TAB" ]; then
  bash "$TAB" 2>&1 | sed 's/^/  /'
  echo
  echo "现在到 dsh 里（⚠️ 顺序不能反，少了第一步就找不到「+」）："
  echo "  1. 先打开一个会话 —— 随便点开一个历史会话，或选个工作区新建。"
  echo "     没有会话时 better-sidebar 只在右上角渲染两个**禁用**的开关按钮，"
  echo "     右侧栏整个不出现（tab 是会话级的，源码 Sidebar.tsx: noSession 分支）。"
  echo "  2. 点右上角的「右侧栏」开关（两个图标里靠右那个，侧栏图标）→ 右侧栏展开。"
  echo "  3. tab 条最右端的「+」→ 挂机面板。"
  echo "（tab 只负责显示；面板进程一旦挂了，tab 会给提示 + 「立即重试」，不会白屏）"
else
  echo "⚠️  没找到 tab 插件源 extras/dsh/florr-dashboard —— 只能用备用路径："
  echo "    右侧栏 → 🌐 浏览器 tab → 地址栏输入"
  echo "      $URL"
fi

echo
echo "profile 的 patchReload 是 live，新增条目 / 白名单改动即时生效，不用重启 dsh。"
echo "（万一没生效：设置页 → 侧边卡片 → 浏览器 →「允许访问的本机地址」确认一下）"
