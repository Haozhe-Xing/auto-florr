#!/usr/bin/env python3
"""Push local commits to GitHub via the REST API (Git Data API).

为什么需要它：本机的出网代理**拦 github.com:443**（CONNECT 502；直连超时），
只有 api.github.com 放通 —— 所以 `git push` 根本连不上。这个脚本用 API 把本地
提交重放成远端提交：逐个 commit 建 blob → 建 tree → 建 commit → 移 ref，
**历史是一比一保留的**（不会把多个提交压成一个）。

用法：
    python3 tools/push-via-api.py                 # 推 origin/main..HEAD 的全部提交
    python3 tools/push-via-api.py --dry-run       # 只列将要推的提交和文件数
    python3 tools/push-via-api.py --repo o/r --branch main

PAT 只在运行时从 ~/.git-credentials 读出，通过内存传给 API，不落盘、不打印。
"""
import argparse
import base64
import hashlib
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request

API = "https://api.github.com"


def git(*args, binary=False):
    out = subprocess.run(["git", *args], capture_output=True, check=True).stdout
    return out if binary else out.decode("utf-8", "replace")


def get_token():
    path = os.path.expanduser("~/.git-credentials")
    try:
        with open(path) as fh:
            for line in fh:
                m = re.match(r"https?://[^:/]+:([^@]+)@github\.com", line.strip())
                if m:
                    return m.group(1)
    except FileNotFoundError:
        pass
    raise SystemExit("~/.git-credentials 里没有 github.com 的凭据")


class Api:
    def __init__(self, token):
        self.token = token

    def call(self, method, path, payload=None):
        data = json.dumps(payload).encode() if payload is not None else None
        req = urllib.request.Request(API + path, data=data, method=method)
        req.add_header("Authorization", "Bearer " + self.token)
        req.add_header("Accept", "application/vnd.github+json")
        req.add_header("X-GitHub-Api-Version", "2022-11-28")
        req.add_header("User-Agent", "auto-florr-push-via-api")
        if data is not None:
            req.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=180) as r:
                body = r.read()
            return json.loads(body) if body else {}
        except urllib.error.HTTPError as e:
            detail = e.read()[:1200].decode("utf-8", "replace")
            raise SystemExit(f"API {method} {path} -> {e.code}\n{detail}")


def local_tree():
    return git("rev-parse", "HEAD^{tree}").strip()


def remote_blobs(api, repo, commit_sha):
    t = api.call("GET", f"/repos/{repo}/git/trees/{commit_sha}?recursive=1")
    return {e["path"]: e for e in t["tree"] if e["type"] == "blob"}


