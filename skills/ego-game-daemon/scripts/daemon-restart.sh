#!/bin/bash
# daemon-restart.sh —— florr 挂机 daemon 的**干净重拉**（停旧的 → 起新的 → 验真的活着）。
#
# 🔴 为什么必须有这么一个脚本（2026-10-01 的两次真事故，都是"手工重拉"造成的）：
#    daemon 是用 setsid **脱离进程组**起的。`stop-daemon.sh` 只 kill 一个 pid，
#    杀不掉那个子进程 → 旧 daemon 继续玩，你又拉起新的 → 两个 daemon 同时驱动同一个浏览器、
#    同时打同一个模型网关。后果不是报错，是**静默降级**：Q 表被两套读数交替污染、模型被压到超时、
#    每一步都超时重试，而日志看上去"每几分钟重启一次"，查不出原因。
#    第二次事故（同一天）更隐蔽：autopilot 的判活在 `set -u` 下读到一个未绑定变量
#    （LIVE_LIST: unbound variable）当场退出，残留 daemon 一直挂着，两个并发跑了约 8 分钟。
#
# 两大沙箱坑（本脚本的全部设计依据，别改回去）：
#   ① **`pgrep -f daemon.mjs` 在本沙箱永远返回 0**（进程不在同一可见域：实测有 daemon
#      正在写 .log 时 pgrep 仍为空），`pkill -f daemon.mjs` 杀不掉它，`lsof` 也查不到持有者。
#      → 判活只剩两个可信信号：**`daemon.pid` 的 `kill -0`**（本进程子进程的铁证）
#        和**产物新鲜度**（.jsonl 事件流 + .log + .log.raw，窗口 240s，见 autopilot.sh 的实测）。
#   ② **杀不掉的残留只能让它自己退**：放 `STOP` 标记 → daemon 在下一个决策边界优雅收工
#      （日志里出现 `"event":"end","stopReason":"stop_file"`）。这是实测唯一干净的出路；
#      直接 kill autopilot 的 pid 杀不掉它 setsid 起来的 daemon 子进程。
#
# 用法：
#   bash daemon-restart.sh                 # 完整：停旧的（含优雅收工）→ 删 STOP → 拉起 → 体检
#   bash daemon-restart.sh --stop-only     # 只停干净（含残留优雅收工）**并且停得住**：不删 STOP、不重拉
#   bash daemon-restart.sh --health        # 只体检，不动任何状态（可以在没 daemon 时跑）
#   bash daemon-restart.sh --check         # 完整流程但不拉起（只停 + 体检）
#
# ⚠️ 拉起那一步会 daemonize 一层（setsid + disown）。在 Autopilot 类工具里调用时，
#    用 run_in_background 起本脚本；直接 `bash launch &` 会被父 shell 退出带走（踩过两次）。

set -uo pipefail

RUNS="${EGO_RUNS_DIR:-${HOME}/.ego-game/runs}"
# 启动器：先找技能自身的 scripts/florr-autopilot-launch.sh（随仓库搬走也认得），
# 找不着再退回老版本落在 $HOME/.workbuddy 下的那份。
LAUNCH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/florr-autopilot-launch.sh"
[ -f "$LAUNCH" ] || LAUNCH="${HOME}/.workbuddy/florr-autopilot-launch.sh"
LOGPATH="${RUNS}/daemon.log.path"
LIVE_WINDOW=240          # 与 autopilot.sh 同口径（实测 decision 间隔 max=228.5s）
STOP_WAIT=90             # 最多等残留多久自己退
HEALTH_WAIT=75           # 起完之后留给新 daemon 跑几轮的秒数
MODE="restart"

for a in "$@"; do
  case "$a" in
    --stop-only) MODE="stop" ;;
    --health)    MODE="health" ;;
    --check)     MODE="check" ;;
    *) echo "未知参数：$a（可选 --stop-only / --health / --check）" >&2; exit 2 ;;
  esac
done

mkdir -p "$RUNS"
SELF_DIR="$(cd "$(dirname "$0")" && pwd)"

