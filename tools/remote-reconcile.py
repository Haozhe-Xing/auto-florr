#!/usr/bin/env python3
"""Reconcile the GitHub remote tree against the local repo tree.

为什么需要它：本机出网代理**拦 github.com:443**（`git fetch`/`git push` 连不上），
只有 api.github.com 放通。于是远端树可能和本地 `HEAD` 的树对不齐，而 git 的 tracking
ref 又早已过期（永远显示「ahead N」假象）。这个脚本直接走 GitHub REST API 来查、来删。

子命令：
    list-extra   列出「远端有、本地 HEAD 没有」的文件（remote-only）。常用于看清远端
                 到底比本地多带了什么 —— 例如一份已发布的专家/插件包。
    delete       通过 Contents API 删掉远端指定路径（每路径一次提交，只删指定路径、
                 不动其余）。默认 dry-run，加 --yes 才真删。--preset workbuddy 一键
                 移除 WorkBuddy/CodeBuddy 插件产物（保留 dsh 专家包）。

PAT 只在运行时从 ~/.git-credentials 读出，过内存传给 API，不落盘、不打印。
"""
import argparse
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
from collections import Counter, defaultdict

API = "https://api.github.com"
DEFAULT_REPO = "alexjingwen/auto-florr"
DEFAULT_BRANCH = "main"

# WorkBuddy/CodeBuddy 插件包的产物（与 dsh 专家包无关，可一键清理）。
WORKBUDDY_PRESET = [
    ".codebuddy-plugin/plugin.json",
    "agents/web-game-autoplay.md",
    "avatars/expert.png",
]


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
        if data is not None:
            req.add_header("Content-Type", "application/json")
        try:
            with urllib.request.urlopen(req, timeout=180) as r:
                body = r.read()
            return json.loads(body) if body else {}
        except urllib.error.HTTPError as e:
            detail = e.read()[:800].decode("utf-8", "replace")
            raise SystemExit(f"API {method} {path} -> {e.code}\n{detail}")


def local_tree_paths():
    out = {}
    for line in git("ls-tree", "-r", "HEAD").splitlines():
        meta, _, path = line.partition("\t")
        mode, _typ, sha = meta.split()
        out[path] = (mode, sha)
    return out


def remote_tree_paths(api, repo, branch):
    base = api.call("GET", f"/repos/{repo}/git/ref/heads/{branch}")["object"]["sha"]
    tree = api.call("GET", f"/repos/{repo}/git/trees/{base}?recursive=1")["tree"]
    return base, {e["path"]: e for e in tree if e.get("type") == "blob"}


def cmd_list_extra(args):
    api = Api(get_token())
    lmap = local_tree_paths()
    base, rmap = remote_tree_paths(api, args.repo, args.branch)
    extra = [p for p in rmap if p not in lmap]
    print(f"远端 {args.branch}@{base[:10]} 树文件总数: {len(rmap)}  | "
          f"本地 HEAD 文件总数: {len(lmap)}  | 仅远端独有: {len(extra)}")
    print()
    top = Counter()
    sample = defaultdict(list)
    for p in extra:
        parts = p.split("/")
        key = parts[0] if len(parts) > 1 else "(root)"
        top[key] += 1
        if len(sample[key]) < 4:
            sample[key].append(p)
    print("=== 按顶层目录分组（计数 + 样例）===")
    for k, n in top.most_common():
        print(f"\n[{k}]  {n} 个文件")
        for s in sample[k]:
            print(f"      {s}")
    root_files = [p for p in extra if "/" not in p]
    if root_files:
        print(f"\n[root 级零散文件] {len(root_files)} 个:")
        for f in root_files[:20]:
            print(f"      {f}")
    return 0


def cmd_delete(args):
    api = Api(get_token())
    paths = list(args.paths or [])
    if args.preset == "workbuddy":
        paths += WORKBUDDY_PRESET
    if not paths:
        print("没有要删的路径（用 --paths 或 --preset workbuddy）。")
        return 2

    base, rmap = remote_tree_paths(api, args.repo, args.branch)
    print(f"Repository: {args.repo}  branch: {args.branch}  (base {base[:10]})")
    print(f"Targets to remove ({len(paths)}):")
    plan = []
    for p in paths:
        print(f"    - {p}")
        if p in rmap:
            print(f"  [found] {p}  sha={rmap[p]['sha']}")
            plan.append((p, rmap[p]["sha"]))
        else:
            print(f"  [skip] {p}: 不在远端树中（已删或路径写错？）")

    if not plan:
        print("\n没有可删除的目标。")
        return 0

    print(f"\nPLAN: {len(plan)} 个文件将从远端 {args.branch} 删除。")
    if not args.yes:
        print("Dry-run only. 加 --yes 真正执行。")
        return 0

    print("\nApplying deletions...")
    for p, sha in plan:
        res = api.call("DELETE", f"/repos/{args.repo}/contents/{p}?ref={args.branch}",
                       {"message": f"chore: 远端清理（remote-reconcile）: {p}",
                        "sha": sha, "branch": args.branch})
        if "__error__" in res:
            print(f"  [FAIL] {p}: {res['__error__']}")
        else:
            c = res.get("commit", {}).get("sha", "")
            print(f"  [done] {p} -> commit {c[:10]}")
    print("\n完成。")
    return 0


def main():
    ap = argparse.ArgumentParser(description="Reconcile GitHub remote tree vs local HEAD (via API).")
    ap.add_argument("--repo", default=DEFAULT_REPO)
    ap.add_argument("--branch", default=DEFAULT_BRANCH)
    sub = ap.add_subparsers(dest="cmd", required=True)

    sub.add_parser("list-extra", help="列出远端有、本地没有的文件")

    d = sub.add_parser("delete", help="删掉远端指定路径（默认 dry-run）")
    d.add_argument("--paths", nargs="+", help="要删除的路径（可多个）")
    d.add_argument("--preset", choices=["workbuddy"], help="预设：移除 WorkBuddy 插件包")
    d.add_argument("--yes", action="store_true", help="真的执行删除（否则只打印计划）")

    args = ap.parse_args()
    if args.cmd == "list-extra":
        sys.exit(cmd_list_extra(args))
    if args.cmd == "delete":
        sys.exit(cmd_delete(args))


if __name__ == "__main__":
    main()
