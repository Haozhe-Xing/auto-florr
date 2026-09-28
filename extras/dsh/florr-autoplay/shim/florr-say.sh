#!/usr/bin/env bash
# florr-say —— 从 dsh 里给决策模型插一句话。
#
#   florr-say "去沙漠刷"          # 下发（几秒内被 daemon 取走，生效 3 分钟）
#   florr-say                     # 看当前指令的状态
#   florr-say --list              # 看最近下发过的
#   florr-say --clear             # 立即撤掉（不等 TTL）
#
# 这条命令就是「dsh 对话 ↔ 决策模型」的**写方向**：发出去的话会被 daemon 取走，
# 注入决策提示词的**最末尾**（那里执行得最坚决），并在面板上给出「已生效」回执。
#
# ⚠️ 两条边界，别越界理解：
#   · 指令**有 TTL**（默认 3 分钟）—— 它是"此刻想让你这么打"，不是永久宪法。
#     过期自动失效，行为回到没指令时。忘了撤也不会把模型永久拧住。
#   · 指令**优先级低于保命** —— 提示词里写死了让位条款：眼前有致命威胁先活下来。
#     所以"去沙漠"不会让它半血硬穿怪堆。
#
# 面板是只读的（不提供开停按钮，避免手滑），所以下指令走这里而不是面板上点。
set -u
. "$(dirname "${BASH_SOURCE[0]}")/../../../../lib/ego-paths.sh"

S="$(cd "$(dirname "$0")" && pwd)"
REAL="$EGO_SKILLS_DIR/ego-game-daemon/scripts"
NODE="$(command -v node || true)"
[ -z "$NODE" ] && NODE="$HOME/.workbuddy/binaries/node/versions/22.22.2-3/bin/node"
[ ! -x "$NODE" ] && NODE=/opt/homebrew/bin/node

if [ ! -f "$REAL/instruct.mjs" ]; then
  echo "没找到 $REAL/instruct.mjs —— 技能没装全" >&2
  exit 1
fi

# 裸文本 = 下发；子命令（status/list/clear）原样转发；不给参数 = 看状态。
if [ $# -eq 0 ]; then
  exec "$NODE" "$REAL/instruct.mjs" status
fi
case "$1" in
  status | list | clear | --list | --clear | say)
    exec "$NODE" "$REAL/instruct.mjs" "$@" ;;
  *)
    exec "$NODE" "$REAL/instruct.mjs" say "$@" ;;
esac
