#!/usr/bin/env bash
# sync-skills.sh — 在仓库的 skills/ 与本机的 ~/.workbuddy/skills/ 之间同步能力层源码。
#
# ⚠️ 仓库的 skills/ 才是**唯一真源**；~/.workbuddy/skills 只是「装了 WorkBuddy 的机器上」
#   的可选运行副本。项目**不依赖**它也能跑（技能内部是相对自身定位的，见 lib/ego-paths.sh）。
#   不想要这个副本就别跑本脚本；想换位置用 EGO_MIRROR_DST 覆盖。
#
#   bash tools/sync-skills.sh pull      # 本机  -> 仓库（改完代码后归档，最常用）
#   bash tools/sync-skills.sh push      # 仓库  -> 本机（换机 / 从 clone 恢复）
#   bash tools/sync-skills.sh status    # 只列差异，不动文件
#
# 通用开关（可加在子命令前后）：
#   --dry-run   只演示，不写盘
#   --force     push 时跳过二次确认（CI / 脚本里用）
#
# 两侧目录是一一对应的（仓库里的 14 个 skill == ~/.workbuddy/skills 的全部内容），
# 所以可以整目录 rsync --delete；如果将来只归档其中一部分，把 SKILLS 改成显式清单并
# 改成逐个 rsync，否则 --delete 会把另一侧的 skill 全删掉。
#
# ⚠️ 两侧刻意**不用软链接**连起来：挂机运行时换软链接有中断风险，宁可显式同步 + 人工确认。

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="${EGO_MIRROR_DST:-$HOME/.workbuddy/skills}"
DST="$REPO_ROOT/skills"

DRY=""
FORCE=0
CMD=""

usage() {
  sed -n '2,22p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

for arg in "$@"; do
  case "$arg" in
    pull|push|status) CMD="$arg" ;;
    --dry-run|-n)     DRY="--dry-run" ;;
    --force|-f)       FORCE=1 ;;
    -h|--help|help)   usage 0 ;;
    *) echo "未知参数: $arg" >&2; usage 1 ;;
  esac
done

[ -n "$CMD" ] || { echo "缺少子命令（pull / push / status）" >&2; usage 1; }

command -v rsync >/dev/null 2>&1 || { echo "需要 rsync，但没找到" >&2; exit 1; }
[ -d "$SRC" ] || { echo "本机能力层目录不存在: $SRC" >&2; exit 1; }
[ -d "$DST" ] || { echo "仓库 skills/ 不存在: $DST" >&2; exit 1; }

# rsync -a --delete：镜像（含删除另一侧没有的文件）
#   -i 逐条列出变更；status 只打印，不写盘
#   🔴 -L（--copy-links）必须有：ego-browser 在本机是**软链接**（指向 ~/.local/share/ego/ego-skills），
#      没有 -L 时 rsync 会把仓库里的真实目录替换成一条指向 /Users/<某人>/... 的**断链**，
#      clone 到别的机器上就是个空壳。
# 排除运行期产物，避免把一次性的日志/截图/字节码同步进来
RSYNC_OPTS=(-a -L --delete -i --human-readable
  --exclude='.DS_Store'
  --exclude='node_modules/'
  --exclude='__pycache__/'
  --exclude='*.pyc'
  --exclude='*.log'
  --exclude='runs/'
  --exclude='.disable_to_model_invocation_migration.json'
  --exclude='.model_invocation_to_override_migration.json'
)

do_rsync() {           # $1=源  $2=目标
  if [ -n "$DRY" ] || [ "$CMD" = "status" ]; then
    rsync "${RSYNC_OPTS[@]}" --dry-run "$1" "$2"
  else
    rsync "${RSYNC_OPTS[@]}" "$1" "$2"
  fi
}

case "$CMD" in
  pull)
    echo "== pull（归档）：$SRC  ->  $DST"
    do_rsync "$SRC/" "$DST/"
    [ "$CMD" = "status" ] || echo "完成。用 git status 复核后提交。"
    ;;

  push)
    echo "== push（恢复）：$DST  ->  $SRC"
    echo "这会覆盖本机的 $SRC —— 未归档的本地改动会丢失。"
    if [ "$FORCE" -eq 0 ] && [ -z "$DRY" ]; then
      printf '确认请输入 yes： '
      read -r ans
      [ "$ans" = "yes" ] || { echo "已取消。"; exit 1; }
    fi
    do_rsync "$DST/" "$SRC/"
    echo "完成。**改动代码必须重启 daemon 才加载**：touch ego-game-runs/STOP → 等日志停 → rm -f STOP"
    ;;

  status)
    echo "== status：$SRC   vs   $DST"
    do_rsync "$SRC/" "$DST/"
    echo "--（以上为 pull 方向的差异；反向差异把两个目录调换即可）"
    ;;
esac
