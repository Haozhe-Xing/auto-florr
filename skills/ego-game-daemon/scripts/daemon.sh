#!/bin/bash
# 启动常驻后台自动游玩（detached）。
#   daemon.sh florr.io --minutes 60
#   daemon.sh florr.io --minutes 30 --model qwen3.5-122b --loading-wait 30000
# 停止：stop-daemon.sh
set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILLS_ROOT="$(cd "$SELF_DIR/../.." && pwd)"
CORE="$SKILLS_ROOT/ego-browser-core"
CLI="${HOME}/.local/bin/ego-browser"
# 🔴 RUNS 可被 FLORR_RUNS 覆盖（2026-10-01，「四路隔离」之 RUNDIR 那一路）。
#    不设 = 原默认目录，完全向后兼容。设了之后，这一路的 pid 文件 / STOP / 日志 / 事件
#    全部落在新目录里，**天然不会**和另一路互相踩（现在默认目录是硬编码，两套打法并跑
#    会抢同一份 STOP、同一个日志、以及 node 侧同一份 rl.json —— #28 的来源）。
#    同时把 EGO_RUNS_DIR 导进去：daemon.mjs 走 core.RUNS_DIR（见 ego-browser-core/scripts/
#    core.mjs）读 rl.json / stats.json / ui-cache.json / learned.json，全靠这个变量分流。
RUNS="${FLORR_RUNS:-${HOME}/.ego-game/runs}"
export EGO_RUNS_DIR="$RUNS"
NODE="$(command -v node || true)"

