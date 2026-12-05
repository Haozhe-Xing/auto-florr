#!/usr/bin/env bash
# publish-dsh.sh#
# ℹ️ 2026-09-28 起：仓库里的 skills/ 已经**本身就是自包含的**（技能内部相对自身定位，
#   见 lib/ego-paths.sh），所以下面大部分「把 ~/.workbuddy 路径改成相对路径」的补丁
#   现在会**匹配不到**（成为 no-op）。留着无害：它们仍能在同步出去的老副本上正确工作。 —— 把仓库里的 B 层智能**发布**成 dsh 侧自包含的 skill（生成产物）。
#
#   bash tools/publish-dsh.sh            # 发布到 ~/.dsh/skills/florr-autoplay
#   bash tools/publish-dsh.sh --dry-run  # 只列会做什么，不写盘
#
# 为什么要"发布"而不是"再写一份"：
#   ARCHITECTURE.md 的已知偏差里写着——能力层的真源在 `skills/`，运行期位置在别处。
#   dsh 侧那份必须是**构建出来的**，否则两边迟早分叉。所以这里只做机械组装：
#
#     ~/.dsh/skills/florr-autoplay/
#       SKILL.md, references/           ← overlay/
#       scripts/                        ← overlay/scripts（3 个 dsh 原生入口）
#                                       + shim/ 生成的转发壳（10 个便利脚本）
#       vendor/                         ← 从仓库 skills/ 拷来的 6 个 skill
#         ego-browser-core/scripts/core.mjs      ← 原样 + 就地补一行 RUNS_DIR（见下）
#         ego-game-daemon/ ego-game-registry/ ego-vlm-decide/ ego-ui-locate/ petal-census/
#
# 🔴 别再往 vendor 里塞"另一套后端"了。2026-09-26 之前这里塞过一个 Playwright 版
#    core.mjs（+ pw-page.mjs）去**覆盖** skills/ 拷来的 core.mjs，等于把整套能力层
#    复制到第二条实现上。真源跑在 ego lite 里（`ego-browser nodejs`），Page API 本来就
#    由 ego lite 提供（url/info/cdp/targetId/label/waitForTimeout/screenshot 一应俱全），
#    skills/ 那份 935 行**一行都不用改**。自开 Chrome 的代价是：
#      · 全新 profile 没有登录态 → ctx.cookies() = 0 个 → 永远卡在 Cloudflare / Loading；
#      · 沙箱里 Chrome 进程 ~15s 就被回收（"Target page… has been closed"）。
#    已删除。剩下的唯一源码改写仍是 RUNS_DIR 一行（见下）。
#
# 唯一的源码改写：`RUNS_DIR` 一行。原值写死 `~/.workbuddy/ego-game-runs`，而 core.mjs 内部
# 的 shot() 直接用它（外部没法覆盖），所以必须在这一份里补上 `EGO_RUNS_DIR` 的入口。
# 默认值**故意保持 ~/.workbuddy/ego-game-runs**：那只是数据路径，不是运行依赖，
# 而且 dsh-florr-watchdog 就是按"存在就用它"的规则解析的 —— 换了目录看门狗会盯着空目录
# 反复误判"挂机死了"。模式对不上就**报错退出**，绝不静默产出坏产物。
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$REPO/skills"
DSH_SRC="$REPO/extras/dsh/florr-autoplay"
OVL="$DSH_SRC/overlay"
SHIM="$DSH_SRC/shim"
DEST="${EGO_DSH_SKILL_DIR:-${HOME}/.dsh/skills/florr-autoplay}"

# petal-census 也带上：它不只是"盘点工具"，**回归闸门里有它的一套测试**，
# 而那条目在 regress-gate.sh 里是**绝对路径**（指向 ~/.workbuddy/skills/…）。
# 不 vendored 的话，一台没装 WorkBuddy 的机器跑闸门会看到一条"找不到套件"的失败。
VENDOR_SKILLS="ego-browser-core ego-game-daemon ego-game-registry ego-vlm-decide ego-ui-locate petal-census"

DRY=""
[ "${1:-}" = "--dry-run" ] && DRY="--dry-run"

fail() { echo "❌ $*" >&2; exit 1; }
step() { echo "── $*"; }

