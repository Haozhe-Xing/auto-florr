#!/usr/bin/env python3
"""把 127.0.0.1:<port> 加进 dsh 侧边栏的回环地址白名单。

dsh-better-sidebar 的内嵌浏览器**默认拦掉一切本机地址**（localhost / 127.0.0.1），
地址栏会直接拒绝。它的 `browserAllowedLoopback` 就是白名单，默认为空 —— 不加这一条，
本地面板在侧边栏里根本打不开。

改的是 `~/.dsh/profiles/web/cordis.patch.yml`（用户层）。按 id 合并到已存在的
`web-ui-better-sidebar` 条目上，**不会重复挂载**（重复挂载会让 /sidebar/api 注册两次，
整个插件树启动失败）。改前自动备份成 `cordis.patch.yml.bak-<时间戳>`。

用法：
  _allow_loopback.py <port> [patch路径]
"""
import pathlib
import re
import shutil
import sys
import time

DEFAULT_PATCH = "~/.dsh/profiles/web/cordis.patch.yml"


def allow(port, patch_path=None):
    patch = pathlib.Path(patch_path or DEFAULT_PATCH).expanduser()
    if not patch.exists():
        return f"skip: 没找到 {patch}（profile 不是 web？）"

    s = patch.read_text()
    host = f"127.0.0.1:{port}"
    if re.search(rf"\b{re.escape(host)}\b", s):
        return f"ok: 白名单里已有 {host}"

    shutil.copy(patch, f"{patch}.bak-{time.strftime('%Y%m%d-%H%M%S')}")

    m = re.search(r'^([ \t]*)browserAllowedLoopback:[ \t]*"?([^"\n]*?)"?[ \t]*$', s, re.M)
    if m:
        indent, val = m.group(1), m.group(2)
        parts = [x.strip() for x in val.split(",") if x.strip()]
        parts.append(host)
        s = s[:m.start()] + f'{indent}browserAllowedLoopback: "{", ".join(parts)}"' + s[m.end():]
        action = "追加到已有白名单"
    else:
        s = s.rstrip("\n") + f"""

# ── florr 挂机面板：让侧边栏浏览器能访问本机面板 ──────────────────
# dsh-better-sidebar 的侧边栏浏览器默认**拦截一切本机地址**（localhost / 127.0.0.1），
# 地址栏会直接拒绝。browserAllowedLoopback 是它的回环地址白名单，加上 {host}
# 之后侧边栏 → 浏览器 tab 就能打开挂机面板。沙箱隔离仍然生效（不透明源 iframe）。
# 由 sidebar.sh / extras/dsh/install.sh 维护，改端口时重跑即可。
- id: web-ui-better-sidebar
  config:
    browserAllowedLoopback: "{host}"
"""
        action = "新增白名单条目"
    patch.write_text(s)
    return f"ok: {action} {host}（{patch}，已备份原文件）"


if __name__ == "__main__":
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    print(allow(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else None))
