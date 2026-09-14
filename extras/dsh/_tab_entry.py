#!/usr/bin/env python3
"""_tab_entry.py —— 把「挂机面板」注册成 dsh 的 Loader 条目（幂等）。

为什么需要这一步（实测 dsh 源码得出结论，别再猜）：
  dsh-web 的 client-modules **只扫描"已启用的 Loader 条目"**，把每个条目的包按其
  `dsh.client` 声明 served 到 /plugins，浏览器再懒加载并执行 `lib/client.js` 里的
  `apply()`（→ `ctx.betterSidebar.registerTab({title:"挂机面板"})`）。
  Loader 条目 = `dsh.profile.bundles` 层栈 **+ 用户补丁层（cordis.patch.yml）里 insert 的条目**。
  所以「把包丢进 node_modules 就会被自动发现」是**错的** —— 包必须是一个 Loader 条目。
  这正是旧版 install.sh 只 cp 到 node_modules、结果侧边栏一直不出现的原因。

本脚本往 profile 的用户补丁层 `~/.dsh/profiles/web/cordis.patch.yml` 里 insert 一条条目。
该 profile 设了 `patchReload: live`，补丁文件被 watch，**保存即热生效，无需重启 dsh**
（实测：新增条目后数秒内 host 模块被 import、apply 执行）。

用法：
  python3 _tab_entry.py add      # 幂等注册（已在则不动）
  python3 _tab_entry.py remove   # 摘掉该条目（dsh 会卸载它）
  python3 _tab_entry.py check    # 只检查，退出码 0=已注册
"""
import os
import re
import shutil
import sys
import time

ENTRY_ID = "florr-dashboard"
ENTRY_NAME = "dsh-florr-dashboard"
BEGIN = "# >>> florr-dashboard tab (managed by install.sh) >>>"
END = "# <<< florr-dashboard tab <<<"

BLOCK = f"""{BEGIN}
# 把「挂机面板」注册为一个 Loader 条目 —— 这是它出现在侧边栏 + 菜单里的**必要条件**：
# client-modules 只服务"已启用的 Loader 条目"，仅仅把包装进 node_modules 不会生效。
# 撤销：跑 `python3 _tab_entry.py remove`（或删掉本段）即可，无需重启。
- insert:
    - id: {ENTRY_ID}
      name: {ENTRY_NAME}
{END}"""


def patch_path(profile="web"):
    return os.path.expanduser(f"~/.dsh/profiles/{profile}/cordis.patch.yml")


def read(p):
    with open(p, encoding="utf-8") as f:
        return f.read()


def write(p, s):
    shutil.copy(p, f"{p}.bak-{time.strftime('%Y%m%d-%H%M%S')}")
    with open(p, "w", encoding="utf-8") as f:
        f.write(s)


def is_registered(s):
    if BEGIN in s:
        return True
    # 兼容不带标记的手写条目
    return bool(re.search(rf"^\s*-\s*id:\s*['\"]?{re.escape(ENTRY_ID)}['\"]?\s*$", s, re.M)) and \
        bool(re.search(rf"^\s*name:\s*['\"]?{re.escape(ENTRY_NAME)}['\"]?\s*$", s, re.M))


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else "add"
    profile = "web"
    for a in sys.argv[2:]:
        if a.startswith("--profile="):
            profile = a.split("=", 1)[1]
    p = patch_path(profile)

    if not os.path.exists(p):
        print(f"❌ 找不到 profile 补丁文件：{p}", file=sys.stderr)
        print("   （profile 名不对？默认 web；可用 --profile=<name> 指定）", file=sys.stderr)
        return 1

    s = read(p)

    if mode == "check":
        if is_registered(s):
            print(f"✅ 「挂机面板」Loader 条目已注册（{p}）")
            return 0
        print(f"❌ 未注册：{p} 里没有 id={ENTRY_ID} 的插入条目（侧边栏不会出现该标签）")
        return 1

    if mode == "remove":
        new = re.sub(re.escape(BEGIN) + r".*?" + re.escape(END) + r"\n?", "", s, flags=re.S)
        if new == s:
            print("本来就没注册（带标记的段落不存在）")
            return 0
        write(p, new)
        print(f"✅ 已摘掉 Loader 条目：{p}")
        print("   dsh 是 live 热加载，几秒内该标签会消失；无需重启。")
        return 0

    if mode != "add":
        print(f"未知动作：{mode}（用 add / remove / check）", file=sys.stderr)
        return 2

    if is_registered(s):
        print(f"✅ 已注册，跳过（{p}）")
        return 0

    write(p, s.rstrip() + "\n\n" + BLOCK + "\n")
    print(f"✅ 已注册 Loader 条目 → {p}")
    print("   profile 是 patchReload: live，保存即热生效（无需重启 dsh）。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
