#!/usr/bin/env python3
"""增量推送本地 skill 镜像到 alexjingwen/auto-florr（沙箱里 git push 走不通，走 Git Data API）。

映射：
  skills/<name>            <- ~/.workbuddy/skills/<name>   （远端已有的那几个）
  extras/dsh/<name>        <- ~/.dsh/skills/<name>         （远端 extras/dsh 下已有的那几个）
只上传内容真正变化的（按 git blob sha 比对），远端多出来的本地文件标为删除。
"""
import os, re, json, time, base64, hashlib, sys, urllib.request

REPO = os.environ.get("EGO_REPO") or os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
BRANCH = "main"
SKILLS_SRC = os.environ.get("EGO_MIRROR_SRC", os.path.join(REPO, "skills"))
DSH_SRC = os.path.expanduser("~/.dsh/skills")

cred = open(os.path.expanduser("~/.git-credentials"), encoding="utf-8").read()
m = re.search(r"https?://[^:@\s]+:([A-Za-z0-9_]+)@", cred) or re.search(r"password=([A-Za-z0-9_]+)", cred)
TOK = m.group(1)
H = {"Authorization": "token " + TOK, "Accept": "application/vnd.github+json",
     "User-Agent": "auto-florr-push", "Content-Type": "application/json"}


def api(method, path, body=None, tries=4):
    data = json.dumps(body).encode() if body is not None else None
    last = None
    for i in range(tries):
        try:
            req = urllib.request.Request("https://api.github.com" + path, data=data,
                                         headers=H, method=method)
            raw = urllib.request.urlopen(req, timeout=90).read()
            return json.loads(raw.decode("utf-8")) if raw else {}
        except Exception as e:
            last = e
            time.sleep(0.8 * (i + 1))
    raise last


def blob_sha(b: bytes) -> str:
    return hashlib.sha1(b"blob %d\0" % len(b) + b).hexdigest()


# ---------- 1. 远端树 ----------
ref = api("GET", f"/repos/{REPO}/git/ref/heads/{BRANCH}")
base_sha = ref["object"]["sha"]
tree = api("GET", f"/repos/{REPO}/git/trees/{base_sha}?recursive=1")
remote = {e["path"]: e for e in tree["tree"] if e["type"] == "blob"}
print(f"远端 {len(remote)} 个文件，base={base_sha[:12]}")

# ---------- 2. 本地镜像 ----------
remote_skills = sorted({p.split("/")[1] for p in remote if p.startswith("skills/") and p.count("/") >= 2})
remote_dsh = sorted({p.split("/")[2] for p in remote if p.startswith("extras/dsh/") and p.count("/") >= 3})
print("远端 skills:", remote_skills)
print("远端 extras/dsh:", remote_dsh)


def collect_subdir(root, name, remote_prefix):
    """收集 root/<name> 下的文件 → {remote_prefix/<name>/<rel>: local_abs}。"""
    d = os.path.join(root, name)
    out = {}
    if not os.path.isdir(d):
        return out
    for dirpath, dirnames, filenames in os.walk(d):
        dirnames[:] = [x for x in dirnames if x not in (".git", "__pycache__", "node_modules", "dist")]
        for fn in filenames:
            if fn in (".DS_Store",) or fn.endswith(".pyc"):
                continue
            lp = os.path.join(dirpath, fn)
            rel = os.path.relpath(lp, d)
            out[f"{remote_prefix}/{name}/{rel}".replace(os.sep, "/")] = lp
    return out


local = {}
# 已上镜的 skills（~/.workbuddy/skills）仍按白名单，不自动发现（避免误推个人技能）
for name in remote_skills:
    local.update(collect_subdir(SKILLS_SRC, name, "skills"))
# 已上镜的 dsh 插件（extras/dsh）按白名单
for name in remote_dsh:
    local.update(collect_subdir(DSH_SRC, name, "extras/dsh"))
# 自动发现 ~/.dsh/skills 下「带 dsh.plugin.json」的新插件：接口托管的 dsh 插件视为可上传，
# 新建目录无需先手动加进白名单（原 push_dsh_interface.py 的能力已并入此处）。
if os.path.isdir(DSH_SRC):
    for name in sorted(os.listdir(DSH_SRC)):
        d = os.path.join(DSH_SRC, name)
        if not os.path.isdir(d):
            continue
        if not os.path.exists(os.path.join(d, "dsh.plugin.json")):
            continue
        if name in remote_dsh:
            continue  # 已按白名单处理
        local.update(collect_subdir(DSH_SRC, name, "extras/dsh"))
print("本地镜像文件数:", len(local))

# ---------- 3. 差异 ----------
# ⚠️ 二进制文件（基准图 assets/*.png 等）**不能**走 tree 的内联 `content`：
#    Trees API 的内联 content 只当 UTF-8 文本处理，多传 `encoding: base64` 会被**静默忽略**，
#    结果远端存的是 base64 字符串本身（体积 ×4/3、内容全错）。
#    正解：先 POST /git/blobs（那里 encoding=base64 才有效）拿到 sha，再在 tree 里引用它。
#    踩过：fixture-ingame.png 155576 B 被推成 207436 B 的文本。
entries = []
pending_binary = []          # [(path, mode, raw_bytes)] —— 等过了 DRY 再建 blob，别留孤儿
changed, new, deleted = [], [], []
for path, lp in local.items():
    data = open(lp, "rb").read()
    sha = blob_sha(data)
    r = remote.get(path)
    if r and r.get("sha") == sha:
        continue
    mode = "100755" if os.access(lp, os.X_OK) else "100644"
    try:
        content = data.decode("utf-8")
        entries.append({"path": path, "mode": mode, "type": "blob", "content": content})
    except UnicodeDecodeError:
        pending_binary.append((path, mode, data))
    (changed if r else new).append(path)