# ── 判活：只信 daemon.pid + 产物新鲜度（pgrep 在本沙箱不可用，见上面 ①）────────────
live_daemon_count() {
  local n=0 f m pid now
  now=$(date +%s)
  pid="$(cat "$RUNS/daemon.pid" 2>/dev/null || echo "")"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then n=1; fi
  for f in "$RUNS"/florr.io/daemon-*.jsonl "$RUNS"/daemon-*.log "$RUNS"/daemon-*.log.raw; do
    [ -f "$f" ] || continue
    m="$(stat -f %m "$f" 2>/dev/null || echo 0)"
    [ "$m" -eq 0 ] && continue
    if [ "$((now - m))" -le "$LIVE_WINDOW" ]; then n=$((n + 1)); fi
  done
  echo "$n"
}

log_path() { cat "$LOGPATH" 2>/dev/null || echo ""; }
log_size()  { [ -f "$1" ] && stat -f %z "$1" 2>/dev/null || echo 0; }

# ── 体检：decision 是否推进 / 卡组读到几格 / 几何来源 / 两组提问有没有都问到 ───────
# 用 node 解析而不是 grep：本环境那几个 grep 是受限 shim（漏匹配、正则上限 255），
# 拿它数事件数会得到"0 次决策"这种假绿/假红。node 是 daemon 的运行时，一定在。
report_health() {
  local log="$1"
  [ -f "$log" ] || { echo "  · 日志不存在：$log"; return 0; }
  node -e '
    const fs = require("fs");
    const p = process.argv[1];
    const rows = [];
    for (const ln of fs.readFileSync(p, "utf8").split("\n")) {
      const s = ln.trim(); if (!s.startsWith("{")) continue;
      try { rows.push(JSON.parse(s)); } catch (e) {}
    }
    const last = (ev) => { for (let i = rows.length - 1; i >= 0; i--) if (rows[i].event === ev) return rows[i]; return null; };
    const d = last("decision"), pn = last("petal_names"), hud = last("hud_deck"), ui = last("ui_layout");
    const skip = last("petal_names_skipped");
    const groups = {};
    for (const r of rows) if (r.event === "ui_layout") groups[r.group || "?"] = (groups[r.group || "?"] || 0) + 1;
    // 卡组栏几何到底从哪来的：hud_deck 的事件字段最正统；但**读名被跳过时压根不会发 hud_deck**，
    // 这时候几何其实已经靠 ui_layout 里 deckCells 的投票拿到了 —— 只看 hud_deck 会误报"没走通"。
    // （2026-10-01 实测：i=12 deckCells votes=2 / source=model 已通，却只出 petal_names_skipped）
    const lastUi = (() => { for (let i = rows.length - 1; i >= 0; i--) if (rows[i].event === "ui_layout") return rows[i]; return null; })();
    const dc = lastUi && lastUi.regions ? lastUi.regions.deckCells : null;
    let geo = "（还没有任何几何证据）";
    if (hud) geo = (hud.geoWhy || "?") + (hud.probed ? "" : " [未探测]") + (dc ? " ｜ deckCells votes=" + dc.votes + " source=" + (dc.source || "?") : "");
    else if (dc) geo = "deckCells votes=" + dc.votes + " source=" + (dc.source || "?") + "（读名被跳过期间不发 hud_deck）";
    let deck = "（本轮还没读到）";
    if (pn) deck = "slots=" + (pn.slots ? pn.slots.length : "?") + " deckSeen=" + (pn.deckSeen || "?");
    else if (skip) deck = "读名被跳过 deckSeen=" + (skip.deckSeen || "?") + " hudFrac=" + (skip.hudFrac === undefined ? "?" : skip.hudFrac) + " 门槛=" + (skip.min === undefined ? "?" : skip.min) + "｜" + String(skip.reason || "").slice(0, 70);
    console.log("  · 决策步数      :", rows.filter(r => r.event === "decision").length, d ? "(当前 i=" + d.i + ")" : "");
    console.log("  · 卡组          :", deck);
    console.log("  · 卡组几何来源  :", geo);
    console.log("  · 区域提问组    :", Object.keys(groups).length ? Object.keys(groups).join(", ") : "（一次都没问）");
  ' "$log"
}

case "$MODE" in
  health)
    report_health "$(log_path)"
    exit 0
    ;;
esac

