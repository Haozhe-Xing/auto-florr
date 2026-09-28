#!/usr/bin/env python3
"""dsh-florr-dashboard 安装器 —— 幂等安装 / 体检 / 卸载。

用法
----
  python3 install.py              # 安装（幂等；已装的先备份再覆盖）
  python3 install.py --check      # 只体检，不改动任何文件
  python3 install.py --uninstall  # 卸载（摘条目 + 把包挪到 .bak-<时间戳>）

它做两件事，**两件都要**
-----------------------
  1. 把包拷到 ~/.dsh/profiles/web/node_modules/dsh-florr-dashboard/
  2. 在 ~/.dsh/profiles/web/cordis.patch.yml 末尾插入 Loader 条目
     （带受管标记块，卸载时精确摘除，不动别人的条目）

⚠️ 为什么必须第 2 步：dsh-web 的 @deepseek-ai/dsh-client-modules **只扫描「已启用的
   Loader 条目」**。只把包放进 node_modules，它永远不会被加载 —— 侧边栏里就看不到
   「挂机面板」这个 tab。

历史兼容
--------
早先手工装过一版，受管标记长得不一样（`# >>> florr-dashboard tab (managed by
install.sh) >>>`）。本安装器认得旧标记，会把它**就地换成新标记**：同一个 id 出现两
次会导致 'duplicate loader entry id'，dsh 直接起不来，所以这里必须是「迁移」而不是
「再插一条」。

dsh 不需要重启：profile 设了 patchReload: live，**新增/删除条目**数秒内热生效。
"""

import datetime
import os
import shutil
import sys
from pathlib import Path

NAME = "dsh-florr-dashboard"
ENTRY_ID = "florr-dashboard"        # Loader 条目的 id（≠ 包名，别搞混）
HOME = Path(os.path.expanduser("~"))
DST = HOME / ".dsh" / "profiles" / "web" / "node_modules" / NAME
PATCH = HOME / ".dsh" / "profiles" / "web" / "cordis.patch.yml"
SRC = Path(__file__).resolve().parent

BEGIN = "# >>> dsh-florr-dashboard (managed) >>>"
END = "# <<< dsh-florr-dashboard (managed) <<<"

# 旧版手工安装的标记 —— 见到就迁移成新标记，绝不能再插一条同 id 的。
OLD_BLOCKS = [
    ("# >>> florr-dashboard tab (managed by install.sh) >>>", "# <<< florr-dashboard tab <<<"),
]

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


def _strip_block(text: str, begin: str, end: str) -> tuple[str, bool]:
    """摘掉一对受管标记之间的内容（含标记行）。返回 (新文本, 是否摘到了)。"""
    if begin not in text:
        return text, False
    keep, skipping, found = [], False, False
    for line in text.splitlines():
        if line.strip() == begin:
            skipping = True
            found = True
            continue
        if line.strip() == end:
            skipping = False
            continue
        if not skipping:
            keep.append(line)
    return "\n".join(keep).rstrip("\n") + "\n", found


def entry_registered(text: str) -> bool:
    """我们的（新）受管块是否已在补丁文件里。"""
    return BEGIN in text and END in text


def has_old_block(text: str) -> bool:
    return any(b in text for b, _ in OLD_BLOCKS)


def foreign_entry(text: str) -> bool:
    """文件里是否**别处**已经有同 id 的条目（→ duplicate loader entry id，dsh 起不来）。"""
    for line in text.splitlines():
        s = line.strip().lstrip("-").strip()
        if s in (f"id: {ENTRY_ID}", f'id: "{ENTRY_ID}"', f"id: '{ENTRY_ID}'"):
            return True
    return False


def insert_entry() -> bool:
    text = read_patch()

    # 1) 先迁移旧标记块（没有就 no-op）
    migrated = False
    for ob, oe in OLD_BLOCKS:
        text, found = _strip_block(text, ob, oe)
        migrated = migrated or found
    if migrated:
        warn("发现旧版手工安装的条目块 —— 已就地迁移成新的受管标记（避免 duplicate id）")

    if entry_registered(text):
        if migrated:
            _write_patch(text)
            ok(f"Loader 条目已迁移并写回（{ENTRY_ID}）")
        else:
            ok(f"Loader 条目已在（{ENTRY_ID}）")
        return True

    if foreign_entry(text):
        bad(f"补丁文件里别处已有 id: {ENTRY_ID} 的条目 —— 再插一个会导致 "
            f"'duplicate loader entry id' 让 dsh 起不来。请先手工处理。")
        return False

    _write_patch(text.rstrip("\n") + "\n\n" + BLOCK)
    ok(f"已插入 Loader 条目 {ENTRY_ID} → {PATCH}")
    return True


def _write_patch(text: str) -> None:
    if PATCH.exists():
        bk = PATCH.with_name(f"{PATCH.name}.bak-{stamp()}")
        shutil.copy2(PATCH, bk)
        warn(f"已备份原补丁 → {bk.name}")
    else:
        PATCH.parent.mkdir(parents=True, exist_ok=True)
    PATCH.write_text(text, encoding="utf-8")


def remove_entry() -> bool:
    text = read_patch()
    if not entry_registered(text):
        warn("补丁文件里没有我们的受管块，跳过")
        return True
    text, _ = _strip_block(text, BEGIN, END)
    _write_patch(text)
    ok("已摘掉 Loader 条目")
    return True


def check() -> bool:
    good = True
    if DST.is_dir():
        ok(f"包已安装：{DST}")
    else:
        bad(f"包没装：{DST}")
        return False
    for rel in ("package.json", "lib/index.js", "lib/client.js", "cordis.patch.yml"):
        if (DST / rel).is_file():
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
    if has_old_block(text):
        warn("补丁里还有旧版标记块（再插一条会 duplicate id），跑一次安装即可迁移")
        good = False
    if foreign_entry(text) and not entry_registered(text):
        warn(f"补丁里另有一处 id: {ENTRY_ID} —— 可能 duplicate loader entry id")
        good = False
    return good


def install() -> int:
    for rel in ("lib/index.js", "lib/client.js"):
        if not (SRC / rel).is_file():
            bad(f"源不完整，找不到 {SRC / rel}")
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
    print("  用法：右侧栏 → 「+」→ 挂机面板")
    print("  ℹ️ tab 只负责显示；面板进程由 sidebar.sh 拉起，没起时 tab 会提示而不是白屏。")
    return 0


def uninstall() -> int:
    remove_entry()
    if DST.is_dir():
        bk = DST.with_name(f"{DST.name}.bak-{stamp()}")
        shutil.move(str(DST), str(bk))
        ok(f"包已卸载（备份留在 {bk.name}）")
    else:
        warn("本来就没装")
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