GAME=""
STEPS=100000
MINUTES=60
MODEL=""
PROVIDER=""
API="${LOCAL_API_BASE:-}"
KEY="${LOCAL_API_KEY:-}"
INTERVAL=1200
LOADING_WAIT=""
LOADING_RESTART_AFTER=""
LOADING_FIRST_RELOAD=""
RELOAD_BACKOFF=""
RELOAD_BACKOFF_MAX=""
RELOAD_WAIT_TICK=""
# 加载期"边等边看"（判据见 daemon.mjs 的 hudBarFrac）：空/0 = 用代码里的默认
# （花瓣栏阈值 / 覆盖封顶 8 次 / 真加载页轮询 3000ms）
#
# 🔴 **这个数只能有一个主人：`daemon.mjs`**（2026-09-24 第三次踩到同一个坑）。
#    历史上它同时写在**三处**：`autopilot.sh` 的 `export HUD_BAR_MIN=0.03`、这一行的
#    `${HUD_BAR_MIN:-0.03}`、以及 `daemon.mjs` 的代码默认。**谁在后面谁赢**，而 shell 侧
#    一直盖着代码默认 —— 于是那天"删掉 autopilot 那行 export"**完全没有任何效果**：
#    代码默认已经是实测的 0.011 了，线上事件里照样打 `min:0.03`
#    （实锤：`daemon-1790258536651.jsonl` 的 `petal_names_skipped`）。
#    教训：**同一个数写在几处，改的时候必然只改一处**；所以这里只留"继承"，不留数字。
#    ⚠️ 也别写成 `HUD_BAR_MIN=""`：那是**无条件赋值**，会把 `export HUD_BAR_MIN=…` 进来的
#       值整个洗掉（同一个坑更早踩过一次，见下面那段历史注释）。`:-` 后面留空才是
#       "没设就为空 → 走代码默认；设了就用你设的"。
#    临时覆盖仍然有效：`export HUD_BAR_MIN=0.02`（第 196 行会透传）。
#
# 📌 历史注释（保留，仍有参考价值）：下面 `${HUD_BAR_MIN:-0}` 的 fallback 只有在这行为空时
#    才起作用 —— 而它原本被写成 `HUD_BAR_MIN=""`，等于把 `autopilot.sh` 里 `export` 进来的值
#    **整个洗掉**（和 PETAL_STATS 同一个坑，2026-09-24 踩到：export 写了、日志里仍是 0.04）。
#
# 🔴 当前实测（2026-09-24，卡组栏**再次下移**之后；取样窗已随之改成 y0.80-1.00）：
#      局内且有卡组 0.0143~0.0393（中位 0.0254）/ 标题页 0.0000 / 卡组被遮/压暗 ≤0.0084
#    → 谷底 0.0084~0.0143，阈值取 **0.011**（写在 daemon.mjs，不在这）。旧值 0.03 会把
#    0.0143~0.03 这一整段真·局内帧判成"不在局内"，认名在局内**每一帧**都被跳过。
HUD_BAR_MIN="${HUD_BAR_MIN:-}"
LOADING_OVERRIDE_CAP=""
LOADING_POLL_MS=""
TALENTS="on"
TALENT_EVERY=""
LOADOUT="off"
LOADOUT_EVERY=""
PETAL_STATS="off"
# 🔴 背包清点（2026-10-01 补上这一路）：只读地数背包里每格「名字 + 稀有度」，比
#    petal-stats 更轻（不点开详情面板、不逐张读数），落盘 <RUNS>/florr.io/bag-inventory.json。
#    之前 daemon.sh **根本没有这个开关**，而 autopilot/launch 每次都传 `--bag-inventory on`
#    （启动器见同目录的 florr-autopilot-launch.sh）→ 掉进下面 `*)` 兜底被**当成游戏名**，
#    紧接着的 `on` 又把它覆盖掉 → `未知游戏 "on"` → daemon 一起步就退，而看门狗日志照样
#    写「已起 autopilot」（真实静默空窗，见 autopilot.sh 里 `--runs` 那条注释）。
BAG_INVENTORY="off"
REFLECT="on"
AFK="on"
HUD="on"
HUD_MS=""
# 等级数字用专用识别器读（屏幕上的那个数字 = 真值），模型读数降级成兜底。off = 退回旧行为。
LEVEL_OCR="on"
# 区域分类（模型先把 UI 分块）。⚠️ 这里是**单轮** daemon.sh 的默认，无人值守挂机由
# autopilot.sh 拼参数，那边顶部那组赋值才是真正生效的默认值（见 autopilot.sh 的说明）。
#
# 🔴 2026-09-26 调性变更（玩家定调）：**这一层要"少问、问大"**。
#   区域分类是全流程唯一**允许慢**的一次调用（它只决定"去哪儿找"，不影响出手时机），
#   所以用弱模型问 8 次，不如用强模型问 2 次。实测（tools/probe-region-layout.mjs，
#   4 张已验证局内帧）：
#     qwen2.5vl:3b   → deck 0/4，框的方差极大（右侧细条 / 顶部整行 / 右半屏），7~10s
#     qwen3.5-122b   → deck 4/4 覆盖真值 0.98，hudXp 4/4，14~18s
#   所以 REGION_PROVIDER 默认指向 providers.json 里的 `local-region`（122B），
#   REGION_RETRY / REGION_MAX 留空 = 用 daemon.mjs 的默认（**10 分钟一次、每次最多 2 问**）。
#   想退回"每步决策那个模型"：`--region-provider local-tailscale`（或 `none`，= 走主 provider）。
REGION_CLASSIFY="on"
REGION_VOTES=""
REGION_RETRY=""
REGION_MAX=""
REGION_PROVIDER="local-region"
REGION_TIMEOUT=""
# 作战计划（决策层 122B 低频定"去哪/打谁/捡谁"，操控层每步注入）。off = 关掉整层（退回无计划）。
PLANNER="on"
PLAN_EVERY=""
PLAN_TIMEOUT=""
FORCE=false
GUIDES=""

