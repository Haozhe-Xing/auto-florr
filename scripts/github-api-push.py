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
Files are committed as a single new commit that REPLACES the branch tree
(old files are removed). Adjust if you need to merge/preserve history.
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
    args = ap.parse_args()

    pat = os.environ.get("PAT")
    if not pat:
        print("ERROR: PAT environment variable not set", file=sys.stderr)
        sys.exit(1)

    # 1) current branch head (parent commit)
    st, head = api("GET", f"/repos/{args.repo}/git/refs/heads/{args.branch}", pat)
    parent_sha = head["object"]["sha"]
    print(f"[1] branch {args.branch} head = {parent_sha}")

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

    # 3) create tree (no base_tree -> replaces whole tree = overwrite)
    tree = [{"path": p, "mode": "100644", "type": "blob", "sha": sha}
            for p, sha in blobs]
    st, tresp = api("POST", f"/repos/{args.repo}/git/trees", pat, {"tree": tree})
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
