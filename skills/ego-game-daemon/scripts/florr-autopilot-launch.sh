#!/bin/bash
# launchd LaunchAgent wrapper for florr.io 无人值守挂机（常驻）。
#
# 设计要点：
# - 单一真相来源：LOCAL_API_KEY 从 ~/.zshrc 用 grep/sed 提取（bash 不能 source zshrc，
#   所以只抽这一个值，绝不重复硬编码密钥）。
# - launchd 环境极简，必须显式把 node 所在目录加进 PATH。
# - 用 exec 把 autopilot.sh 顶替本进程，让 launchd 直接看管 autopilot。
# - **不写死任何绝对路径**：autopilot.sh 的位置由本脚本自己推导（跟着仓库搬），
#   node 的位置从 `command -v node` 反推。把整包拷到别的机器/别的会话目录照样能起。

set -u

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# —— 取密钥（bash 安全，不 source zshrc）——
KEY="$(grep -E '^export LOCAL_API_KEY=' "$HOME/.zshrc" 2>/dev/null | head -1 | sed -E 's/^export LOCAL_API_KEY="?([^"]*)"?$/\1/')"
if [ -n "$KEY" ]; then
  export LOCAL_API_KEY="$KEY"
else
  echo "[launch] ERROR: 未能从 ~/.zshrc 提取 LOCAL_API_KEY，挂机无法启动" >&2
  exit 1
fi

# —— PATH：node 自己所在的目录优先，其次常见 bin ——
#   （别写死 `~/.workbuddy/binaries/node/versions/...`：那只是这台沙箱的托管路径，
#     换台机器/换个运行时版本就成了 `/bin/sh: node: command not found` 的静默空窗）
NODE_DIR="$(dirname "$(command -v node 2>/dev/null || echo /usr/bin/node)")"
export PATH="$NODE_DIR:/opt/homebrew/bin:$HOME/.local/bin:$HOME/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

AUTOPILOT="$SELF_DIR/autopilot.sh"
# 🔴 判定用 -f 不用 -x：autopilot.sh 靠 `bash` 调用时压根不需要执行位（写死 -x 会让它
#    永远走不进去 = 挂机空窗，而且不报错）。daemon-restart.sh 已经踩过同一条坑，这里对齐。
if [ ! -f "$AUTOPILOT" ]; then
  echo "[launch] ERROR: autopilot.sh 不存在: $AUTOPILOT" >&2
  exit 1
fi

# --total 999999：让 autopilot 基本不自我到期（看门狗靠 launchd KeepAlive 管生命周期），
# 每轮仍是 60min 重拉 daemon（per-round 重置，健康）。其余 flags 对齐 daemon start 事件。
exec bash "$AUTOPILOT" \
  florr.io \
  --total 999999 --round 60 \
  --loadout off --talents on --petal-stats off --bag-inventory on \
  --reflect on --afk on --hud on \
  --region-classify on --region-provider local-region \
  --level-ocr on --doctor on