echo "== 1/4 判活 =="
LIVE="$(live_daemon_count)"
echo "  · 活着的 daemon（pid 铁证 + 新鲜产物）: $LIVE"
# 🔴 **这段赋值必须在 LIVE 分支之外**（2026-10-01 实测：`--stop-only`/"本来就没 daemon"时
#    第 2 步整段跳过，第 4 步一读 `$LOG` 就 `LOG: unbound variable` 当场崩掉，
#    连体检都没跑完就退出 0）—— 和踩过的"node -e 裸 return"同一类：脚本看着跑完了，其实早炸了。
LOG="$(log_path)"
echo "  · 当前日志: $LOG"

if [ "$MODE" = "stop" ] && [ "$LIVE" = "0" ]; then
  echo "  · 已经没有 daemon，跳过停止步骤"
fi

if [ "$LIVE" != "0" ]; then
  echo "== 2/4 停旧的 =="
  PID="$(cat "$RUNS/daemon.pid" 2>/dev/null || echo "")"
  if [ -n "$PID" ] && kill "$PID" 2>/dev/null; then echo "  · 已向 pid=$PID 发停止信号"; fi
  touch "$RUNS/STOP"
  echo "  · STOP 已放置：让残留 daemon 在下一个决策边界优雅收工（pkill 在本沙箱够不着它）"
  SIZE_BEFORE="$(log_size "$LOG")"
  MT_BEFORE="$(stat -f %m "$LOG" 2>/dev/null || echo 0)"
  NOW="$(date +%s)"
  STOPPED=0
  for i in $(seq 1 $((STOP_WAIT / 3))); do
    sleep 3
    MT_NOW="$(stat -f %m "$LOG" 2>/dev/null || echo 0)"
    # ⚠️ `node -e` 里**不能写 return**（Illegal return statement，直接把整段脚本炸掉，
    #    END 恒为空 → 退化到"日志静止"分支，看着像跳过，其实是没判成）。用 stdout 输出。
    END=$(node -e 'const fs=require("fs");const p=process.argv[1];let yes="";try{const t=fs.readFileSync(p,"utf8");if(t.includes(String.raw`"stopReason":"stop_file"`))yes="yes";}catch(e){}process.stdout.write(yes);' "$LOG")
    LIVE="$(live_daemon_count)"
    if [ "$MT_NOW" != "$MT_BEFORE" ]; then MT_BEFORE="$MT_NOW"; SIZE_BEFORE="$(log_size "$LOG")"; fi
    if [ "$LIVE" = "0" ] && [ "$END" = "yes" ]; then STOPPED=1; echo "  · 优雅收工完成（\"stopReason\":\"stop_file\"，等了 $((i * 3))s）"; break; fi
    if [ "$LIVE" = "0" ] && [ "$MT_NOW" = "$MT_BEFORE" ]; then STOPPED=1; echo "  · 日志与产物均已静止（等了 $((i * 3))s），残留在下一步收尾阶段可能仍在退"; break; fi
  done
  if [ "$STOPPED" = "0" ]; then
    echo "  · ⚠️ ${STOP_WAIT}s 内没等到它自己退（$NOW 之后仍在写），继续往下走；若发现双 daemon 并发，重跑本脚本"
  fi
fi

if [ "$MODE" = "stop" ]; then
  # 🔴 `--stop-only` 必须真的"只停" —— 它一旦顺手重拉，用户"停下来歇一晚"的诉求就变成
  #    "旧 daemon 死了、新 daemon 又开烧模型钱"，而且两拨日志/产物混在同一批文件里，事后分不清。
  #    这里要的是**停得干净且停得住**：停完就地退出，别碰 STOP、别拉起。
  echo "== 3/4 跳过（--stop-only 就是只停；要重新开始就跑 bash $0）=="
  echo "== 4/4 跳过（没起新 daemon，无新日志可体检）=="
  exit 0
fi

if [ "$MODE" = "check" ]; then
  echo "== 3/4 跳过（--check）=="
