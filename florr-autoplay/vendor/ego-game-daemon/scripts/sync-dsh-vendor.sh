#!/bin/bash
# sync-dsh-vendor.sh —— 把 WorkBuddy 侧源码同步到 **dsh 线上通道**（= 挂机真正在跑的那份）。
#
# 🔴 为什么必须有这个脚本（2026-10-02 实证，代价是整轮等级记账）：
#    `~/.dsh/skills/florr-autoplay/scripts/daemon.sh` 里
#      SKILL_ROOT="$(cd "$SELF_DIR/.." && pwd)"  → ~/.dsh/skills/florr-autoplay
#      SKILLS_ROOT="$SKILL_ROOT/vendor"          → 能力层只从 vendor/ 取
#    也就是说：**在 ~/.workbuddy/skills 里改 .mjs，线上根本不加载**。
#    当时 vendor 停在 9/26 的旧发布、且 `bin/` 里没有编好的 `ocr-text`
#    ⇒ `ocr.ocrAvailable()=false` ⇒ `levelOcrOn=false` ⇒ 等级真值退化成抖动的 3B 模型，
#      日志里 `flags.ocr=false` 加上"整轮 level_model_mismatch=0"正好把这个退化完全盖住，
#      看日志完全看不出识别器一次都没产出值。
#
# 另外它还做一件 publish-dsh.sh 承诺过、但那个文件**从未存在**的事：
#   **核对两份 daemon.sh 的开关方向**（只比对开关名会漏掉方向写反这类错误 —— 实测
#   `loadout`/`petalStats` 在 dsh 副本里写成 `= "on" && echo false || echo true`，
#   与 skill 侧相反，于是 `--loadout off` 反而把 loadout 打开）。
#
# 用法：
#   sync-dsh-vendor.sh            # 同步 + 对账（默认）
#   sync-dsh-vendor.sh --check    # 只对账不写文件（CI / 发布前用），方向不一致直接非零退出
set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# SELF_DIR = ~/.workbuddy/skills/ego-game-daemon/scripts，再往上两层才是 skill 根目录。
# 🔴 2026-10-03：of-record 的根**可被 FLORR_SKILL_ROOT 覆盖**。默认仍是本脚本自己所在的
#    那棵树（= WorkBuddy 的 skill 目录），但那只是"默认"而不是"依赖" —— 把 of-record
#    整棵搬到 dsh 自留地之后，一个环境变量就能把同步方向指过去，不用改代码。
SKILL_ROOT="${FLORR_SKILL_ROOT:-$(cd "$SELF_DIR/../.." && pwd)}"
DSH_ROOT="${DSH_ROOT:-${HOME}/.dsh/skills/florr-autoplay}"
VENDOR="$DSH_ROOT/vendor"

CHECK_ONLY=0
[ "${1:-}" = "--check" ] && CHECK_ONLY=1

# 需要同步的能力层（vendor 下必须与 skill 侧同名）。.sh 一律**不同步**（dsh 通道有自己的
# 手工副本，改动面见脚本里的 parity 段）。
LAYERS="ego-game-daemon/scripts ego-ui-locate/scripts ego-browser-core/scripts ego-vlm-decide/scripts ego-game-registry/scripts"

if [ ! -d "$VENDOR" ]; then
  echo "✗ 找不到 dsh vendor：$VENDOR" >&2
  echo "  设 DSH_ROOT=<florr-autoplay 目录> 再跑一次。" >&2
  exit 2
fi

cd "$SELF_DIR" || exit 2

# 🔴 2026-10-02：同步范围从 .mjs/.js 扩到 **.py**。
#    dashboard.py 一直被漏在同步之外（vendor 那份停在 896 行、技能侧已经 1300+ 行），
#    原因就是下面这行只认 .mjs/.js —— 于是挂机链路又踩了一次"改了没生效"的坑：
#    线上面板其实跑的是 vendor 的**旧** dashboard.py（背包统计、玩家指令、强化学习卡
#    全都看不到）。面板是 .py，必须一起发。
python3 - "$SKILL_ROOT" "$VENDOR" "$LAYERS" "$CHECK_ONLY" <<'PY'
import os,sys,shutil

skill_root, vendor, layers, check_only = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4] == "1"

copied = []
for rel in layers.split():
    s = os.path.join(skill_root, rel); v = os.path.join(vendor, rel)
    if not os.path.isdir(s):
        print(f"  · 跳过（skill 侧无此目录）：{rel}"); continue
    if not os.path.isdir(v):
        print(f"  · 跳过（vendor 无此目录）：{rel}"); continue
    n = 0
    for f in sorted(os.listdir(s)):
        # 🔴 2026-10-02：.sh 也放行，但**只放 regress-gate.sh**。
        #    闸门清单（SUITES）写在 regress-gate.sh 里，它不同步 ⇒ vendor 侧永远跑 9-22 的
        #    旧清单（18 套件，技能侧是 30 套），"发布通道闸门全绿"就成了假话 ——
        #    实测 vendor 版先红 5 套（test-zone 直接 ENOENT 崩在缺 fixture 上）。
        #    daemon.sh / autopilot.sh 这类**有 dsh 手工分叉**的 .sh 仍然不同步，继续手工比对。
        if f.endswith(".sh") and f != "regress-gate.sh": continue
        if not f.endswith((".mjs", ".js", ".py", ".sh")): continue
        sp, vp = os.path.join(s, f), os.path.join(v, f)
        same = False
        if os.path.exists(vp):
            same = os.path.getsize(sp) == os.path.getsize(vp) and open(sp, "rb").read() == open(vp, "rb").read()
        if not same:
            if not check_only:
                shutil.copy2(sp, vp); os.chmod(vp, 0o755)
            copied.append(f"{rel}/{f}"); n += 1
    print(f"  {rel}: {'需同步' if n else '已一致'} {n} 个")

