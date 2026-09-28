# ego-paths.sh —— shell 侧唯一的「路径真相来源」（与 lib/ego-paths.mjs 同一套规则）。
#
# 背景：早期脚本一律拼 "${HOME}/.workbuddy/skills/..."，node 也写死
# ~/.workbuddy/binaries/node/...，等于把仓库钉死在 WorkBuddy 的安装目录上。
# 现在仓库自带 skills/ 与 florr-runs/，按下面优先级解析后自己就能跑：
#
#   1) 环境变量显式指定：EGO_SKILLS_DIR / EGO_RUNS_DIR / NODE
#   2) 仓库内自带目录：<repo>/skills、<repo>/florr-runs
#   3) 遗留 ~/.workbuddy/... —— 仅为兼容既有数据，不是运行依赖（可删）
#
# 用法（bash 里 source 即可；被 source 时也能正确自定位，靠 BASH_SOURCE）：
#   . "$EGO_ROOT/lib/ego-paths.sh"
#
# 导出：EGO_ROOT / EGO_SKILLS_DIR / EGO_RUNS_DIR / NODE_BIN

EGO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# ── 能力层：仓库自带优先 ────────────────────────────────────────────────
if [ -n "${EGO_SKILLS_DIR:-}" ]; then
  :                                            # 显式指定，尊重调用方
elif [ -d "$EGO_ROOT/skills" ]; then
  EGO_SKILLS_DIR="$EGO_ROOT/skills"
else
  EGO_SKILLS_DIR="$HOME/.workbuddy/skills"     # 遗留兼容（可删）
fi

# ── 运行数据：显式 > 仓库内 > 遗留 ──────────────────────────────────────
if [ -n "${EGO_RUNS_DIR:-}" ]; then
  :
elif [ -d "$EGO_ROOT/florr-runs" ]; then
  EGO_RUNS_DIR="$EGO_ROOT/florr-runs"
else
  EGO_RUNS_DIR="$HOME/.workbuddy/ego-game-runs"   # 遗留兼容（可删）
fi

# ── node：用 PATH 里的那个，不再依赖 WorkBuddy 托管的版本 ───────────────
NODE_BIN="${NODE:-$(command -v node 2>/dev/null || echo node)}"

export EGO_ROOT EGO_SKILLS_DIR EGO_RUNS_DIR NODE_BIN