# 本地镜像里没有、但远端在镜像范围内的 → **候选删除**。
#
# ⚠️ 两道保险，别去掉：
#   1) 「整目录本地无对应源」**不是**删除意图，而是「这台机器上没这个源的副本」。
#      典型：extras/dsh/florr-dashboard-plugin 的源在 node_modules 里（不在 ~/.dsh/skills），
#      它仍是仓库里的权威副本 —— 当初插件被清空正是靠它恢复的。若把它算作候选删除，
#      一旦有人跑 DELETE=1 就会删掉灾备源。故整目录缺失 → 跳过并单独提示。
#   2) 只有在「该目录本地存在」时，目录内个别文件的消失才算真删除（默认仍需 DELETE=1）。
remotely_only = []
del_candidates = []
for path in remote:
    if path in local:
        continue
    parts = path.split("/")
    if parts[0] == "skills" and len(parts) >= 3 and parts[1] in remote_skills:
        src_dir = os.path.join(SKILLS_SRC, parts[1])
    elif parts[0] == "extras" and len(parts) >= 4 and parts[1] == "dsh" and parts[2] in remote_dsh:
        src_dir = os.path.join(DSH_SRC, parts[2])
    else:
        continue
    if not os.path.isdir(src_dir):
        remotely_only.append((path, src_dir))
    else:
        del_candidates.append(path)

if remotely_only:
    print("\n[跳过] 远端有、但本机无对应源目录（视为远程独有，绝不自动删）：")
    for p, d in remotely_only:
        print(f"  = {p}   （本机缺 {d}）")

if del_candidates:
    print("\n[候选删除] 远端有、本地镜像里没有（默认不删，需 DELETE=1）：")
    for p in del_candidates:
        print("  ?", p)
    if os.environ.get("DELETE") == "1":
        for p in del_candidates:
            entries.append({"path": p, "mode": "100644", "type": "blob", "sha": None})
            deleted.append(p)
        print(f"  → DELETE=1，将删除 {len(deleted)} 个")
    else:
        print("  → 未设置 DELETE=1，保留")

print(f"\n新增 {len(new)} / 修改 {len(changed)} / 删除 {len(deleted)}")
for p in new:
    print("  +", p)
for p in changed:
    print("  ~", p)
for p in deleted:
    print("  -", p)

if not entries and not pending_binary:
    print("\n无变化，不提交")
    sys.exit(0)

if os.environ.get("DRY") == "1":
    print("\nDRY=1，到此为止")
    sys.exit(0)

# 现在才真建二进制 blob（DRY 时不会留下孤儿 blob）。
for path, mode, data in pending_binary:
    b = api("POST", f"/repos/{REPO}/git/blobs",
            {"content": base64.b64encode(data).decode("ascii"), "encoding": "base64"})
    # 自检：远端算出来的 blob sha 必须等于本地按原始字节算的 —— 不等就说明内容被改写过
    # （踩过：把 base64 文本当内容存进去，体积 ×4/3，sha 自然对不上）。
    want = blob_sha(data)
    if b["sha"] != want:
        raise SystemExit(f"[FATAL] 二进制 blob sha 不一致：{path}\n  远端 {b['sha']}\n  本地 {want}")
    entries.append({"path": path, "mode": mode, "type": "blob", "sha": b["sha"]})
    print(f"  [binary] {path}  {len(data)} B → blob {b['sha'][:12]} ✓")

# ---------- 4. tree → commit → ref ----------
new_tree = api("POST", f"/repos/{REPO}/git/trees",
               {"base_tree": base_sha, "tree": entries})
msg = os.environ.get("MSG") or (
    "可复用化：把 florr 硬编码抽成注册表可配置项\n\n"
    "- bagOpenCoord：开背包坐标不再写死中文键名（openAt / bag / backpack / inventory / 背包…）\n"
    "- backpack.drag / petalDetect：拖拽时序与像素检测阈值搬进注册表\n"
    "- loadout.rarities / rarityAlias / rarityColors / roleWords / identifyPrompt 可覆写\n"
    "- SKILL.md 补「接一个新应用」章节，并纠正过时的「拖拽未决」「必须分步移动」结论\n"
    "- 回归：test-loadout 142 / test-talents 29 / test-daemon 16 / test-strategy 54 / test-knowledge 49 / test-monitor 52"
)
commit = api("POST", f"/repos/{REPO}/git/commits",
             {"message": msg, "tree": new_tree["sha"], "parents": [base_sha]})
api("PATCH", f"/repos/{REPO}/git/refs/heads/{BRANCH}", {"sha": commit["sha"]})
print(f"\n已推送：{commit['sha'][:12]}  ({len(entries)} 个文件)")
print("https://github.com/alexjingwen/auto-florr/commit/" + commit["sha"])