while [ $# -gt 0 ]; do
  case "$1" in
    --force) FORCE=true; shift ;;
    --steps) STEPS="$2"; shift 2 ;;
    --minutes) MINUTES="$2"; shift 2 ;;
    --model) MODEL="$2"; shift 2 ;;
    --provider) PROVIDER="$2"; shift 2 ;;
    --api) API="$2"; shift 2 ;;
    --interval) INTERVAL="$2"; shift 2 ;;
    --loading-wait) LOADING_WAIT="$2"; shift 2 ;;
    --loading-restart-after) LOADING_RESTART_AFTER="$2"; shift 2 ;;
    --loading-first-reload) LOADING_FIRST_RELOAD="$2"; shift 2 ;;
    --reload-backoff) RELOAD_BACKOFF="$2"; shift 2 ;;
    --reload-backoff-max) RELOAD_BACKOFF_MAX="$2"; shift 2 ;;
    --reload-wait-tick) RELOAD_WAIT_TICK="$2"; shift 2 ;;
    --talents) TALENTS="$2"; shift 2 ;;
    --talent-every) TALENT_EVERY="$2"; shift 2 ;;
    --talent-idle) TALENT_IDLE="$2"; shift 2 ;;
    --talent-busy) TALENT_BUSY="$2"; shift 2 ;;
    --talent-busy-cap) TALENT_BUSY_CAP="$2"; shift 2 ;;
    --loadout) LOADOUT="$2"; shift 2 ;;
    --loadout-every) LOADOUT_EVERY="$2"; shift 2 ;;
    --petal-stats) PETAL_STATS="$2"; shift 2 ;;
    --bag-inventory) BAG_INVENTORY="$2"; shift 2 ;;
    --reflect) REFLECT="$2"; shift 2 ;;
    --afk) AFK="$2"; shift 2 ;;
    --hud) HUD="$2"; shift 2 ;;
    --hud-ms) HUD_MS="$2"; shift 2 ;;
    --level-ocr) LEVEL_OCR="$2"; shift 2 ;;
    --region-classify) REGION_CLASSIFY="$2"; shift 2 ;;
    --region-votes) REGION_VOTES="$2"; shift 2 ;;
    --region-retry) REGION_RETRY="$2"; shift 2 ;;
    --region-max) REGION_MAX="$2"; shift 2 ;;
    --region-provider) REGION_PROVIDER="$2"; shift 2 ;;
    --region-timeout) REGION_TIMEOUT="$2"; shift 2 ;;
    --planner) PLANNER="$2"; shift 2 ;;
    --plan-every) PLAN_EVERY="$2"; shift 2 ;;
    --plan-timeout) PLAN_TIMEOUT="$2"; shift 2 ;;
    --guides) GUIDES=on; shift ;;
    -h|--help)
      echo "usage: daemon.sh <game> [--minutes M] [--steps N] [--model M] [--provider P] [--api URL]"
      echo "                  [--interval MS] [--loading-wait MS] [--loading-restart-after N]"
      echo "                  [--loading-first-reload MS] [--reload-backoff MS] [--reload-backoff-max MS]"
      echo "                  [--reload-wait-tick MS]"
      echo "                  [--talents on|off] [--talent-every MS] [--talent-idle MS]"
      echo "                  [--talent-busy MS] [--talent-busy-cap N]"
      echo "                  [--loadout on|off] [--loadout-every MS] [--petal-stats on|off] [--bag-inventory on|off]"
      echo "                  [--reflect on|off] [--force]"
      echo "                  [--afk on|off] [--hud on|off] [--hud-ms MS]"
      echo "                  [--region-classify on|off] [--region-votes N] [--region-retry MS] [--region-max N]"
      echo "                  [--region-provider NAME] [--region-timeout MS]"
      echo ""
      echo "  --region-classify on  区域分类：让模型先把画面切几个**大块**（卡组栏、左上 HUD），"
      echo "                 像素识别只在块内做。默认 on —— 写死的搜索带一旦碰上 UI 改版就会"
      echo "                 **静默**读错位置（探不到就回落常量、读不到就报 no_bar，都不报错）。"
      echo "                 采信顺序是 模型稳票 → 注册表 fallback（就是原来那段常量）→ 旧默认，"
      echo "                 所以模型一次都没答对时行为与关闭这一层完全相同。"
      echo "                 --region-votes N 要连续几帧 IoU 一致才采信（默认 2）。"
      echo "                 --region-retry MS 重试间隔（默认 600000）、--region-max N 每次运行最多问几次（默认 2）。"
      echo "                 为什么这么低频：这是全流程**唯一允许慢**的一次调用（只决定"去哪儿找"），"
      echo "                 用弱模型问 8 次不如用强模型问 2 次。实测 3b 给 deck 的框 0/4 命中且方差极大，"
      echo "                 122B 4/4 覆盖真值（14~18s）。"
      echo "                 --region-provider NAME 单独给这一层指定 providers.json 里的条目（默认 local-region"
      echo "                 = qwen3.5-122b）。传 none 则走主 provider（每步决策那个模型）。"
      echo "                 --region-timeout MS 单次超时（默认 0 = 用默认值；大模型慢就想放大这里）。"
      echo "  --planner on|off  作战计划：决策层（122B）低频（默认 3 分钟一次，换命/换打法提前）定"
      echo "                 「目标地点 / 优先攻击 / 优先收集」，操控层每步注入执行。默认 on ——"
      echo "                 3B 单帧视野定不了'接下来几分钟去哪'，坚持不了一个方向。"
      echo "                 代价：每 3 分钟一次 15~20s 的阻塞调用（与区域分类同款）。off = 整层关掉。"
      echo "                 --plan-every MS 规划间隔（默认 180000）；--plan-timeout MS 单次超时（默认 90000）。"
      echo ""
      echo "  --afk on       自动解除游戏的挂机检测（AFK Check：把圆球沿灰色通道拖到圆环）。"
      echo "                 默认 on —— 不解除就会被踢下线，挂着也是白挂。"
      echo "                 关闭用 --afk off（调试用；关了以后弹面板就只能等它自己超时）。"
      echo "  --hud on       HUD 进度监控：读左上角经验条（等级进度%）与底部卡组（花瓣），"
      echo "                 变化时记事件。默认 on —— 纯像素读表，几乎零成本。"
      echo "                 关闭用 --hud off。"
      echo "  --hud-ms MS    读 HUD 的间隔（默认 4000ms）。调大更省，调小曲线更细。"
      echo "  --level-ocr on 等级数字用**专用识别器**读屏幕上的那个数字当真值（默认 on）。"
      echo "                 模型的 stats.level 只当兜底与对照（它有系统性误读：像素风的 8 被答成 3，"
      echo "                 实测占 43%，把跳级护栏喂成了 230 次误杀）。传 off 退回旧行为。"
      echo "  --loadout on   允许自动换装（选哪几张花瓣上场）。默认 off："
      echo "                 换装会改掉你自己的搭配，而且拖错不可回滚，所以要显式开。"
      echo "                 **合成永远归你** —— 消耗材料赌成功率不是自动化该拍板的。"
      echo "  --bag-inventory on 只读清点背包里每格的「名字 + 稀有度」，落盘到 bag-inventory.json。"
      echo "                 比 petal-stats 轻（不点开详情面板、不逐朵读数）。默认 off。"
      echo "  --petal-stats on  只读地扫一遍背包里每朵花瓣的战斗数值（伤害/生命等），落盘到 petals.json，"
      echo "                 供配装按\"真实强度\"排序。默认 off：只点击不拖拽、不动卡组，但会多一轮"
      echo "                 开背包 + 每朵一次点击 + 一次 VLM 读数，先确认详情面板位置再长期开。"
      echo "  --reflect on|off  反思循环：每次死亡让模型写一条可复用经验，存 lessons.jsonl 并注入后续决策"
      echo "                 （\"让大模型积累经验\"）。默认 on：只读、不改游戏、低频（死亡时 + 节流 + 本轮预算）。"
      echo "                 关闭用 --reflect off。"
      exit 0 ;;
    --*)
      # 🔴 不认识的开关**绝不许当成游戏名**。
      #    真实事故（2026-10-01）：autopilot/launch 每次都传 `--bag-inventory on`，而本文件
      #    当时没有这个 case，于是它掉进 `*)` 被当成游戏名、紧跟着的 `on` 又把 game 覆盖掉 →
      #    `未知游戏 "on"` → daemon 一起步就退，而看门狗日志照样写「已起 autopilot」。
      #    宁可当场报错退出，也不要静默跑歪（静默 = 数小时挂机空窗都看不出来）。
      echo "daemon.sh: 不认识的开关 --$1" >&2
      echo "           它多半是从上游 autopilot/看门狗漏传下来的本层开关；" >&2
      echo "            daemon.sh 只认上面这些开关，未知的直接退出而不是猜。" >&2
      exit 2 ;;
    *)
      # 游戏名只能有一个，取第一个；多出来的位置参数当场报错（同上：不要静默覆盖）。
      if [ -n "$GAME" ]; then
        echo "daemon.sh: 多余的位置参数 \"$1\"（游戏名已取 \"$GAME\"）" >&2
        exit 2
      fi
      GAME="$1"; shift ;;
  esac
