#!/usr/bin/env python3
"""Push the web-game-autoplay expert package to GitHub via the REST API.

Wraps scripts/github-api-push.py, which needs an explicit file list. Doing the
directory walk in Python avoids shell array/word-splitting quirks (the sandbox
shell is a shim that rejects both bash `${!v}` and zsh `${(f)}` syntax).

The PAT is read from ~/.git-credentials at runtime and passed to the child
process via the PAT env var only -- never written to disk or printed.
"""
import os
import re
import subprocess
import sys

ROOT = os.path.expanduser("~/.workbuddy/plugins/marketplaces/my-experts/plugins/web-game-autoplay")
PUSH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts", "github-api-push.py")
REPO = "alexjingwen/auto-florr"
BRANCH = "main"

MSG = """fix: 侧边栏「挂机面板」标签真正能出现 —— 修掉发现机制、inject、以及一处会拖垮 dsh 启动的配置（v1.9.1）

用户要求"在 dsh 界面里能连上面板"。上一版（v1.8.1）把面板做成了 dsh 客户端插件，
但标签**一直没出现**。这次把机制读源码搞清楚了，并做了可复现的修复。

## 根因（读 dsh 源码 + 实测，之前的猜测是错的）
dsh-web 的 @deepseek-ai/dsh-client-modules **只扫描「已启用的 Loader 条目」**，
把每个条目的包按其 dsh.client 声明 served 到 /plugins，浏览器再懒加载执行
lib/client.js 的 apply()。Loader 条目 = dsh.profile.bundles 层栈
**＋ 用户补丁层 cordis.patch.yml 里 insert 的条目**。

- 「把包拷进 node_modules 就会被自动发现」是**错的** —— 旧版 install.sh 只做了这一步，
  所以标签永远不出现。
- 早先"dsh-ego-browser 能加载 ⇒ dsh 扫的是 bundles 依赖闭包"的推断也不对：
  实测 dsh-ego-browser **不是**任何 bundle 的依赖，它压根没被加载。
- profile 设了 patchReload: live，补丁文件被 watch ⇒ insert 一个新条目**热生效、无需重启**
  （实测：insert 后数秒内 host 模块被 import、apply() 执行）。

## 修了什么
1. **新增 extras/dsh/_tab_entry.py**：幂等地把插件注册成一个 Loader 条目
   （往 profile 的 cordis.patch.yml insert 一行，带受管标记；remove/check 同样支持）。
   install.sh 现在在拷包之后**必须**调它；--check 会校验条目是否已注册；--uninstall 会摘掉。
2. **插件 package.json**：dsh.client.inject 由 ["@deepseek-ai/dsh-client-runtime"] 改为 **[]** ——
   该模块在当前安装里**解析不到**，而 composition 会**拒绝**解析不到的模块请求（bundle 直接不激活）。
   lib/client.js 本就只 require 基线模块 react，不需要声明任何额外模块请求。
3. 文档订正：去掉"自动扫描 node_modules"与"传递依赖闭包"两处错误说法；
   pitfalls.md 新增第七节（Loader 条目机制 / disabled vs enable / 条目 id ≠ 包名 /
   读 __DSH_BOOT__ 自查 / launchd 托管重启方式）。

## 顺带修好了一个"预置的配置腐烂"（不修则 dsh 根本起不来）
为了让新条目生效重启 dsh 时，暴露出 profile 里积累的坏配置 —— 老进程一直没重启，从没暴露：
- `@zhujunpeng12/dsh-memory-system` 仍在 dsh.profile.bundles 里，而它自己的 patch 用**未加 scope**
  的 name → 解析失败；
- 多处想禁用插件的写法是 `enable: false`，但 **Loader 只认 `disabled: true`**（`enable` 被忽略）
  → 等于没禁用；而且 id 写错了（真实 id：dsh-memory-vault→`dsh-memory`、dsh-loom→`meta-validate`、
  dsh-obsidian→`obsidian`）；
- `@yeesy369/dsh-tool-browser` inject 了 cordis 服务 `browser`，但没有任何包提供它 → 永远 pending，
  而 dsh 启动断言"所有条目必须激活" → 整个 dsh 崩溃循环。
均按用户原本的意图（注释里写着"已禁用/已移除"）修正，dsh 现已正常启动。

## 验证
- install.sh --check 全绿（含"已注册为 Loader 条目"）。
- 拿启动日志 token 读认证后的首页 → __DSH_BOOT__ 里出现
  {"id":"dsh-florr-dashboard","url":"/plugins/??dsh-florr-dashboard/client.js&rev=…","inject":[]}，
  且该 URL 能取到含 registerTab 的 JS（HTTP 200）。
- _tab_entry.py 在临时 profile 上跑过 remove/check/add/幂等 全通过。

版本 1.9.0 → 1.9.1。"""


def get_token():
    path = os.path.expanduser("~/.git-credentials")
    with open(path) as fh:
        for line in fh:
            m = re.match(r"https?://[^:/]+:([^@]+)@github\.com", line.strip())
            if m:
                return m.group(1)
    raise SystemExit("no github.com credential in ~/.git-credentials")


def collect_files():
    out = []
    for dirpath, _dirnames, filenames in os.walk(ROOT):
        for fn in filenames:
            rel = os.path.relpath(os.path.join(dirpath, fn), ROOT)
            # local-only session marker, not part of the distributable package
            if rel == ".created-by-session":
                continue
            out.append(rel)
    return sorted(out)


def main():
    token = get_token()
    files = collect_files()
    print(f"[+] package root : {ROOT}")
    print(f"[+] files        : {len(files)}")
    for f in files[:5]:
        print(f"      {f}")
    print(f"      ... ({len(files) - 5} more)" if len(files) > 5 else "")

    env = dict(os.environ)
    env["PAT"] = token
    cmd = [
        "python3", PUSH,
        "--repo", REPO,
        "--branch", BRANCH,
        "--message", MSG,
    ] + ["--files"] + files
    rc = subprocess.run(cmd, cwd=ROOT, env=env).returncode
    if rc != 0:
        sys.exit(rc)
    print(f"\n[+] pushed -> https://github.com/{REPO}/tree/{BRANCH}")


if __name__ == "__main__":
    main()
