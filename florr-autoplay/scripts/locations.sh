#!/bin/bash
# locations.sh —— 挂机链路的**统一路径解析**（dsh 通道自给自足）。
#
# 🔴 2026-10-02：这里原来是**每份脚本各抄一份** RUNS 解析，其中好几份把缺省目录写成了
#    `~/.workbuddy/ego-game-runs` —— 也就是挂机链路（launchd → daemon.sh → dashboard →
#    progress/stats/diag/stop）**整条都赖在 WorkBuddy 的目录上**。WorkBuddy 一搬走/一删，
#    面板起不来、看门狗盯错目录、OCR 二进制也找不到 —— 而且是**静默**降级（面板照开，
#    只是数据永远是空的那套）。现在收敛到这一份，dsh 通道只用 `~/.dsh/florr-runs` 自留地。
#
# 优先级：环境变量 EGO_RUNS_DIR（显式，四路隔离靠它分家）→ DSH_RUNS_DIR → 按路回落。
# ⚠️ 目录**不存在也算**（面板 / daemon 会自己 mkdir）；这里只做解析，不做创建。
#
# 🔴 2026-10-03：原来**缺省只认基线** `~/.dsh/florr-runs`，完全没有 RSI 路分支。
#    RSI 探索路（florr-runs-rsi）是另一条真在跑的挂机路，但启动它的人往往只给了 EGO_RUNS_DIR；
#    于是 autopilot / 看门狗 / 面板这些**同进程族**的脚本各自把目录解析成 `florr-runs` →
#    盯错目录、面板永远显示基线那套数、watchdog 不认为 RSI 路死了。现在按「路」回落：
#    显式 EGO_LANE / DSH_LANE = rsi → RSI 目录；否则**从目录名反推**（florr-runs-rsi → rsi）。
resolve_runs() {
  if [ -n "${EGO_RUNS_DIR:-}" ]; then echo "$EGO_RUNS_DIR"; return; fi
  if [ -n "${DSH_RUNS_DIR:-}" ]; then echo "$DSH_RUNS_DIR"; return; fi
  # 只有走缺省的时候才看路名：显式给了目录就以目录为准（否则 EGO_LANE 会把路径改回默认）
  local lane="${EGO_LANE:-${DSH_LANE:-}}"
  if [ "$lane" = "rsi" ]; then echo "${HOME}/.dsh/florr-runs-rsi"; return; fi
  local dn; dn="$(basename "${DSH_RUNS_DIR:-${HOME}/.dsh/florr-runs}")"
  if [ "$dn" = "florr-runs-rsi" ]; then echo "${HOME}/.dsh/florr-runs-rsi"; return; fi
  echo "${HOME}/.dsh/florr-runs"
}

# 路名：base（基线）/ rsi（RSI 探索路）。显式 EGO_LANE / DSH_LANE 优先，否则由 RUNS 反推。
resolve_lane() {
  local l="${EGO_LANE:-${DSH_LANE:-}}"
  if [ -n "$l" ]; then echo "$l"; return; fi
  case "$(basename "$(resolve_runs)")" in
    florr-runs-rsi) echo rsi ;;
    *) echo base ;;
  esac
}

# 浏览器空间后缀。🔴 两路**必须**不同：taskSpace(名字) 按名字幂等，两条路都算出
# 「task: florr.io」会抢同一张页面 —— 各自决策、各自点屏，谁都打不死怪。
# 这条不是理论：10-03 16:49 起的基线路 daemon 就是这么变成空转的（shell 侧日志写 florr-runs，
# 浏览器侧的截图/落盘全在 RSI 目录，整条路被切成两半）。
lane_space_suffix() {
  if [ "$(resolve_lane)" = "rsi" ]; then echo "-rsi"; else echo ""; fi
}

# 每路一份的「特权资源」，缺省一律**从本路 RUNS 派生**，绝不两路共用一份。
#   EGO_STATE_PATH     core.mjs 的缺省是 ~/.dsh/florr-state.json —— 全机只有这一份
#   EGO_CHROME_PROFILE 缺省 ~/.dsh/florr-chrome-profile —— 同样只有一份
# 以前这两个都是「可选覆盖、缺省同源」，调用方只要漏给一个开关，两路就共用。
# 🔴 会话卫生的「活路白名单」：core.mjs 的 dedupeOriginSessions 本来会把**任何**非自己的
#    agent 空间（只要含同源标签）整体 finish() 掉 —— 也就是说**后起的那一路一启动就把先起
#    的那一路掐死**（实测 RSI 启动事件 hygieneClosed: ["game: florr.io"]，基线路随后
#    `page label not found: p1` 以 step_error_cap 收尾）。这里把两条**并存**的挂机路都列进
#    白名单，卫生逻辑只关**残留的旧空间**（--fresh 攒下的垃圾），"连接中"那类老问题照防。
#    ⚠️ 名字必须跟 ensureSpace 拼出来的完全一致：`def.space`（games.json 里是 "game: florr.io"）
#    + 后缀（空 / " -rsi"）。新增第三条挂机路时记得往这里补一行。
lane_space_allow() { echo "game: florr.io,game: florr.io -rsi"; }

lane_state_path()    { echo "${EGO_STATE_PATH:-$(resolve_runs)/ego-state.json}"; }
lane_chrome_profile() { echo "${EGO_CHROME_PROFILE:-$(resolve_runs)/chrome-profile}"; }

# node 查找：dsh 通道只用 PATH + 本机 node + dsh profile 里的那份。
# ⚠️ 原来最后一项是 `~/.workbuddy/binaries/node/versions/*/bin/node`（WorkBuddy 托管的 node）
#    —— 同一条命令里混着两个包管理器装的 node，跨版本出过玄学报错，去掉。
resolve_node() {
  local c
  for c in "${NODE:-}" "$(command -v node || true)" /opt/homebrew/bin/node \
           "${HOME}/.dsh/profiles/*/node_modules/.bin/node"; do
    [ -n "$c" ] && [ -x "$c" ] && { echo "$c"; return; }
  done
  echo ""
}
