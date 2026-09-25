#!/bin/bash
# 知识体系命令行（经验 + 攻略）。数据来自 daemon 自动积累的 experience.jsonl。
#   kb.sh florr.io              总览
#   kb.sh florr.io lessons      只看提炼出的结论
#   kb.sh florr.io block        打印实际注入提示词的那段
#   kb.sh florr.io guides       列出攻略
#   kb.sh florr.io add-guide <标题> <文件|-> [来源]
#   kb.sh florr.io note <文本>
set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# 优先用能跑通的 node；本机托管版本一定存在
NODE=""
for c in node "$HOME/.workbuddy/binaries/node/versions/22.22.2-3/bin/node" /opt/homebrew/bin/node; do
  if command -v "$c" >/dev/null 2>&1; then NODE="$c"; break; fi
done
[ -z "$NODE" ] && { echo "找不到 node" >&2; exit 1; }

exec "$NODE" "$SELF_DIR/kb.mjs" "$@"
