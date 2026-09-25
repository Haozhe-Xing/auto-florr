#!/bin/bash
# petal-census.sh —— **全花瓣数量统计**（当前持有量：卡组 + 背包）。
#
#   bash petal-census.sh                          # 扫一遍，打印报表
#   bash petal-census.sh --html /tmp/census.html  # 额外出一份 HTML 报表
#   bash petal-census.sh --json                   # 只输出 JSON
#   bash petal-census.sh --max-scan 48            # 背包最多认多少格
#
# ⚠️ **必须先把挂机停掉**再跑：开背包期间人物站着不动，两个进程抢鼠标会让结果不可信。
#     stop-daemon.sh（放 STOP）→ 等日志停 → 跑本脚本 → rm -f STOP 让看门狗恢复。
#
# ⚠️ 为什么非要用 `ego-browser nodejs -e` 包一层，不能直接 `node petal-census.mjs`：
#    `taskSpace` 是 ego-browser 注入的**全局**，裸 node 跑到 core.ensureSpace 会报
#    `taskSpace is not defined`（实测踩到）。而 piped stdin 模式（`nodejs < file`）
#    又会让 `import.meta.url` 变成虚拟路径、脚本算不出自己的目录。
#    所以：脚本只导出函数，这里用 -e import 它 —— 路径对、全局也在。

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

HTML=""
MAXSCAN=48
JSON=0
while [ $# -gt 0 ]; do
  case "$1" in
    --html) HTML="$2"; shift 2 ;;
    --max-scan) MAXSCAN="$2"; shift 2 ;;
    --json) JSON=1; shift ;;
    *) shift ;;
  esac
done

export CENSUS_HTML="$HTML"
export CENSUS_MAX_SCAN="$MAXSCAN"
export CENSUS_JSON="$JSON"

cd /tmp || exit 1
exec ego-browser nodejs -e "const m = await import('${SELF_DIR}/petal-census.mjs'); await m.runOnce({ html: process.env.CENSUS_HTML || '', maxScan: Number(process.env.CENSUS_MAX_SCAN || 48), json: process.env.CENSUS_JSON === '1' });"