def sync_tree(api, repo, branch, message, dry_run):
    """把本地 HEAD 的树补齐到远端：只增改，**绝不删**远端多出来的文件。

    用它的典型场景：远端那条线是被 API 直接推出来的，本地 tracking ref 对不上，
    重放提交历史没有意义 —— 但两边内容还差几个文件，直接按树对齐最省事。
    """
    base = api.call("GET", f"/repos/{repo}/git/ref/heads/{branch}")["object"]["sha"]
    base_tree = api.call("GET", f"/repos/{repo}/git/commits/{base}")["tree"]["sha"]
    rmap = remote_blobs(api, repo, base)

    lmap = {}
    for line in git("ls-tree", "-r", "HEAD").splitlines():
        meta, _, path = line.partition("\t")
        mode, _typ, sha = meta.split()
        lmap[path] = (mode, sha)

    todo = [p for p in lmap if p not in rmap or rmap[p]["sha"] != lmap[p][1] or rmap[p]["mode"] != lmap[p][0]]
    print(f"[+] 本地 {len(lmap)} 个文件 / 远端 {len(rmap)} 个 → 需要同步 {len(todo)} 个")
    for p in todo:
        print(f"      {p}")
    if not todo or dry_run:
        return

    entries = []
    for path in todo:
        mode, _ = lmap[path]
        blob = git("cat-file", "blob", f"HEAD:{path}", binary=True)
        created = api.call("POST", f"/repos/{repo}/git/blobs", {
            "content": base64.b64encode(blob).decode(), "encoding": "base64",
        })
        entries.append({"path": path, "mode": mode, "type": "blob", "sha": created["sha"]})

    tree = api.call("POST", f"/repos/{repo}/git/trees", {"base_tree": base_tree, "tree": entries})
    commit = api.call("POST", f"/repos/{repo}/git/commits", {
        "message": message or "chore: 补齐本地有而远端缺失的文件（本地树与远端树对齐）",
        "tree": tree["sha"], "parents": [base],
    })
    api.call("PATCH", f"/repos/{repo}/git/refs/heads/{branch}", {"sha": commit["sha"]})
    print(f"\n[+] 已推送 -> https://github.com/{repo}/tree/{branch}  ({commit['sha'][:8]})")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", default="alexjingwen/auto-florr")
    ap.add_argument("--branch", default="main")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--sync-tree", action="store_true",
                    help="不重放提交历史，直接把「本地 HEAD 的树」补到远端（只增改，绝不删远端多出来的文件）")
    ap.add_argument("--message", default=None, help="配合 --sync-tree 使用的提交信息")
    ap.add_argument("--force", action="store_true",
                    help="忽略「远端已包含本地内容」的守卫（会重放提交，远端会出现重复提交）")
    args = ap.parse_args()

    repo, branch = args.repo, args.branch
    api = Api(get_token())

    if args.sync_tree:
        sync_tree(api, repo, branch, args.message, args.dry_run)
        return

    commits = git("rev-list", "--reverse", f"origin/{branch}..HEAD").split()
    if not commits:
        print(f"没有落后于 origin/{branch} 的本地提交，无需推送。")
        return

    print(f"[+] 待推送 {len(commits)} 个提交：")
    for c in commits:
        subj = git("log", "-1", "--format=%h %s", c).strip()
        n = len([l for l in git("diff", "--no-renames", "--name-status", f"{c}^", c).splitlines() if l.strip()])
        print(f"      {subj}   ({n} 个文件)")

    if args.dry_run:
        return

    base = api.call("GET", f"/repos/{repo}/git/ref/heads/{branch}")["object"]["sha"]
    print(f"[+] 远端 {branch} 当前 = {base[:8]}")

    # 🔴 守卫：本地 origin/<branch> 这个 tracking ref 可能是**过期的**（远端曾被 API 直接推过，
    #    本地没 fetch 到），于是 rev-list 会列出「其实内容已经在远端」的提交。真照着重放就会
    #    在远端造出一串重复提交。
    #
    #    判据不能是"两棵树完全相等" —— **远端树完全可能是本地树的超集**：远端有一批本地
    #    从未跟踪的文件（专家包 agents/ avatars/ config/ docs/dsh-deploy/ .codebuddy-plugin/，
    #    实测 142 个）。2026-09-26 就栽在这儿：第二次推时按"树相等"判断不通过，于是把已经
    #    推过的 5 个提交原样又回放了一遍。改成逐条比对：本地每个条目都已在远端 → 收工。
    lmap = {}
    for line in git("ls-tree", "-r", "HEAD").splitlines():
        meta, _, path = line.partition("\t")
        mode, _typ, sha = meta.split()
        lmap[path] = (mode, sha)

    base_tree = api.call("GET", f"/repos/{repo}/git/commits/{base}")["tree"]["sha"]
    rmap = {e["path"]: e for e in
            api.call("GET", f"/repos/{repo}/git/trees/{base_tree}?recursive=1")["tree"]}
    missing = [p for p, (mode, sha) in lmap.items()
               if rmap.get(p) is None or rmap[p]["mode"] != mode or rmap[p]["sha"] != sha]
    extra = len([p for p in rmap if p not in lmap])

    if not missing:
        print(f"[=] 远端已包含本地全部 {len(lmap)} 个条目"
              f"（另有 {extra} 个只存在于远端的文件），无需重放。要强推加 --force。")
        if not args.force:
            return
    elif len(missing) == len(lmap):
        print(f"[=] 远端一个本地条目都没有（{extra} 个文件都是远端独有的），按全新推送处理。")
    else:
        print(f"[i] 远端缺 {len(missing)} / 本地 {len(lmap)} 个条目。")

    # 🔴 再往前退一步：**逐个提交**判断它的内容在远端是否已经存在。
    #    本地 origin/<branch> 一旦过期（远端被 API 直接推过、本地没 fetch），rev-list
    #    列出的提交里就混着一批"其实早就在远端"的 —— 上面那个"整个树"的判断挡不住它们
    #    （它们确实还缺几个文件），于是第二次推送会把旧提交原样再回放一遍。2026-09-26
    #    已经这么干过一次，远端 main 里多出 5 个一模一样的提交。
    #    规则：**只重放第一个内容还不完整那个提交及其后的全部** —— 它之前的都已经在远端了。
    def covered(sha):
        # 这个提交改动过的文件，在 HEAD 里还动过的话，远端"更晚的值"是**正常**的
        # （例：eee27a2 把 .gitignore 定成 150B，257af6d 又改成 701B，远端 tip 上是 701B 是对的）。
        # 只比对**后面不会再被覆盖**的那些路径，否则就会误判成"还没推" → 重复回放。
        try:
            later = {l.split()[-1] for l in
                     git("diff", "--no-renames", "--name-only", sha, "HEAD").splitlines() if l.strip()}
            diff = git("diff", "--no-renames", "--name-status", f"{sha}^", sha)
        except subprocess.CalledProcessError:   # 根提交没有 ^，按"没查到"处理
            return False
        for line in diff.splitlines():
            if not line.strip():
                continue
            status, _, path = line.partition("\t")
            status = status.strip()
            if path in later:            # 后面还会被覆盖，远端是更晚的值 —— 不算缺
                continue
            meta = git("ls-tree", sha, "--", path).split() or []
            mode, dst_sha = (meta[0], meta[2]) if len(meta) >= 3 else (None, None)
            have = rmap.get(path)
            if status.startswith("D"):
                ok = have is None                       # 删掉的：远端也不该有
            else:
                # rmap 里的元素是 tree 条目（dict），不是元组
                ok = have is not None and (have["mode"], have["sha"]) == (mode, dst_sha)
            if not ok:
                return False
        return True

    skip = 0
    for i, c in enumerate(commits):
        if not covered(c):
            break
        skip = i + 1
        print(f"[=] 跳过（内容远端已有）：{git('log', '-1', '--format=%h %s', c).strip()}")
    if skip:
        commits = commits[skip:]
    if not commits:
        print("[=] 剩下的提交远端全有了，无需重放。")
        return

    for c in commits:
        subj = git("log", "-1", "--format=%h %s", c).strip()
        message = git("log", "-1", "--format=%B", c)
        base_tree = api.call("GET", f"/repos/{repo}/git/commits/{base}")["tree"]["sha"]

        # 🔴 base 树（远端实况）可能和本地历史分叉：远端早已完成的改名/删除/新提交，
        #    会让本地 diff 出现「删一个远端根本不存在的路径」→ POST /git/trees 422
        #    GitRPC::BadObjectState（2026-12-05 实测：远端已把三个根目录 .md 移进 docs/，
        #    本地重放 562341f 的删除条目就炸在这）。所以 entries 一律对照 base 树实况过滤。
        bmap = {e["path"]: e for e in
                api.call("GET", f"/repos/{repo}/git/trees/{base_tree}?recursive=1")["tree"]}

        entries = []
        for line in git("diff", "--no-renames", "--name-status", f"{c}^", c).splitlines():
            if not line.strip():
                continue
            status, _, path = line.partition("\t")
            status = status.strip()
            if status.startswith("D"):
                if bmap.get(path, {}).get("type") != "blob":
                    continue          # 远端本来就没有（或是个目录）—— 删除已是事实，不用再造
                # sha=None 表示在 base_tree 上删掉这条
                entries.append({"path": path, "mode": "100644", "type": "blob", "sha": None})
                continue
            mode = git("ls-tree", c, "--", path).split()[0]      # 100644 / 100755 / 120000
            blob = git("cat-file", "blob", f"{c}:{path}", binary=True)
            # 自检：git 的 blob sha 是 sha1(b"blob <len>\0" + 内容)，不是直接对内容取 sha1。
            # 对不上说明取字节这一段坏了，宁可不推也不要静默产出坏历史。
            digest = hashlib.sha1(b"blob %d\0" % len(blob) + blob).hexdigest()
            if digest != git("rev-parse", f"{c}:{path}").strip():
                raise SystemExit(f"取回的字节对不上 blob（{path}）—— git 取字节这一段不可信，"
                                 "宁可不推也不要静默传错")
            if mode == "120000":                                  # 符号链接：内容就是目标路径
                mode = "100644"
            re_ = bmap.get(path)
            if re_ and re_.get("type") == "blob" and re_.get("sha") == digest and re_.get("mode") == mode:
                continue          # 远端已经有完全相同的内容 —— 再传一遍是纯浪费，还会放大分叉
            created = api.call("POST", f"/repos/{repo}/git/blobs", {
                "content": base64.b64encode(blob).decode(),
                "encoding": "base64",
            })
            entries.append({"path": path, "mode": mode, "type": "blob", "sha": created["sha"]})

        if entries:
            tree = api.call("POST", f"/repos/{repo}/git/trees", {"base_tree": base_tree, "tree": entries})
            tree_sha = tree["sha"]
        else:
            # 整个提交的内容远端都已有 —— 不造 tree，直接用 base 树建提交，保住 1:1 的提交序列
            tree_sha = base_tree
            print(f"      · {subj}  (全部条目远端已有，按空变更记档)")
        commit = api.call("POST", f"/repos/{repo}/git/commits", {
            "message": message, "tree": tree_sha, "parents": [base],
        })
        base = commit["sha"]
        print(f"      ✓ {subj}  -> {base[:8]}  ({len(entries)} 条 tree 条目)")

    api.call("PATCH", f"/repos/{repo}/git/refs/heads/{branch}", {"sha": base})
    print(f"\n[+] 已推送 -> https://github.com/{repo}/tree/{branch}  ({base[:8]})")
    print("[i] 本地的 origin/{0} 还没更新，跑：git fetch origin {0}".format(branch))


if __name__ == "__main__":
    main()
