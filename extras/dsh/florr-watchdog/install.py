#!/usr/bin/env python3
"""dsh-florr-watchdog 安装器 —— 幂等安装 / 体检 / 卸载。

用法
----
  python3 install.py              # 安装（幂等；已装的先备份再覆盖）
  python3 install.py --check      # 只体检，不改动任何文件
  python3 install.py --uninstall  # 卸载（摘条目 + 把包挪到 .bak-<时间戳>）

它做两件事，**两件都要**
-----------------------
  1. 把包拷到 ~/.dsh/profiles/web/node_modules/dsh-florr-watchdog/
  2. 在 ~/.dsh/profiles/web/cordis.patch.yml 末尾插入 Loader 条目
     （带受管标记块，卸载时精确摘除，不动别人的条目）

⚠️ 为什么必须第 2 步：dsh-web 的 @deepseek-ai/dsh-client-modules **只扫描「已启用的
   Loader 条目」**，条目来源 = dsh.profile.bundles 层栈 ＋ profile 补丁层 cordis.patch.yml。
   只把包放进 node_modules，它永远不会被加载。

dsh 不需要重启：profile 设了 patchReload: live，**新增/删除条目**数秒内热生效。
（注意：改**已有**条目的 config 值不会重新初始化插件 —— 要改得先删条目再重加。）

卸载**不会**动正在跑的挂机进程：看门狗只是"没人活着才拉起"，卸掉它不会杀掉已有进程。
要停挂机请在运行目录放一个 STOP 标记（见 README「停/启」）。
"""

import datetime
import os
import shutil
import sys
from pathlib import Path

NAME = "dsh-florr-watchdog"
ENTRY_ID = "florr-watchdog"        # Loader 条目的 id（≠ 包名，别搞混）
HOME = Path(os.path.expanduser("~"))
DST = HOME / ".dsh" / "profiles" / "web" / "node_modules" / NAME
PATCH = HOME / ".dsh" / "profiles" / "web" / "cordis.patch.yml"
SRC = Path(__file__).resolve().parent

BEGIN = "# >>> dsh-florr-watchdog (managed) >>>"
END = "# <<< dsh-florr-watchdog (managed) <<<"

BLOCK = f"""{BEGIN}
# 由 install.py 写入。要卸载跑 `python3 install.py --uninstall`（会精确摘掉本块）。
- insert:
    - id: {ENTRY_ID}
      name: {NAME}
{END}
"""


def stamp() -> str:
    return datetime.datetime.now().strftime("%Y%m%d-%H%M%S")


def ok(msg: str) -> None:
    print(f"✅ {msg}")


def bad(msg: str) -> None:
    print(f"❌ {msg}")


def warn(msg: str) -> None:
    print(f"⚠️  {msg}")


def read_patch() -> str:
    if not PATCH.exists():
        return ""
    return PATCH.read_text(encoding="utf-8")


def entry_registered(text: str) -> bool:
    """我们的受管块是否已在补丁文件里。"""
    return BEGIN in text and END in text


def foreign_entry(text: str) -> bool:
    """文件里是否**别处**已经有同 id 的条目（会造成 duplicate loader entry id → dsh 起不来）。"""
    if entry_registered(text):
        return False
    for line in text.splitlines():
        s = line.strip().lstrip("-").strip()
        if s == f"id: {ENTRY_ID}" or s == f'id: "{ENTRY_ID}"' or s == f"id: '{ENTRY_ID}'":
            return True
    return False


def insert_entry() -> bool:
    text = read_patch()
    if entry_registered(text):
        ok(f"Loader 条目已在（{ENTRY_ID}）")
        return True
    if foreign_entry(text):
        bad(f"补丁文件里别处已有 id: {ENTRY_ID} 的条目 —— 再插一个会导致 "
            f"'duplicate loader entry id' 让 dsh 起不来。请先手工处理。")
        return False
    if PATCH.exists():
        bk = PATCH.with_name(f"{PATCH.name}.bak-{stamp()}")
        shutil.copy2(PATCH, bk)
        warn(f"已备份原补丁 → {bk.name}")
    else:
        PATCH.parent.mkdir(parents=True, exist_ok=True)
    with PATCH.open("a", encoding="utf-8") as f:
        f.write("\n" + BLOCK)
    ok(f"已插入 Loader 条目 {ENTRY_ID} → {PATCH}")
    return True


