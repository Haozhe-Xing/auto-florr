#!/usr/bin/env python3
"""把 127.0.0.1:<port> 加进 dsh 侧边栏的回环地址白名单。

dsh-better-sidebar 的内嵌浏览器**默认拦掉一切本机地址**（localhost / 127.0.0.1），
地址栏会直接拒绝。它的 `browserAllowedLoopback` 就是白名单，默认为空 —— 不加这一条，
本地面板在侧边栏里根本打不开。

两条路都走，因为它们管的是两件事：

  1. **写配置文件**（`~/.dsh/profiles/web/cordis.patch.yml`）
     → 管的是**重启之后**。按 id 合并到已有的 `web-ui-better-sidebar` 条目上，
       绝不复制挂载（重复挂载会让 /sidebar/api 注册两次，整个插件树启动失败）。
       改前自动备份 `cordis.patch.yml.bak-<时间戳>`。

  2. **调运行时 API**（`/sidebar/api/settings.update`）
     → 管的是**现在**。实测**改配置文件进不到已经跑着的 dsh 进程里**：
       文件改完再用 settings.get 读回来，白名单仍是空的（`patchReload: live`
       说的不是这回事）。必须打一次 API 才即时生效。

token 从 ~/.dsh/dsh.stdout.log 里那行 "dsh web: http://...?token=..." 取；
本机请求显式绕过代理（`ProxyHandler({})`）—— 否则会被 HTTP_PROXY 拦掉。

用法：
  _allow_loopback.py <port>
"""
import json
import pathlib
import re
import shutil
import sys
import time
import urllib.error
import urllib.request

DEFAULT_PATCH = "~/.dsh/profiles/web/cordis.patch.yml"
LOG = "~/.dsh/dsh.stdout.log"
NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


# ─────────────────────────── 1. 配置文件 ───────────────────────────
def write_patch(port, patch_path=None):
    patch = pathlib.Path(patch_path or DEFAULT_PATCH).expanduser()
    if not patch.exists():
        return f"跳过：没找到 {patch}（profile 不是 web？）"

    s = patch.read_text()
    host = f"127.0.0.1:{port}"
    if re.search(rf"\b{re.escape(host)}\b", s):
        return f"配置文件里已有 {host}"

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
# 注意：改这里**只对下次重启生效** —— 当前跑着的进程要打 settings.update API。
- id: web-ui-better-sidebar
  config:
    browserAllowedLoopback: "{host}"
"""
        action = "新增白名单条目"
    patch.write_text(s)
    return f"{action}： {host}（已备份原文件）"


# ─────────────────────────── 2. 运行时 API ────────────────────────
def dsh_endpoint():
    """从 dsh 的启动日志里抠出 base url 和 token。"""
    p = pathlib.Path(LOG).expanduser()
    if not p.exists():
        return None, None
    hits = re.findall(r"dsh web:\s*(http://\S+?)\?token=([A-Za-z0-9_\-]+)", p.read_text(errors="replace"))
    return hits[-1] if hits else (None, None)


def call(base, token, method, payload, timeout=8):
    req = urllib.request.Request(
        f"{base.rstrip('/')}/sidebar/api/{method}",
        data=json.dumps(payload).encode(),
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"},
        method="POST",
    )
    with NO_PROXY_OPENER.open(req, timeout=timeout) as r:
        return json.loads(r.read().decode())


def patch_runtime(port):
    base, token = dsh_endpoint()
    if not base:
        return "没找到运行中的 dsh（看 ~/.dsh/dsh.stdout.log）—— 重启后靠配置文件生效"
    host = f"127.0.0.1:{port}"
    try:
        cur = call(base, token, "settings.get", {})
        have = ((cur.get("value") or {}).get("value") or {}).get("browserAllowedLoopback", "")
        if not re.search(rf"\b{re.escape(host)}\b", have or ""):
            call(base, token, "settings.update", {"patch": {"browserAllowedLoopback": host}})
        probe = call(base, token, "browser.probe", {"url": f"http://{host}/"})
        if probe.get("ok") and (probe.get("value") or {}).get("reachable"):
            return f"已即时生效：browser.probe http://{host}/ → 可达"
        return f"改了，但探测没通过： {probe}"
    except urllib.error.HTTPError as e:
        return f"打 API 失败 HTTP {e.code}（token 过期就重启一次 dsh）"
    except Exception as e:                                  # dsh 关着 / 面板没起
        return f"打 API 失败： {e}"


if __name__ == "__main__":
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    port = sys.argv[1]
    print(f"[配置文件] {write_patch(port)}")
    print(f"[运行时]   {patch_runtime(port)}")
    print()
    print(f"侧边栏里：右侧栏 → 🌐 浏览器 tab → 地址栏输入 http://127.0.0.1:{port}/")