done

[ -z "$GAME" ] && { echo "usage: daemon.sh <game> [--minutes M] [--model M]" >&2; exit 2; }
[ -z "$KEY" ] && { echo "LOCAL_API_KEY 未设置 —— 后台决策需要本地 VLM 网关的 key" >&2; exit 2; }

# 防重复启动：同一时间只允许一个 daemon。
# 两个 daemon 会抢同一个浏览器页面，动作互相打断，日志也混在一起 ——
# 实测真的会撞上（前一个还没到点，后一个就起来了）。
# 存活判定不看 pid（沙箱里 ps/kill -0 都不可靠），改看上一轮日志是否还在写。
if [ "$FORCE" != true ] && [ -f "$RUNS/daemon.log.path" ]; then
  PREV_LOG="$(cat "$RUNS/daemon.log.path" 2>/dev/null || echo "")"
  if [ -n "$PREV_LOG" ] && [ -f "$PREV_LOG" ]; then
    AGE=$(( $(date +%s) - $(stat -f %m "$PREV_LOG" 2>/dev/null || echo 0) ))
    if [ "$AGE" -lt 90 ]; then
      echo "⚠️  已有后台自动游玩在运行（${AGE}s 前还在写日志）：" >&2
      echo "     $PREV_LOG" >&2
      echo "    同时跑两个会互相抢页面。先停掉：$(dirname "$0")/stop-daemon.sh" >&2
      echo "    确认要并存（一般没必要）再加 --force。" >&2
      exit 2
    fi
  fi