else
  echo "== 3/4 清理 STOP 并拉起 =="
  # 🔴 删 STOP 之前必须确认**没有 autopilot 在看守**：autopilot 主循环一看到 STOP 就 exit 0，
  #    那样步骤 4 拉起来的东西会立刻被它自己退掉（今天就是这么白等过一轮）。
  AP="$(cat "$RUNS/autopilot.pid" 2>/dev/null || echo "")"
  if [ -n "$AP" ] && kill -0 "$AP" 2>/dev/null; then
    kill "$AP" 2>/dev/null && echo "  · 旧 autopilot pid=$AP 已停（STOP 由步骤 2 放置，它会自己退；这里直接收掉避免它拦住拉起）"
    sleep 2
  fi
  rm -f "$RUNS/STOP"
  echo "  · STOP 已删（否则新一轮一起步就收工）"
  # 🔴 判定用 `-f` 不用 `-x`：florr-autopilot-launch.sh 是 644（靠 `bash` 调用，本身没有执行位），
  #    写成 `-x` 会让它永远走不进去，结果是"STOP 删了、新的没起来"——挂机凭空空窗（本脚本实测踩到）。
  if [ -f "$LAUNCH" ]; then
    # 启动器那点报错要落盘：它失败时只往 stderr 打一行（"未能从 ~/.zshrc 提取 LOCAL_API_KEY"），
    # 而在后台跑一它是看不见的 —— 于是唯一的现场只剩"新 autopilot.pid 没出现"，无从下手。
    # 🔴 本沙箱里 **没有 setsid**（2026-10-01 实测 `command -v setsid` 为空，重拉时报
    #    `setsid: command not found`，挂机凭空空窗）。所以写成"有就用、没有就退回到
    #    `&` + disown"，并且**必须靠下面的轮询确认** —— 只 `&` 出去不确认，
    #    和上面 `-x` 写成 `-f` 是同一类事故：看着起了、其实一行没执行。
    if command -v setsid >/dev/null 2>&1; then
      setsid bash "$LAUNCH" >/dev/null 2>"$RUNS/launch.log" </dev/null &
      disown 2>/dev/null || true
    else
      bash "$LAUNCH" >/dev/null 2>"$RUNS/launch.log" </dev/null &
      disown 2>/dev/null || true
    fi
    # ⚠️ 在 Autopilot/工具沙箱里，脚本自己 daemonize 出去的子进程**可能被回收**
    #    （老坑：nohup/& 起的东西会跟着工具调用一起被清进程组），所以这里必须**轮询确认**，
    #    不能 `sleep 3` 完就直接报"已起"。确认不到就明说"挂机空窗，请手动补一次"。
    AP_OLD="$(cat "$RUNS/autopilot.pid" 2>/dev/null || echo "")"
    AP2="$AP_OLD"
    for i in $(seq 1 10); do
      sleep 2
      AP2="$(cat "$RUNS/autopilot.pid" 2>/dev/null || echo "")"
      if [ -n "$AP2" ] && [ "$AP2" != "$AP_OLD" ] && kill -0 "$AP2" 2>/dev/null; then break; fi
    done
    if [ -n "$AP2" ] && [ "$AP2" != "$AP_OLD" ] && kill -0 "$AP2" 2>/dev/null; then
      echo "  · 新 autopilot 已起：pid=$AP2"
    else
      echo "  · ⚠️ 新 autopilot 没起来（挂机空窗）—— 启动时报的错在 $RUNS/launch.log："
      sed 's/^/    /' "$RUNS/launch.log" 2>/dev/null | head -5
      echo "    若是"被沙箱回收"，就在工具里用 run_in_background 手动补一次："
      echo "      bash $LAUNCH"
    fi
  else
    echo "  · ⚠️ 找不到启动器 $LAUNCH"; exit 1
  fi
  if [ "$MODE" != "check" ]; then
    echo "  · ⚠️ 本轮没能把 autopilot 拉起来（挂机空窗）：手动补一次 → bash $LAUNCH"
  fi
fi

echo "== 4/4 体检（等 ${HEALTH_WAIT}s 让新 daemon 跑几轮）=="
# 先等**新日志出现**（旧 daemon 的日志还在，直接体检会读到上一轮的旧数据 —— 假绿）。
# 等不到也别死等：autopilot 的判活窗口是 240s，它可能正按设计在等旧 daemon 退干净。
NEWLOG="$(log_path)"
for i in $(seq 1 20); do
  NEW="$(log_path)"
  if [ -n "$NEW" ] && [ "$NEW" != "$LOG" ]; then NEWLOG="$NEW"; echo "  · 新日志已出现（等了 $((i * 3))s）：$(basename "$NEW")"; break; fi
  sleep 3
done
sleep "$HEALTH_WAIT"
echo "  · 新日志: $NEWLOG"
report_health "$NEWLOG"
echo "  · 停：bash ${SELF_DIR}/stop-daemon.sh（它只 kill 一个 pid，收不干净的残留靠本脚本的 STOP 路径）"