command -v rsync >/dev/null 2>&1 || fail "需要 rsync"
[ -d "$SRC" ] || fail "仓库里没有 skills/（先 bash tools/sync-skills.sh pull）"
for s in $VENDOR_SKILLS; do
  [ -d "$SRC/$s" ] || fail "skills/$s 不存在"
done
[ -d "$OVL" ] || fail "缺少 overlay：$OVL"

echo "发布目标：$DEST"
[ -n "$DRY" ] && echo "（--dry-run：不写盘）"
mkdir -p "$DEST" 2>/dev/null || fail "建不了目标目录"

# ── 1. vendor：6 个 skill 全量镜像 ────────────────────────────────────────────
step "vendor：从 skills/ 镜像 $VENDOR_SKILLS"
mkdir -p "$DEST/vendor"
for s in $VENDOR_SKILLS; do
  rsync -a --delete $DRY \
    --exclude='.DS_Store' --exclude='__pycache__/' --exclude='*.pyc' --exclude='*.log' \
    "$SRC/$s/" "$DEST/vendor/$s/" || fail "rsync skills/$s 失败"
  echo "   $s"
done

# ── 2. core.mjs：补一行 RUNS_DIR 入口（**就地改，不再另存副本**）────────────────
# 用 Python 做（这个 shell 是受限 shim，正则替换交给 Python 更稳，且能断言）。
#
# 🔴 历史：这里原先是"拷一份叫 core-pure.mjs 的副本再补"，于是发布产物里同时存在
#    core.mjs（真后端）和 core-pure.mjs（补过的副本），而**没有任何代码 import core-pure**
#    —— 它是一个死文件，RUNS_DIR 的隔离能力等于没有。冒烟想用临时 runs 目录隔离
#    就被卡在这里。2026-09-26 改成就地补：一份代码，一个开关。
step "core.mjs：就地补 EGO_RUNS_DIR 入口"
/usr/bin/env python3 - "$SRC/ego-browser-core/scripts/core.mjs" "$DEST/vendor/ego-browser-core/scripts/core.mjs" "$DRY" <<'PY' || fail "core.mjs 补丁失败"
import re, sys, pathlib
src, dst, dry = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]), sys.argv[3]
text = src.read_text(encoding="utf-8")
OLD = 'export const RUNS_DIR = `${HOME}/.workbuddy/ego-game-runs`;'
NEW = ('// ← 发布时补的：EGO_RUNS_DIR 优先，缺省仍沿用 WorkBuddy 侧那个目录\n'
       '//   （与 dsh-florr-watchdog 的 resolveRunsDir 规则一致；单纯的数据路径，不是运行依赖）\n'
       'export const RUNS_DIR = process.env.EGO_RUNS_DIR || `${HOME}/.workbuddy/ego-game-runs`;')
n = text.count(OLD)
if n != 1:
    print(f"core.mjs 里 RUNS_DIR 那一行的模式对不上了（找到 {n} 处，期望 1）—— "
          f"上游改了写法，请同步 tools/publish-dsh.sh 的补丁", file=sys.stderr)
    sys.exit(1)
if dry:
    print("   （dry-run）会补 1 处 RUNS_DIR")
else:
    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.write_text(text.replace(OLD, NEW), encoding="utf-8")
    print("   core.mjs 已就地补 1 处 RUNS_DIR")
PY

# ── 2. vendor 补丁：把"假设自己住在 ~/.workbuddy/skills/"的地方改成相对自身定位 ──
#
# 🔴 这一步是**正确性问题，不是美化**：
#   `test-core.mjs` / `test-registry.mjs` 里兄弟 skill 是拼 `~/.workbuddy/skills` 找到的。
#   在这台机器上它们照样全绿 —— 因为 WorkBuddy 那份**也**在，测试实际测的是**那一份**，
#   不是 vendor 里的。一台没装 WorkBuddy 的机器上就是"找不到模块"。
#   这正是这个项目反复踩的那类坑：**全绿 ≠ 测到了你以为在测的东西**。
#   统一改成 `new URL("../..", import.meta.url)` —— 相对**自己**定位，测的必然是同一棵树。
step "vendor 补丁：把「假设自己住在 WorkBuddy 下」的写法改为相对自身定位"
/usr/bin/env python3 - "$DEST/vendor" "$DRY" <<'PY' || fail "vendor 补丁失败"
import pathlib, re, sys
root, dry = pathlib.Path(sys.argv[1]), sys.argv[2]