fi

q() { printf '"%s"' "$(printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g')"; }

"$CORE/scripts/ego-up.sh" || exit 1

# 可选：开局前联网查攻略，刷新知识库 guides/
if [ "$GUIDES" = on ]; then
  echo "[daemon] 联网查攻略中…"
  "$NODE" "$SELF_DIR/guides.mjs" "$GAME" || echo "[daemon] 攻略刷新失败（不影响主循环）"
fi

mkdir -p "$RUNS"
TMP="$(mktemp "${TMPDIR:-/tmp}/ego-daemon.XXXXXX")"
chmod 600 "$TMP"   # 里面含 API key，仅本人可读

# 组装 provider：显式 --api 优先，否则交给 decide.mjs 的 providers.json 解析
if [ -n "$API" ]; then
  PROVIDER_JSON="{ api: $(q "$API"), key: $(q "$KEY"), model: $(q "${MODEL:-qwen3.5-122b}") }"
else
  PROVIDER_JSON="await (await import(\"${SKILLS_ROOT}/ego-vlm-decide/scripts/decide.mjs\")).resolveProvider($(q "${PROVIDER:-}") || undefined)"
  [ -n "$MODEL" ] && PROVIDER_JSON="{ ...($PROVIDER_JSON), model: $(q "$MODEL") }"
