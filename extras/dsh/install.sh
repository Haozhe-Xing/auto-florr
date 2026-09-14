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
# 侧边栏自定义 tab 插件：让挂机面板直接成为一个固定的侧边栏标签（无需手动输网址）
PLUGIN_SRC="$(cd "$(dirname "$0")" && pwd)/florr-dashboard-plugin"
PLUGIN_NAME="dsh-florr-dashboard"
PLUGIN_DST="${HOME}/.dsh/profiles/web/node_modules/${PLUGIN_NAME}"
# 把插件注册成 dsh 的 Loader 条目（真正让它出现在侧边栏的那一步）
ENTRY_SCRIPT="$(cd "$(dirname "$0")" && pwd)/_tab_entry.py"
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
  # 侧边栏自定义 tab 插件
  if [ -d "$PLUGIN_DST" ]; then
    echo "✅ 侧边栏插件在： $PLUGIN_DST"
  else
    echo "⚠️  侧边栏插件没装（profile 不是 web？）： $PLUGIN_DST"
  fi
  # 关键：插件必须是 Loader 条目，否则侧边栏永远不出这个标签
  if python3 "$ENTRY_SCRIPT" check >/dev/null 2>&1; then
    echo "✅ 已注册为 Loader 条目（侧边栏会出现「挂机面板」标签）"
  else
    echo "❌ 还没注册成 Loader 条目 —— 只把包装进 node_modules 是**不生效**的"
    echo "   （dsh 只加载【已启用的 Loader 条目】；跑 python3 $ENTRY_SCRIPT add 修）"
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
    if [ -d "$PLUGIN_DST" ]; then
      P_BK="${PLUGIN_DST}.bak-$(date +%Y%m%d-%H%M%S)"
      mv "$PLUGIN_DST" "$P_BK"
      echo "已卸载侧边栏插件（备份留在 $P_BK）"
    fi
    # 摘掉 Loader 条目（不做这步，dsh 会继续尝试加载已删掉的包并报错）
    python3 "$ENTRY_SCRIPT" remove 2>/dev/null || true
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

# 侧边栏"挂机面板"自定义 tab 插件：直接成为右侧栏 + 菜单里的一个固定标签
mkdir -p "${HOME}/.dsh/profiles/web/node_modules"
if [ -d "$PLUGIN_DST" ]; then
  P_BK="${PLUGIN_DST}.bak-$(date +%Y%m%d-%H%M%S)"
  rm -rf "$P_BK"; cp -R "$PLUGIN_DST" "$P_BK"
  echo "已备份旧插件 → $P_BK"
fi
rm -rf "$PLUGIN_DST"
cp -R "$PLUGIN_SRC" "$PLUGIN_DST"
echo "✅ 侧边栏插件已装：$PLUGIN_DST"

# 【关键的一步】把插件注册成 dsh 的 Loader 条目。
# 只 cp 到 node_modules 是**不够的** —— dsh 的 client-modules 只服务"已启用的
# Loader 条目"，非条目包根本不会被加载（旧版就栽在这里，侧边栏一直没标签）。
python3 "$ENTRY_SCRIPT" add 2>/dev/null \
  || echo "⚠️  没能注册 Loader 条目（手动跑：python3 $ENTRY_SCRIPT add）"

# 侧边栏白名单：不加这条，面板在 dsh 侧边栏里打不开
echo
python3 "${DST}/scripts/_allow_loopback.py" 8787 2>/dev/null \
  || echo "⚠️  没能改侧边栏白名单（profile 不是 web？可手动设置：设置页 → 侧边卡片 → 浏览器 → 允许访问的本机地址）"

echo
echo "装好了。dsh 不用重启（skill 热加载；profile 的 patchReload 是 live，Loader 条目与白名单都会即时生效）。"
echo
echo "放进 dsh 侧边栏（起面板 + 加白名单）："
echo "  bash $DST/scripts/sidebar.sh"
echo
echo "之后右侧栏点 + → 选「挂机面板」即可看到实时预览（Loader 条目已注册，无需手动输网址）。"
echo "（旧路径仍可用：🌐 浏览器 tab → 地址栏输入 http://127.0.0.1:8787/）"
echo
echo "排查：bash install.sh --check 会逐项体检（含 Loader 条目是否已注册）。"