# (名字, 正则, 替换, 说明)。**顺序有意义**：P2 必须在 P1 前面，
# 否则 P1 会先把 P2 里那段 `(process.env.HOME || "") + "/.workbuddy/skills"` 前缀吃掉。
RULES = [
    ("P2",
     r'\(process\.env\.HOME \|\| ""\) \+ "/\.workbuddy/skills/ego-vlm-decide/scripts/decide\.mjs"',
     'new URL("./decide.mjs", import.meta.url).href',
     "test-parse：改成同目录的 decide.mjs"),
    ("P1",
     r'(?:\(process\.env\.HOME \|\| ""\)|process\.env\.HOME) \+ "/\.workbuddy/skills"',
     'new URL("../..", import.meta.url).pathname.replace(/\\/$/, "")',
     "test-core / test-registry / test-zone：兄弟 skill 根改相对自身（scripts/ 上两级 = vendor/）"),
    ("P1b",
     r'`\$\{HOME\}/\.workbuddy/skills`',
     'new URL("../..", import.meta.url).pathname.replace(/\\/$/, "")',
     "test-petal-census：模板字符串写法的兄弟 skill 根（P1 覆盖不到）"),
    ("P1c",
     r'path\.join\(os\.homedir\(\), "\.workbuddy/skills"\)',
     'new URL("../..", import.meta.url).pathname.replace(/\\/$/, "")',
     "test-ocr / probe-ocr*：path.join(os.homedir(), …) 写法的兄弟 skill 根"),
    ("P3",
     r'NODE="\$\{EGO_NODE:-\$HOME/\.workbuddy/binaries/node/versions/[0-9.\-]+/bin/node\}"',
     'NODE="${EGO_NODE:-$(command -v node)}"',
     "regress-gate：不写死 WorkBuddy 托管的 node"),
    ("P4",
     r'"\$HOME/\.workbuddy/skills/petal-census/scripts/test-petal-census"',
     '"$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)/petal-census/scripts/test-petal-census"',
     "regress-gate：petal-census 那条绝对路径改相对 skill 根"),
    ("P5",
     r'RUNS="\$\{HOME\}/\.workbuddy/ego-game-runs"',
     'RUNS="${EGO_RUNS_DIR:-${HOME}/.workbuddy/ego-game-runs}"',
     "各便利脚本：运行目录支持 EGO_RUNS_DIR（缺省值不变，行为与今天一致）"),
    ("P6",
     r'\$HOME/\.workbuddy/binaries/(?:node/versions/[0-9.\-]+/bin/node|python/versions/[0-9.]+/bin/python3)',
     None,   # 按匹配到的解释器分别替换
     "各脚本：不写死 WorkBuddy 托管的 node/python，改从 PATH 取"),
    ("P7",
     r'pwd\)/petal-census',
     'pwd)/vendor/petal-census',
     "regress-gate：petal-census 那条绝对路径还要再下沉一层（vendor/）"),
]
# P6 要按捕获到的解释器名分别给替换文本
P6_REPL = {
    "node": "$(command -v node)",
    "python3": "$(command -v python3)",
}


def p6_rep(m):
    return P6_REPL["python3" if "python" in m.group(0) else "node"]

exts = (".mjs", ".js", ".sh", ".py", ".json")
files = [p for p in root.rglob("*") if p.is_file() and p.suffix in exts]
NEW_PROBE = {
    "P1": 'new URL("../..", import.meta.url)',
    "P1b": 'new URL("../..", import.meta.url)',
    "P1c": 'new URL("../..", import.meta.url)',
    "P2": 'new URL("./decide.mjs", import.meta.url)',
    "P3": "$(command -v node)",
    "P4": "petal-census/scripts/test-petal-census",
    "P5": "EGO_RUNS_DIR:-${HOME}/.workbuddy/ego-game-runs",
    "P6": "$(command -v python3)",
    "P7": "pwd)/vendor/petal-census",
}
counts, present = {}, {}
for name, pat, rep, _why in RULES:
    counts[name] = present[name] = 0
    rx = re.compile(pat)
    repl = p6_rep if rep is None else rep
    for p in files:
        try:
            text = p.read_text(encoding="utf-8")
        except Exception:
            continue
        if not rx.search(text):
            continue
        new, n = rx.subn(repl, text)
        counts[name] += n
        if not dry:
            p.write_text(new, encoding="utf-8")
        else:
            present[name] += n   # dry-run：文件没被改，下一轮还会命中，记成"待处理"