fi

rm -f "$RUNS/STOP"

# 注意：Node 的 stdout 重定向到文件时是**块缓冲**，进程结束前几乎不落盘，
# 于是「日志一直是空的」——排障时看起来像卡死。所以两份分开：
#   $LOG  人类可读轨迹，由 daemon.mjs 自己用 fs.appendFile 逐行写 → 实时可 tail
#   $RAW  原始 stdout/stderr，兜住 ego-browser 自身的报错
LOG="$RUNS/daemon-$(date +%s).log"
RAW="$LOG.raw"

cat > "$TMP" <<EOF
const { runDaemon } = await import("${SELF_DIR}/daemon.mjs");
const provider = $PROVIDER_JSON;
provider.key = $(q "$KEY");   // key 只走内存，不落盘
console.log(JSON.stringify(await runDaemon({
  game: $(q "$GAME"),
  provider,
  steps: ${STEPS},
  maxMs: ${MINUTES} * 60 * 1000,
  intervalMs: ${INTERVAL},
  loadingWaitMs: ${LOADING_WAIT:-0},
  loadingRestartAfter: ${LOADING_RESTART_AFTER:-0},
  // ⚠️ 整页重载的限流闸门（见 daemon.mjs / reload-gate.mjs）。全部 0 = 用代码里的默认：
  //    首次耐心 12×45s≈9 分钟；之后 5→10→20→40→60 分钟退避封顶；被拦下时每 3 分钟回来看一眼。
  //    为什么要有它：服务端三个节点全忙时页面会一直"连接中"，猛刷页面解决不了任何问题，
  //    只会把日志刷满 restart、把真原因埋掉（实测一夜 35 次刷新、进局 0 次）。
  //    同理这四个键也必须在这里透传，否则 shell 的 0 会把 daemon.mjs 的默认值整个盖掉。
  loadingFirstReloadMs: ${LOADING_FIRST_RELOAD:-0},
  reloadBackoffMs: ${RELOAD_BACKOFF:-0},
  reloadBackoffMaxMs: ${RELOAD_BACKOFF_MAX:-0},
  reloadWaitTickMs: ${RELOAD_WAIT_TICK:-0},
  // 主线程探活超时（ms）。0/缺省 = 用 daemon.mjs 的默认 3000。
  // 页面卡死时截图照常能拍、画面看着也正常，但 evaluate 不返回 —— 这个值就是判它的。
  hungProbeMs: ${HUNG_PROBE_MS:-0},
  // 加载期"边等边看"。0/缺省 = 用 daemon.mjs 的默认（hudBarMin 0.04 / 封顶 8 次 / 轮询 3000ms）。
  // 同样必须透传：shell 侧的 0 会把 daemon.mjs 的默认值整个盖掉（这个坑上面那条注释记过）。
  hudBarMin: ${HUD_BAR_MIN:-0},
  loadingOverrideCap: ${LOADING_OVERRIDE_CAP:-0},
  loadingPollMs: ${LOADING_POLL_MS:-0},
  talents: $([ "$TALENTS" = "off" ] && echo false || echo true),
  // ⚠️ 这三个默认值必须和 daemon.mjs 里的保持一致（60000 / 180000 / 30000）。
  // 踩过的坑：这里写死旧值会把 daemon.mjs 的新默认值**整个盖掉**，
  // 于是"把刷新频率提高"改了代码却在生产上完全不生效，而且很难发现。
  // 同理，新增任何 cfgtalent*/loadout* 默认值都要在这里一并透传，否则永远是 undefined。
  talentEveryMs: ${TALENT_EVERY:-60000},
  talentIdleMs: ${TALENT_IDLE:-180000},
  talentBusyMs: ${TALENT_BUSY:-30000},
  talentBusyCap: ${TALENT_BUSY_CAP:-3},
  loadout: $([ "$LOADOUT" = "on" ] && echo true || echo false),
  loadoutEveryMs: ${LOADOUT_EVERY:-240000},
  petalStats: $([ "$PETAL_STATS" = "on" ] && echo true || echo false),
  petalStatsEveryMs: 600000,
  // ---- 背包清点（比 petal-stats 轻：只认每格「名字 + 稀有度」）----
  // ⚠️ 新增任何 cfg 项都必须在这里透传，否则永远是 undefined（同一个坑见上面 regionClassify）
  bagInventory: $([ "$BAG_INVENTORY" = "on" ] && echo true || echo false),
  reflect: $([ "$REFLECT" = "off" ] && echo false || echo true),
  afk: $([ "$AFK" = "off" ] && echo false || echo true),
  hud: $([ "$HUD" = "off" ] && echo false || echo true),
  hudEveryMs: ${HUD_MS:-4000},
  // ---- 旁路任务队列（认名/区域命名与决策并行，见 sidetasks.mjs）----
  // 0/缺省 = 用 daemon.mjs 的默认（并发 2 / 单任务 90s / 整批 45s）。
  // ⚠️ sideLimit 的默认值**不是**"越大越好"：模型池里有视觉能力的目前只有一个
  //    qwen2.5vl:3b（maxConcurrency=2），并发开过头只会让多余的请求在 router 里排队、
  //    超过 queueTimeoutMs 被当成"没有可用模型"打回来。想调大先给 auto-model 加模型。
  sideLimit: ${SIDE_LIMIT:-0},
  sideBudgetMs: ${SIDE_BUDGET_MS:-0},
  sideTotalMs: ${SIDE_TOTAL_MS:-0},
  // ---- 区域分类（模型先把 UI 分块，像素只在块内做细活）----
  // ⚠️ 见上面那条说明：**新增 cfg 项必须在这里透传**，否则永远是 undefined。
  //    "off" 关掉整层（退回写死的常量带）；其余任何值都当开启。0 表示"用 daemon.mjs 的默认"
  //    （daemon.mjs 里那三处是「> 0 ? … : 默认」，别改成「??」，否则 0 会被当成"每帧都问"）。
  //    🔴 本文件是**未加引号的 heredoc**（cat > XXX <<EOF）：正文里的**反引号会被 shell
  //       当命令替换执行**（曾经的「> 0 ? … : 默认」就是这样被吃掉的，还会往 stderr 吐
  //       "?: command not found"）。所以这里的注释**一律不许出现反引号**，用「」代替。
  regionClassify: $(q "${REGION_CLASSIFY:-on}"),
  regionVotes: ${REGION_VOTES:-0},
  regionRetryMs: ${REGION_RETRY:-0},
  regionMaxAttempts: ${REGION_MAX:-0},
  // 区域分类单独用的模型条目名。空串 = 与主 provider 相同（走 router）。
  // ⚠️ "不指定"只能靠哨兵值表达：受限 shell 的 :- 会把空串也换成默认值，所以"退回主
  //    provider"要显式传 none / off / -（daemon.mjs 三个都认）。
  regionProvider: $(q "${REGION_PROVIDER:-local-region}"),
  regionTimeout: ${REGION_TIMEOUT:-0},
  // ---- 作战计划（决策层 → 操控层，见 planner.mjs）----
  // planner: 决策层低频（默认 3 分钟一次，换命/换打法会提前）定「目标地点 / 优先攻击 /
  //    优先收集」，操控层**每步**都注入（3B 会把几步没再提的目标忘掉）。
  //    这是一次阻塞调用（122B 一次 15~20s），和区域分类同款代价；off = 整层关掉。
  // planEveryMs / planTimeoutMs: 0 = 用 daemon.mjs 的默认（180000 / 90000）。
  planner: $([ "$PLANNER" = "off" ] && echo false || echo true),
  planEveryMs: ${PLAN_EVERY:-0},
  planTimeoutMs: ${PLAN_TIMEOUT:-0},
  // ---- 等级读数：用**专用识别器读屏幕上的数字**当真值（判据见 monitor.readLevel）----
  // 为什么要有这个开关：模型回报的 stats.level 有一个**系统性误读** —— florr 的等级是像素风
  // 字体，那个 8 在 3B 眼里就是 3（真值 28 被稳定答成 23，实测占全部等级回报的 43%），
  // 而记账里那道「只能 +1」的跳级护栏于是拦下了**正确值**（实测 230 次误杀）。
  // 传 off 退回旧行为（等级只信模型 + 跳级护栏），保留它是为了对照与排障。
  levelOcr: $(q "${LEVEL_OCR:-on}"),
  stopFile: $(q "$RUNS/STOP"),
  logFile: $(q "$LOG"),
}), null, 2));
EOF

