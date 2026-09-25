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
    #    在远端造出一堆重复提交。所以先比树：树一致就说明改动已经全在远端了，直接收工。
    if local_tree() == api.call("GET", f"/repos/{repo}/git/commits/{base}")["tree"]["sha"]:
        print("[=] 远端的内容已经和本地 HEAD 完全一致，无需重放。")
        return

    for c in commits:
        subj = git("log", "-1", "--format=%h %s", c).strip()
        message = git("log", "-1", "--format=%B", c)
        base_tree = api.call("GET", f"/repos/{repo}/git/commits/{base}")["tree"]["sha"]

        entries = []
        for line in git("diff", "--no-renames", "--name-status", f"{c}^", c).splitlines():
            if not line.strip():
                continue
            status, _, path = line.partition("\t")
            status = status.strip()
            if status.startswith("D"):
                # sha=None 表示在 base_tree 上删掉这条
                entries.append({"path": path, "mode": "100644", "type": "blob", "sha": None})
                continue
            mode = git("ls-tree", c, "--", path).split()[0]      # 100644 / 100755 / 120000
            blob = git("cat-file", "blob", f"{c}:{path}", binary=True)
            if mode == "120000":                                  # 符号链接：内容就是目标路径
                mode = "100644"
            created = api.call("POST", f"/repos/{repo}/git/blobs", {
                "content": base64.b64encode(blob).decode(),
                "encoding": "base64",
            })
            entries.append({"path": path, "mode": mode, "type": "blob", "sha": created["sha"]})

        tree = api.call("POST", f"/repos/{repo}/git/trees", {"base_tree": base_tree, "tree": entries})
        commit = api.call("POST", f"/repos/{repo}/git/commits", {
            "message": message, "tree": tree["sha"], "parents": [base],
        })
        base = commit["sha"]
        print(f"      ✓ {subj}  -> {base[:8]}  ({len(entries)} 条 tree 条目)")

    api.call("PATCH", f"/repos/{repo}/git/refs/heads/{branch}", {"sha": base})
    print(f"\n[+] 已推送 -> https://github.com/{repo}/tree/{branch}  ({base[:8]})")
    print("[i] 本地的 origin/{0} 还没更新，跑：git fetch origin {0}".format(branch))


if __name__ == "__main__":
    main()