bad = []
for name, _pat, _rep, why in RULES:
    print(f"   {name}: 本次处理 {counts[name]} 处 —— {why}")
    if counts[name] == 0 and not dry:
        # 本次没动任何文件：要么已经打过补丁（幂等重跑），要么上游换了写法。
        # 用"新写法在不在树里"来区分。
        if not any(NEW_PROBE[name] in p.read_text(encoding="utf-8", errors="ignore") for p in files):
            bad.append(f"{name} 没匹配到旧写法、也找不到新写法 —— 上游可能改了：{why}")
if bad:
    print("vendor 补丁有问题：", file=sys.stderr)
    for b in bad:
        print("  " + b, file=sys.stderr)
    sys.exit(1)
PY

# ── 3. overlay：dsh 原生入口 + 文档 ───────────────────────────────────────────
# ⚠️ overlay/ 里**只有入口脚本和文档**，没有任何 .mjs 后端 —— 后端全在 skills/（真源）。
#    曾经在这一层塞过 Playwright 版 core.mjs，已于 2026-09-26 删除（原因见文件头）。
step "overlay：入口脚本 / SKILL.md"
rsync -a $DRY --exclude='.DS_Store' "$OVL/" "$DEST/" || fail "overlay rsync 失败"
for f in scripts/autopilot.sh scripts/daemon.sh scripts/stop-daemon.sh \
         SKILL.md references/pitfalls.md; do
  echo "   $f"
done

# ⚠️🔴 overlay/scripts/ 是**手工维护的副本**（不是从 skills/ 生成的）→ 两边的开关会漂移。
#   漂移的后果**完全静默**：dsh 通道（= 线上真正在跑的那份）上调不到这个开关，而 WorkBuddy
#   通道一切正常 —— 变成"在 WorkBuddy 里验证通过、在线上关不掉"。2026-09-26 加区域分类开关
#   （--region-classify）时就踩到了这个：vendor 里的新代码已经生效，overlay 却还在用旧参数。
#   所以这里**硬失败**：skills 里有的开关，overlay 必须也有（真不要就显式写进下面的白名单）。
if [ -z "$DRY" ]; then
  /usr/bin/env python3 - "$SRC" "$OVL" <<'PY' || fail "overlay 与 skills 的开关漂移（见上；补 overlay 或写进白名单）"
import re, sys
src, ovl = sys.argv[1], sys.argv[2]
IGNORE = set()          # 有意只在 WorkBuddy 通道存在的开关写这里
pairs = [("ego-game-daemon/scripts/daemon.sh", "scripts/daemon.sh"),
         ("ego-game-daemon/scripts/autopilot.sh", "scripts/autopilot.sh")]
bad = 0
for a, b in pairs:
    fa = set(re.findall(r"--[a-z][a-z0-9-]+", open(f"{src}/{a}", encoding="utf-8").read()))
    fb = set(re.findall(r"--[a-z][a-z0-9-]+", open(f"{ovl}/{b}", encoding="utf-8").read()))
    miss = sorted((fa - fb) - IGNORE)
    if miss:
        bad += 1
        print("   ✗ " + b + " 缺少 " + str(miss) + " —— dsh 通道上调不到这些开关")
    else:
        print("   ✓ " + b + " 的开关与 skills 一致（" + str(len(fa)) + " 个）")
sys.exit(1 if bad else 0)
PY
fi