# 启动一个**脱离当前进程组**的后台任务。
#
# 为什么不能只用 `nohup ... &`：nohup 只挡 SIGHUP。在 agent 里跑的时候，
# 发起这次命令的那一层（工具的一次命令执行）结束时是按**进程组**回收的，
# nohup 起来的孙进程照样被杀。实测表现极具迷惑性：
#   "挂机跑了 49 秒就没了，日志停在半截，而且没有收尾 summary" —— 看着像程序崩了，
#   其实是外层的清理。换成独立会话（setsid）之后就活满全程。
# macOS 没有 setsid 命令，所以借 python 的 start_new_session。
spawn_detached() {
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$1" <<'PY'
import subprocess, sys
p = subprocess.Popen(["bash", "-c", sys.argv[1]], stdin=subprocess.DEVNULL,
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                     start_new_session=True)
print(p.pid)
PY
  else
    nohup bash -c "$1" >/dev/null 2>&1 &
    echo $!
  fi
}

# 进程结束后删除含 key 的临时脚本
PID="$(spawn_detached "'$CLI' nodejs < '$TMP' > '$RAW' 2>&1; rm -f '$TMP'")"
PID="$(printf '%s' "$PID" | tr -dc '0-9')"

echo "$PID" > "$RUNS/daemon.pid"
echo "$LOG" > "$RUNS/daemon.log.path"

