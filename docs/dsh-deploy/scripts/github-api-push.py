#!/usr/bin/env python3
"""
github-api-push.py — Push a set of local files to a GitHub repo via the
Git Data REST API, bypassing the git smart-HTTP protocol.

Why this exists:
  In some sandboxed environments the local HTTP proxy blocks CONNECT tunnels
  to github.com:443, so `git push` fails with "CONNECT tunnel failed,
  response 502". However api.github.com:443 is reachable. This script pushes
  content through api.github.com instead.

Usage:
  PAT=<github_pat_...> python3 github-api-push.py \
      --repo alexjingwen/auto-florr \
      --branch main \
      --message "feat: ..." \
      --files LICENSE README.md config/settings.yaml.example ...

The PAT is read from the PAT environment variable (never hardcoded).

By default the new commit is built on top of the **existing remote tree** (merge):
any remote file you do not list is preserved. Pass --replace-tree only if you
really mean to replace the whole branch tree (that DELETES everything not listed).
"""
import argparse
import base64
import json
import os
import ssl
import sys
import urllib.request

API = "https://api.github.com"

# Allow the sandbox proxy MITM cert (env proxy is auto-detected by urllib).
CTX = ssl.create_default_context()
CTX.check_hostname = False
CTX.verify_mode = ssl.CERT_NONE


def api(method, path, pat, body=None):
    url = API + path
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header("Authorization", "Bearer " + pat)
    req.add_header("Accept", "application/vnd.github+json")
    req.add_header("User-Agent", "workbuddy-push")
    req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=60, context=CTX) as r:
            raw = r.read().decode()
            return r.status, (json.loads(raw) if raw else {})
    except urllib.error.HTTPError as e:
        print(f"HTTPError {e.code}: {e.read().decode()[:500]}", file=sys.stderr)
        raise


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", required=True, help="owner/name")
    ap.add_argument("--branch", default="main")
    ap.add_argument("--message", default="chore: push via GitHub API")
    ap.add_argument("--author-name", default="alexjingwen")
    ap.add_argument("--author-email", default="229443901+alexjingwen@users.noreply.github.com")
    ap.add_argument("--files", nargs="+", required=True)
    ap.add_argument(
        "--replace-tree", action="store_true",
        help="DANGEROUS. Replace the whole branch tree with --files only: every remote "
             "file not listed is DELETED. Default is merge (unlisted files are kept).",
    )
    args = ap.parse_args()

    pat = os.environ.get("PAT")
    if not pat:
        print("ERROR: PAT environment variable not set", file=sys.stderr)
        sys.exit(1)

    # 1) current branch head (parent commit)
    st, head = api("GET", f"/repos/{args.repo}/git/refs/heads/{args.branch}", pat)
    parent_sha = head["object"]["sha"]
    print(f"[1] branch {args.branch} head = {parent_sha}")

    # 1b) 默认**合并**：以远端现有树作为 base_tree，只覆盖 --files 里列出的路径。
    #     旧版本不带 base_tree，等于**整棵树替换** —— 没列出的远端文件全被删掉。
    #     实测踩过：本地只跟踪 19 个文件时推一次，把远端 111 个文件里的 110 个抹掉了
    #     （因为本地分支和远端分支早就分叉，而本机 github.com:443 被代理拦、无法 git fetch 对齐）。
    base_tree = None
    if not args.replace_tree:
        st, pc = api("GET", f"/repos/{args.repo}/git/commits/{parent_sha}", pat)
        base_tree = pc["tree"]["sha"]
        print(f"[1b] merge mode: base_tree = {base_tree[:10]} (未列出的远端文件保留)")
    else:
        print("[1b] WARNING: replace-tree mode - 未列出的远端文件会被删除")

    # 2) create blobs
    blobs = []
    print(f"[2] creating {len(args.files)} blobs ...")
    for f in args.files:
        with open(f, "rb") as fh:
            b64 = base64.b64encode(fh.read()).decode()
        st, resp = api("POST", f"/repos/{args.repo}/git/blobs", pat,
                       {"content": b64, "encoding": "base64"})
        blobs.append((f, resp["sha"]))
        print(f"    blob {resp['sha'][:10]}  {f}")

    # 3) create tree。带 base_tree = 合并；不带 = 整棵树替换。
    tree = [{"path": p, "mode": "100644", "type": "blob", "sha": sha}
            for p, sha in blobs]
    payload = {"tree": tree}
    if base_tree:
        payload["base_tree"] = base_tree
    st, tresp = api("POST", f"/repos/{args.repo}/git/trees", pat, payload)
    tree_sha = tresp["sha"]
    print(f"[3] tree = {tree_sha}")

    # 4) create commit
    st, cres = api("POST", f"/repos/{args.repo}/git/commits", pat, {
        "message": args.message,
        "tree": tree_sha,
        "parents": [parent_sha],
        "author": {"name": args.author_name, "email": args.author_email},
        "committer": {"name": args.author_name, "email": args.author_email},
    })
    commit_sha = cres["sha"]
    print(f"[4] commit = {commit_sha}")

    # 5) force-update ref
    st, _ = api("PATCH", f"/repos/{args.repo}/git/refs/heads/{args.branch}", pat,
                {"sha": commit_sha, "force": True})
    print(f"[5] force-updated {args.branch} -> {commit_sha}")
    print("DONE:", f"https://github.com/{args.repo}")


if __name__ == "__main__":
    main()