# ── 4. shim：便利脚本（转发壳）改造为 dsh 原生 ────────────────────────────────
# 这些脚本原本转发到 ~/.workbuddy/skills/…。改造只有两件事：
#   ① 把"去哪儿找实现"指向本 skill 的 vendor/
#   ② 为了 ① 得在文件头注入 SKILL_ROOT/SKILLS_ROOT 两行
# 每一条替换都带**期望命中次数**，对不上就整体失败 —— 上游改了写法要人工看一眼，
# 好过悄悄产出一堆指向不存在路径的壳。
step "shim：生成 $(ls "$SHIM" | wc -l | tr -d ' ') 个便利脚本"
/usr/bin/env python3 - "$SHIM" "$DEST/scripts" "$DRY" <<'PY' || fail "shim 生成失败"
import pathlib, sys
shim_dir, out_dir, dry = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2]), sys.argv[3]

PRELUDE = ('# ── 发布时注入：本 skill 的根与能力层（vendor/）───────────────────────────\n'
           'SKILL_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"\n'
           'SKILLS_ROOT="$SKILL_ROOT/vendor"\n')

# (模式, 替换, 期望命中次数, 是否注入 prelude)
RULES = [
    ('S="${HOME}/.workbuddy/skills/ego-game-daemon/scripts"',
     'S="$SKILLS_ROOT/ego-game-daemon/scripts"', 7, True),
    ('REAL="${HOME}/.workbuddy/skills/ego-game-daemon/scripts"',
     'REAL="$SKILLS_ROOT/ego-game-daemon/scripts"', 1, True),
    ('NODE_BIN="${NODE:-/Users/claw/.workbuddy/binaries/node/versions/22.22.2-3/bin/node}"',
     'NODE_BIN="${NODE:-$(command -v node)}"', 1, False),
    ('先安装 web-game-autoplay 专家（它带 ego-game-daemon skill），再重装本 skill：',
     '先跑仓库里的发布脚本把能力层装配好：\n  bash tools/publish-dsh.sh', 7, False),
    ('${HOME}/.workbuddy/ego-game-runs/dashboard.log',
     '${EGO_RUNS_DIR:-${HOME}/.workbuddy/ego-game-runs}/dashboard.log', 1, False),
]
# 第 3 条规则（doctor.sh 的 NODE_BIN）在原始文件里写的是**展开后的用户名**，
# 仓库里不该留 /Users/<user>，所以这里同时接受已去用户名的写法。
# 键 = RULES 的下标，值 = [(备选模式, 替换), …]
ALT = {2: [('NODE_BIN="${NODE:-$HOME/.workbuddy/binaries/node/versions/22.22.2-3/bin/node}"',
           'NODE_BIN="${NODE:-$(command -v node)}"')]}

if not dry:
    out_dir.mkdir(parents=True, exist_ok=True)
hits = {i: 0 for i in range(len(RULES))}
alt_hits = {i: 0 for i in ALT}
files = sorted(p for p in shim_dir.iterdir() if p.is_file())
for p in files:
    text = p.read_text(encoding="utf-8")
    orig = text
    need_prelude = False
    for i, (old, new, _want, pre) in enumerate(RULES):
        if old in text:
            hits[i] += text.count(old)
            text = text.replace(old, new)
            need_prelude = need_prelude or pre
    for i, alts in ALT.items():
        for old, new in alts:
            if old in text:
                alt_hits[i] += text.count(old)
                text = text.replace(old, new)
    if need_prelude and "SKILL_ROOT=" not in text:
        # 插到 shebang 之后（没有 shebang 就插到最前面）
        lines = text.split("\n")
        at = 1 if lines and lines[0].startswith("#!") else 0
        text = "\n".join(lines[:at] + PRELUDE.split("\n")[:-1] + lines[at:])
    if text != orig and not dry:
        out = out_dir / p.name
        out.write_text(text, encoding="utf-8")
        if p.suffix == ".sh":
            out.chmod(0o755)
    print(f"   {p.name}")

bad = []
for i, (old, _new, want, _p) in enumerate(RULES):
    got = hits[i] + (alt_hits[i] if i == 2 else 0)
    if got != want:
        bad.append(f"规则{i+1}（期望 {want}，实际 {got}）：{old[:60]}…")
