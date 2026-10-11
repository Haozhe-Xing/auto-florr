#!/usr/bin/env python3
"""静态展开 daemon.sh 里的非 quoted heredoc，产出 .mjs，供 node --check 验证。

目的：不启动浏览器，就能确认「注入 EGO_RUNS_DIR 那一行」既没被 shell 的反引号
展开吞掉，也让 core.RUNS_DIR 在 import 之前拿到值。
"""
import os
import re
import subprocess
import sys

HOME = os.path.expanduser("~")

SH = sys.argv[1]
OUT = sys.argv[2]

src = open(SH, "r").read().split("\n")

i = None
for n, l in enumerate(src):
    if re.search(r'cat\s*>\s*"\$TMP"\s*<<?EOF', l):
        i = n
        break
if i is None:
    print("NO HEREDOC FOUND")
    sys.exit(2)

j = i
while j < len(src) and src[j].strip() != "EOF":
    j += 1
body = "\n".join(src[i + 1:j])
print("heredoc lines %d..%d (%d lines)" % (i + 2, j, j - i - 1))

VARS = [
    ("RUNS", HOME + "/.dsh/florr-runs-rsi"),
    ("SKILLS_ROOT", HOME + "/.dsh/skills"),
    # SELF_DIR 从**被展开的那个 .sh 自己所在的目录**推导，不写死 of-record 的绝对路径
    ("SELF_DIR", os.path.dirname(os.path.abspath(SH))),
    ("TMP", OUT),
    ("EGO_SPACE_SUFFIX", "rsi"),
    ("RL_EPS", "0.55"), ("RL_MIN_N", "1"), ("RL_LR", "0.3"), ("RL_LEARN_EVERY_MS", "300000"),
    ("LOG", "/tmp/rsi-check/fake.log"),
    ("PROVIDER_JSON", "undefined"),
    ("GAME", "florr.io"),
    ("STEPS", "900"),
    ("MINUTES", "60"),
    ("INTERVAL", "9000"),
    ("KEY", "dummy-key-not-real"), ("API", ""), ("MODEL", ""), ("PROVIDER", ""),
    ("GAME_ARGS", ""), ("STEALTH", "0"), ("LOADING_WAIT", "0"),
    ("LOADING_RESTART_AFTER", "0"), ("LOADING_FIRST_RELOAD", "0"),
    ("RELOAD_BACKOFF", "0"), ("STEPS_PER_ROUND", "0"), ("NO_SCREENSHOT", "0"),
    ("HUD_BAR_MIN", "0.011"), ("TALENT_COOLDOWN_MS", "0"),
    ("REGION_CLASSIFY", "0"), ("REGION_PROVIDER", "local-region"),
    ("REGION_STEP_MS", "0"), ("BAG_INVENTORY", "0"), ("CARESS", "0"),
    ("REFLECT", "1"), ("COOLDOWN", "0"), ("AFK", "1"), ("HUD", "1"),
    ("DOCTOR", "0"), ("DOCTOR_AFTER_MS", "0"), ("DOCTOR_MAX_MS", "0"),
    ("LOG_EVERY", "1"), ("MAX_STEPS", "0"), ("TALENTS", "on"),
    ("LOADOUT", "off"), ("PETAL_STATS", "off"), ("RENDER_OPT", "0"),
    ("SILENT", "0"), ("QUIET", "0"),
]

# 用 daemon.sh 自己那版 q（会输出带引号并转义的字符串）；这里拿真实定义，别自己糊一个
REAL_Q = None
_sh = open(SH, "r").read().split("\n")
for _l in _sh:
    if _l.strip().startswith("q() {"):
        REAL_Q = _l.strip(); break
if REAL_Q is None:
    print("!! 没找到 daemon.sh 里的 q() 定义，无法复现真实展开"); sys.exit(3)
setup_lines = [REAL_Q]
for k, v in VARS:
    setup_lines.append("%s=%s" % (k, "'" + v + "'" if v != "" else '""'))
setup = "\n".join(setup_lines)

# ⚠️ 必须是**非 quoted heredoc**：真实生产路径就是上面那句 cat > TMP <<EOF，
#    shell 会展开正文里的 $ 与 $(...)。这里用 quoted 就复现不了线上事故了。
script = setup + "\n" + 'cat > "$TMP" <<EOF\n' + body + "\nEOF\n"
stage = "/tmp/rsi-check/stage.sh"
open(stage, "w").write(script)

r = subprocess.run(["bash", stage], capture_output=True, text=True)
print("stage rc =", r.returncode)
if r.stderr.strip():
    print("stage stderr:", r.stderr.strip()[:800])

gen = open(OUT, "r").read()
print("generated .mjs lines:", gen.count("\n"))
print("backtick residue    :", gen.count("`"))
print("has ACC_PRODUCT_CONFIG_PATH:", "ACC_PRODUCT_CONFIG_PATH" in gen)
inj = [l for l in gen.split("\n") if "EGO_RUNS_DIR" in l and not l.strip().startswith("//")]
print("injected line       :", inj[:2])
open("/tmp/rsi-check/gen-head.txt", "w").write("\n".join(gen.split("\n")[:26]))
