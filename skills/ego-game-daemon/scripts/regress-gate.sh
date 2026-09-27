#!/bin/bash
# regress-gate.sh —— 部署前回归闸门。
#
# 为什么要有：2026-09 连续踩了好几轮"代码改完没测就重启 → 线上静默降级效率"
# （天赋点花不出去、强卡掉进副槽、menu 误读白丢一局）。这条闸门把能离线跑的
# 回归套件一次性跑完，任一红就非零退出，拦在"重启/发版"之前。
#
# 用法：
#   bash regress-gate.sh            # 跑全部离线套件；全绿 exit 0，有红 exit 1
#   bash regress-gate.sh --quiet    # 只打印失败摘要
#
# 设计约束：
#   · 只跑**离线**套件（不依赖真实 VLM / API key），所以快且确定性好。
#     -live 类套件（test-*-live）要真模型、会间歇性变红，故意排除。
#   · 每个套件独立计 exit code，互不拖累；一个崩了不影响其它套件的结果汇总。
#   · 这套件清单若新增离线套件，直接往下面的 SUITES 里加。

set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE="${EGO_NODE:-$HOME/.workbuddy/binaries/node/versions/22.22.2-3/bin/node}"
QUIET=0
[ "${1:-}" = "--quiet" ] && QUIET=1

# 离线、确定性、部署前必过的套件
# test-dashboard 走的是 node → 本地 python3 调 dashboard.py::health_check（见 dashboard-alerts.py），
# 它钉的是"静默退化"的告警规则本身 —— 2026-09-21 那些规则因为判据被读数误读掩盖而漏报过一次。
# ⚠️ 最后一项是**绝对路径**：test-petal-census 住在兄弟 skill `petal-census/` 里
#    （它是独立 skill，但复用本 skill 的像素能力，两边必须一起过闸）。
#    以 "/" 开头的条目按绝对路径解析，其余按本目录解析 —— 这样跨 skill 的套件也能进同一道闸。
# test-petalnames = 认名投票表（2026-09-24 新增，15 套）。它钉的是"多帧投票 + stable 门槛"
#   这套判定规则：哪些名字能进决策、哪些因为自相矛盾两边都不计票、平票怎么选才确定。
#   注意它**不进线上样本**（真模型那部分属于 -live 套件），只保证 Voting 层不退化。
# test-sidetasks = 旁路任务队列（16 套）。认名/区域命名与决策并行之后，"关键路径到底等不等"
#   这件事全靠这几条断言兜着 —— 并行退化成串行是不会报错的（事件照发、结果照常），
#   只让每步多等一次模型往返。所以它同时也要守住"并行边界"：会改页面的任务不许进来。
# test-ocr = 专用文字识别层（17 套，2026-09-25 新增）。它钉死的是"卡名到底由谁来认"：
#   专用识别器（macOS Vision）的读数必须压过模型的读数、读全时一次模型都不许调、
#   无识别器时行为与旧版一致。这些都是**静默**规则 —— 破了不会报错，只会让名字重新变糊，
#   所以必须有离线断言兜着。真识别器缺失时它自己会跳过真帧那一段（不算失败）。
# test-colorvec = 颜色的向量空间（19 套，2026-09-27 新增，用户定调"颜色不再考虑具体的名字，
#   而是通过转为 RGB 的向量在向量空间中找相似"）。它钉的是三条**实测标定**，每条都带反证：
#     ① 用原始 RGB、不做亮度归一化（归一化会让蓝紫距离从 59.9 掉到 31.6，分离度反而变差）；
#     ② 用最近邻、**不是**单连接聚类（聚类会被蓝紫之间那串连续变体 chaining 成一个簇）；
#     ③ 判据是边距、不是绝对距离（真底色的暗变体离锚点 71，但它的边距是正的）。
#   以及"杂色必须全部判未知"、和锚点准入闸（污染进不来、新配色进得来）。
#   这些全都是**静默**性质：破了不会报错，只会让稀有度悄悄判错，进而带歪换装决策。
# test-layout = 区域分类层（18 套，2026-09-26 新增，用户点题"UI 改变导致像素错位"）。
#   模型先把画面切成几个大块，像素识别只在块内做。它钉的是三条**性质**：
#     ① 退化等价 —— 模型一次都没答对时，采信的框逐字等于原来那段写死的常量；
#     ② 不许半途采信 —— 单帧/抽风帧/跨视口的框都不能生效；
#     ③ 闭环 —— 模型框在框里认不出东西就撤掉退回常量。
#   上线当天它就抓到两个"整层形同虚设"的真 bug（见本 skill 的 MEMORY/日志）：
#     采信了模型框、却把探测到的位置又吸回旧常量；以及贴着搜索带边缘的假缝让两排缝数对不上。
SUITES=(test-talents test-loadout test-afk test-monitor test-strategy test-daemon test-knowledge test-review test-prompts test-dashboard test-zone test-petalstats test-petalnames test-reflection test-sidetasks test-ocr test-layout test-colorvec "$HOME/.workbuddy/skills/petal-census/scripts/test-petal-census")

pass=0; fail=0; failed_names=()
for s in "${SUITES[@]}"; do
  if [ "${s#/}" != "$s" ]; then f="$s.mjs"; else f="$SCRIPT_DIR/$s.mjs"; fi
  [ -f "$f" ] || { echo "SKIP  $s (文件不存在)"; continue; }
  # 日志名用 basename：绝对路径条目里带 "/"，直接拼进 mktemp 模板会指向不存在的子目录。
  sname="$(basename "$s")"
  out=$(mktemp /tmp/regress_${sname}_XXXX.log)
  if "$NODE" "$f" >"$out" 2>&1; then
    pass=$((pass+1))
    summary=$(grep -E "全部通过|结果:" "$out" | tail -1)
    [ "$QUIET" = 0 ] && echo "PASS  $s  ($summary)"
  else
    fail=$((fail+1)); failed_names+=("$s")
    echo "FAIL  $s  (exit=$?)"
    # 打出失败断言，方便定位
    grep -E "✗|失败|Error|AssertionError" "$out" | head -8 | sed 's/^/        /'
    echo "        ↳ 详见 $out"
  fi
  rm -f "$out"
done

echo "────────────────────────────────────"
echo "回归闸门：$pass 通过 / $fail 失败 / 共 ${#SUITES[@]} 套件"
if [ "$fail" -gt 0 ]; then
  echo "❌ 闸门拦截：以下套件红了，先修再部署 -> ${failed_names[*]}"
  exit 1
fi
echo "✅ 闸门通过：可以安全重启 / 发版"
exit 0