if bad:
    print("以下替换的命中次数不符，上游可能改了写法：", file=sys.stderr)
    for b in bad:
        print("  " + b, file=sys.stderr)
    sys.exit(1)
print("   替换命中次数全部符合预期")
PY

# ── 5. 自检 ──────────────────────────────────────────────────────────────────
if [ -z "$DRY" ]; then
  step "自检"
  # 5a. 能力层之间互相引用的兄弟 skill 必须在 vendor 里齐
  MISSING="$(grep -rhoE '\$\{SKILLS_ROOT\}/[a-z-]+' "$DEST/vendor" 2>/dev/null | sed 's|.*/||' | sort -u \
    | while read -r s; do [ -d "$DEST/vendor/$s" ] || echo "$s"; done)"
  if [ -n "$MISSING" ]; then
    echo "   ⚠️ 被引用但没 vendored 的 skill：$(echo "$MISSING" | tr '\n' ' ')"
    echo "      （按需加进 VENDOR_SKILLS；主循环不用的可忽略）"
  else
    echo "   ✓ 兄弟 skill 引用完整"
  fi
  # 5b. 所有 .mjs/.sh 语法能过
  BADNODE=0
  for f in $(find "$DEST" -name '*.mjs' -not -path '*/node_modules/*' 2>/dev/null); do
    node --check "$f" >/dev/null 2>&1 || { echo "   ❌ 语法错误：$f"; BADNODE=1; }
  done
  BADSH=0
  for f in $(find "$DEST/scripts" -name '*.sh' 2>/dev/null); do
    bash -n "$f" >/dev/null 2>&1 || { echo "   ❌ shell 语法错误：$f"; BADSH=1; }
  done
  [ "$BADNODE" = 0 ] && echo "   ✓ 所有 .mjs 语法通过（node --check）"
  [ "$BADSH" = 0 ] && echo "   ✓ 所有 .sh 语法通过（bash -n）"
  # 5c. 实现路径（workbuddy/skills）在可执行文件里必须为 0 —— 那是"运行期依赖 WorkBuddy"的硬信号。
  #     用 Python 判，因为要**跳过注释行**：文档性质的注释里提到那个路径是正常的
  #     （`*.md` 是 WorkBuddy 侧原文，属文档不是依赖，见 vendor/README.md）。
  /usr/bin/env python3 - "$DEST" <<'PY'
import pathlib, re, sys
root = pathlib.Path(sys.argv[1])
exts = (".mjs", ".js", ".sh", ".py", ".json")
hits, wb_files = [], set()
for p in root.rglob("*"):
    if not p.is_file() or p.suffix not in exts:
        continue
    try:
        lines = p.read_text(encoding="utf-8", errors="ignore").splitlines()
    except Exception:
        continue
    for i, line in enumerate(lines, 1):
        s = line.strip()
        if s.startswith("#") or s.startswith("//") or s.startswith("*"):
            continue                      # 整行注释
        code = re.split(r"\s//\s|#\s", s)[0]   # 去掉行尾注释（粗略，够用）
        if "workbuddy" in code:
            wb_files.add(str(p.relative_to(root)))
        if "workbuddy/skills" in code:
            hits.append(f"{p.relative_to(root)}:{i}: {s[:90]}")
if hits:
    print("   ❌ 可执行文件里仍有 workbuddy/skills 实现路径（非注释）：")
    for h in hits:
        print("      " + h)
    sys.exit(1)
print("   ✓ 可执行文件里没有 workbuddy/skills 实现路径（注释不算）")
print(f"   · 另有 {len(wb_files)} 个可执行文件提到 workbuddy —— 全是数据路径缺省值"
      "（RUNS / OCR 二进制位置），属已知偏差")
PY
  [ $? -ne 0 ] && fail "发布产物仍依赖 WorkBuddy 的实现路径"
fi

echo ""
echo "完成。目录：$DEST"
echo "  起一轮：bash $DEST/scripts/daemon.sh florr.io --minutes 60 --talents on --afk on --hud on --loadout on"
echo "  循环挂：bash $DEST/scripts/autopilot.sh florr.io --total 1440 --round 60 --talents on --afk on --hud on --loadout on"
echo "  停止：  bash $DEST/scripts/stop-daemon.sh"