echo "已启动后台自动游玩"
echo "  game    = $GAME"
echo "  model   = ${MODEL:-<providers.json 默认>}   上限 ${MINUTES} 分钟 / ${STEPS} 步"
echo "  loading = 每次等待 ${LOADING_WAIT:-<registry timing>}ms；连续 ${LOADING_RESTART_AFTER:-12} 次只代表「攒够耐心去申请重来」，不等于立刻刷"
if [ -n "${LOADING_FIRST_RELOAD}${RELOAD_BACKOFF}${RELOAD_BACKOFF_MAX}${RELOAD_WAIT_TICK}" ]; then
  echo "  重载闸门 = 耐心 ${LOADING_FIRST_RELOAD:-<auto=restart-after×loading-wait>}ms / 退避 ${RELOAD_BACKOFF:-300000}ms→${RELOAD_BACKOFF_MAX:-3600000}ms / 回看间隔 ${RELOAD_WAIT_TICK:-180000}ms"
fi
echo "  talents = ${TALENTS}（常规 ${TALENT_EVERY:-60000}ms / 有存货未花完 ${TALENT_BUSY:-30000}ms / 确认 0 点 ${TALENT_IDLE:-180000}ms）"
echo "  loadout = ${LOADOUT}（每 ${LOADOUT_EVERY:-600000}ms 检查一次是否换装；合成始终归你）"
echo "  afk     = ${AFK}（挂机检测：弹面板时自动把圆球拖进圆环）"
echo "  hud     = ${HUD}（进度监控：经验条等级进度% + 卡组花瓣，每 ${HUD_MS:-4000}ms 读一次）"
echo "  pid     = $PID"
echo "  log     = $LOG        (实时可 tail -f)"
echo "  raw     = $RAW"
echo "  优雅停止 = $(dirname "$0")/stop-daemon.sh"
echo "  强制停止 = kill $PID"