# OCR 二进制：vendor 里必须**存在且可执行**，否则线上 levelOcr 直接静默退化成模型。
for layer in ["ego-game-daemon", "petal-census"]:
    sb = os.path.join(skill_root, layer, "bin", "ocr-text")
    vb = os.path.join(vendor, layer, "bin", "ocr-text")
    if os.path.isfile(sb) and not os.path.exists(vb):
        if not check_only:
            shutil.copy2(sb, vb); os.chmod(vb, 0o755)
        copied.append(f"{layer}/bin/ocr-text")
        print(f"  {layer}/bin/ocr-text: 缺失，已补（并 chmod 755）")
    elif os.path.isfile(sb) and os.path.isfile(vb):
        if not (os.stat(vb).st_mode & 0o111):
            if not check_only: os.chmod(vb, 0o755)
            print(f"  {layer}/bin/ocr-text: 存在但**没有可执行位** → 线上 ocrAvailable() 恒 false")
        else:
            print(f"  {layer}/bin/ocr-text: 已就绪（可执行）")

# ── 夹具：测试要吃真帧（png/json）。不同步 = 发布通道的测试只在"缺文件"上崩 ──
fixtures_rel = "ego-game-daemon/fixtures"
sf, vf = os.path.join(skill_root, fixtures_rel), os.path.join(vendor, fixtures_rel)
if os.path.isdir(sf):
    if not os.path.isdir(vf): os.makedirs(vf, exist_ok=True)
    n = 0
    for root, _dirs, files in os.walk(sf):
        rel = os.path.relpath(root, sf)
        dst = vf if rel == "." else os.path.join(vf, rel)
        os.makedirs(dst, exist_ok=True)
        for fn in files:
            sp_, vp_ = os.path.join(root, fn), os.path.join(dst, fn)
            if os.path.exists(vp_) and open(sp_, "rb").read() == open(vp_, "rb").read(): continue
            if not check_only: shutil.copy2(sp_, vp_)
            n += 1
    print(f"\n  {fixtures_rel}: {'需同步' if n else '已一致'} {n} 个")
    if n and not check_only: copied.append(f"{fixtures_rel}/…（{n} 个）")

print("\n同步动作：" + ("（--check 模式未写文件）" if check_only else "") + f" {len(copied)} 项")
for c in copied: print("   +", c)

# ── 开关方向对账：两份 daemon.sh 的 `xxx: $([ ... ] && echo A || echo B)` 必须成对一致 ──
print("\n── 开关方向对账（skill 侧 vs dsh 侧 daemon.sh）──")
# ⚠️ 被执行的永远是 `$HOME/.dsh/skills/florr-autoplay/scripts/daemon.sh`（它的 SKILLS_ROOT 指向
#    vendor/，能力层才从 vendor 取）。vendor 下那个同名 .sh 只是历史残留（它算出的
#    SKILLS_ROOT 会是 vendor/ego-game-daemon，路径不通），别拿它当对照。
pairs = [
    (os.path.join(skill_root, "ego-game-daemon/scripts/daemon.sh"),
     os.path.join(os.environ["HOME"], ".dsh/skills/florr-autoplay/scripts/daemon.sh")),
]
bad = 0
for pa, pb in pairs:
    if not (os.path.isfile(pa) and os.path.isfile(pb)):
        print(f"  · 跳过对账（缺文件）：{pb}"); continue
    def flags_of(p):
        out = {}
        for ln in open(p, encoding="utf-8", errors="ignore"):
            s = ln.strip()
            for key in ("loadout", "petalStats", "talents", "reflect", "afk", "hud", "petalNames"):
                if s.startswith(key + ":") and "echo" in s:
                    out[key] = s
        return out
    fa, fb = flags_of(pa), flags_of(pb)
    for k in sorted(set(fa) | set(fb)):
        if k not in fa or k not in fb:
            print(f"  · {k}: 只有一侧有（可能只是开关名不同步）"); continue
        mark = "✅" if fa[k] == fb[k] else "❌ 方向/取值不一致"
        print(f"  {mark}\t{k}\n      skill: {fa[k]}\n      dsh  : {fb[k]}")
        if fa[k] != fb[k]: bad += 1
print("\n对账结论：" + ("✅ 一致" if bad == 0 else f"❌ {bad} 处不一致 —— dsh 通道不会加载 skill 侧的修正，必须手工对齐"))
sys.exit(0 if (bad == 0 and not check_only) else (0 if bad == 0 else 3))
PY
PYEXIT=$?

# .sh 文件本身不做自动覆盖：dsh 通道的手工副本有自己的差别（ ego lite CLI / RUNS 解析 …）。
# 但**必须提醒**两边daemon.sh 的差异面，避免只同步了 .mjs、忘了 shell 层也分叉了。
if [ "$CHECK_ONLY" = "0" ]; then
  echo ""
  echo "── 提醒：.sh 层（dsh 手工副本）本次未自动同步 ──"
  echo "   改了 skill 侧 daemon.sh/sh 任何一行，都要人工比对"
  echo "   $SKILL_ROOT/ego-game-daemon/scripts/daemon.sh"
  echo "   vs"
  echo "   $HOME/.dsh/skills/florr-autoplay/scripts/daemon.sh"
  echo "   （dsh 侧保留了 5 处必要差异，见该文件头部注释；publish-dsh.sh 至今不存在，只能人工核对）"
fi

exit "$PYEXIT"
