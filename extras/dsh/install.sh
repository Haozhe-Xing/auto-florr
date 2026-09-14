#!/usr/bin/env bash
# install.sh —— 把 florr 挂机面板内嵌进 dsh。
#
#   bash install.sh            # 安装（幂等；已装的会先备份再覆盖）
#   bash install.sh --check    # 只体检，不改动
#   bash install.sh --uninstall
#
# 装完之后 dsh 不用重启：它从 ~/.dsh/skills/<name>/SKILL.md 发现 skill，热加载。
# 之后在 dsh 里直接说「打开挂机面板」「挂机跑到哪了」即可。
set -u

SRC="$(cd "$(dirname "$0")" && pwd)/florr-autoplay"
NAME="florr-autoplay"
DST="${HOME}/.dsh/skills/${NAME}"
MODE="install"
[ "${1:-}" = "--check" ] && MODE="check"
[ "${1:-}" = "--uninstall" ] && MODE="uninstall"

if [ ! -f "$SRC/SKILL.md" ]; then
  echo "找不到源 skill：$SRC/SKILL.md" >&2
  exit 1
fi

# ── 体检 ──────────────────────────────────────────────────────────
check() {
  local bad=0
  if [ -d "$DST" ]; then
    echo "✅ 已安装： $DST"
  else
    echo "❌ 没装：   $DST"
    return 1
  fi
  [ -f "$DST/SKILL.md" ] && echo "✅ SKILL.md 在" || { echo "❌ 缺 SKILL.md"; bad=1; }
  [ -f "$DST/references/pitfalls.md" ] && echo "✅ 坑位手册在" || { echo "⚠️  缺 references/pitfalls.md"; }
  local n=0
  for f in "$DST"/scripts/*.sh; do
    [ -f "$f" ] || continue
    n=$((n + 1))
    [ -x "$f" ] || { echo "❌ 不可执行： $f"; bad=1; }
  done
  echo "✅ 转发脚本 $n 个"
  # 转发脚本依赖 WorkBuddy 那份真实现
  if [ -f "${HOME}/.workbuddy/skills/ego-game-daemon/scripts/dashboard.py" ]; then
    echo "✅ 真实现在（ego-game-daemon）"
  else
    echo "❌ 找不到 ~/.workbuddy/skills/ego-game-daemon/ —— 先装 web-game-autoplay 专家"
    bad=1
  fi
  return $bad
}

case "$MODE" in
  check) check; exit $? ;;
  uninstall)
    if [ -d "$DST" ]; then
      BK="${DST}.bak-$(date +%Y%m%d-%H%M%S)"
      mv "$DST" "$BK"
      echo "已卸载（备份留在 $BK）"
    else
      echo "本来就没装"
    fi
    exit 0
    ;;
esac

# ── 安装 ──────────────────────────────────────────────────────────
mkdir -p "${HOME}/.dsh/skills"
if [ -d "$DST" ]; then
  BK="${DST}.bak-$(date +%Y%m%d-%H%M%S)"
  cp -R "$DST" "$BK"
  echo "已备份旧版 → $BK"
fi

rm -rf "$DST"
cp -R "$SRC" "$DST"
chmod +x "$DST"/scripts/*.sh

echo
check || { echo; echo "安装没走干净，看上面的 ❌" >&2; exit 1; }

# 侧边栏白名单：不加这条，面板在 dsh 侧边栏里打不开
echo
python3 "${DST}/scripts/_allow_loopback.py" 8787 2>/dev/null \
  || echo "⚠️  没能改侧边栏白名单（profile 不是 web？可手动设置：设置页 → 侧边卡片 → 浏览器 → 允许访问的本机地址）"

echo
echo "装好了。dsh 不用重启（skill 热加载；profile 的 patchReload 是 live，白名单也即时生效）。"
echo
echo "放进 dsh 侧边栏："
echo "  bash $DST/scripts/sidebar.sh"
echo "然后右侧栏 → 🌐 浏览器 tab → 地址栏输入 http://127.0.0.1:8787/"