def remove_entry() -> bool:
    text = read_patch()
    if not entry_registered(text):
        warn("补丁文件里没有我们的受管块，跳过")
        return True
    keep, skipping = [], False
    for line in text.splitlines():
        if line.strip() == BEGIN:
            skipping = True
            continue
        if line.strip() == END:
            skipping = False
            continue
        if not skipping:
            keep.append(line)
    bk = PATCH.with_name(f"{PATCH.name}.bak-{stamp()}")
    shutil.copy2(PATCH, bk)
    PATCH.write_text("\n".join(keep).rstrip("\n") + "\n", encoding="utf-8")
    ok(f"已摘掉 Loader 条目（备份 {bk.name}）")
    return True


def check() -> bool:
    good = True
    if DST.is_dir():
        ok(f"包已安装：{DST}")
    else:
        bad(f"包没装：{DST}")
        return False
    for rel in ("package.json", "lib/index.js", "cordis.patch.yml"):
        p = DST / rel
        if p.is_file():
            ok(f"{rel} 在")
        else:
            bad(f"缺 {rel}")
            good = False
    text = read_patch()
    if entry_registered(text):
        ok(f"已注册为 Loader 条目（{ENTRY_ID}）—— dsh 会加载它")
    else:
        bad("还没注册成 Loader 条目 —— 只把包放进 node_modules 是**不生效**的")
        good = False
    if foreign_entry(text):
        warn(f"补丁里另有一处 id: {ENTRY_ID} —— 可能 duplicate loader entry id")
        good = False
    sd = HOME / ".dsh" / NAME
    if sd.is_dir():
        ok(f"状态目录在：{sd}")
        sj = sd / "status.json"
        if sj.is_file():
            try:
                import json
                st = json.loads(sj.read_text(encoding="utf-8"))
                ok(f"最近一次巡检：{st.get('lastCheckAt', '?')} -> {st.get('lastResult', '?')}"
                   f"（checks={st.get('checks', 0)}）")
            except Exception:
                warn("status.json 读不出来（不影响运行）")
        else:
            print(f"ℹ️  还没跑过第一次巡检（{sj} 未生成）")
    else:
        print(f"ℹ️  状态目录还没建（{sd}）—— 插件第一次巡检后会自动建")
    return good


def install() -> int:
    if not (SRC / "lib" / "index.js").is_file():
        bad(f"源不完整，找不到 {SRC / 'lib' / 'index.js'}")
        return 1
    DST.parent.mkdir(parents=True, exist_ok=True)
    if DST.is_dir():
        bk = DST.with_name(f"{DST.name}.bak-{stamp()}")
        shutil.copytree(DST, bk)
        warn(f"已备份旧包 → {bk.name}")
        shutil.rmtree(DST)
    shutil.copytree(SRC, DST, ignore=shutil.ignore_patterns("__pycache__", "*.pyc", ".git"))
    ok(f"包已装：{DST}")
    if not insert_entry():
        return 1
    print()
    if not check():
        print()
        bad("安装没走干净，看上面的 ❌")
        return 1
    print()
    print("装好了。dsh 不用重启（patchReload: live，新增条目数秒内生效）。")
    print(f"  状态/日志： ~/.dsh/{NAME}/status.json, run.log")
    print("  看日志：   tail -n 40 ~/.dsh/dsh-florr-watchdog/run.log")
    print("  ℹ️ 默认 5 分钟巡检一次；只在「两个 pid 都死 + 最新日志 >420s 没动 + 无 STOP」时拉起。")
    return 0


def uninstall() -> int:
    remove_entry()
    if DST.is_dir():
        bk = DST.with_name(f"{DST.name}.bak-{stamp()}")
        shutil.move(str(DST), str(bk))
        ok(f"包已卸载（备份留在 {bk.name}）")
    else:
        warn("本来就没装")
    print("ℹ️  卸载不影响正在跑的挂机进程。要停挂机：touch <runs>/STOP")
    return 0


def main() -> int:
    arg = sys.argv[1] if len(sys.argv) > 1 else "install"
    if arg == "--check":
        return 0 if check() else 1
    if arg == "--uninstall":
        return uninstall()
    return install()


if __name__ == "__main__":
    raise SystemExit(main())
