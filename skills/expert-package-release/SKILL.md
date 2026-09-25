---
name: expert-package-release
description: Validate, package, and publish a WorkBuddy expert/plugin marketplace package - sync the skill mirrors, run validate_expert, build the distributable .zip, bump the version, and push to GitHub via the REST API (git push is proxy-blocked). Use when the user asks to build/repack an expert package, bump its version, or push it to a GitHub repo.
metadata:
  version: "1.0.0"
  date: "2026-09-14"
  agent_created: true
---

# expert-package-release

把「专家包」从源码目录 → 校验 → 打包 zip → 推 GitHub 一条龙。踩过的坑都在下面，
**照做能省一次 7.5GB 僵尸文件和一次 502**。

## 关键路径

- 打包工具链（只读，别改）：
  `/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/resources/plugins/workbuddy-builtin/skills/expert-manager/scripts/`
  → `validate_expert.py` / `package_expert.py` / `register_expert.py`
- 用**受管 Python** 跑：
  `$HOME/.workbuddy/binaries/python/versions/3.13.12/bin/python3`
- 包目录清单标记用 **`.codebuddy-plugin/`**（不是 `.workbuddy-plugin/`）。
- 本仓示例：`~/.workbuddy/plugins/marketplaces/my-experts/plugins/web-game-autoplay`

## 流程

### 1) 先对齐镜像（防漂移）

真实现通常在一处，包目录里是**镜像**；dsh skill 又是另一处。改完源头后同步。
**先 dry-run 看会改什么，再真同步** —— 别默认上一次同步是对的（真实案例：某次
发布时才发现包里 `skills/<skill>` **整整缺了两个文件**（`guides.mjs`/`guides.sh`），
是好几版之前"联网查攻略"那次漏镜像的，一直没人发现）：

```bash
PKG=~/.workbuddy/plugins/marketplaces/my-experts/plugins/<name>
# ① 先看差什么（只读，不改动；--itemize-changes 逐条列出增/删/改）
rsync -an --delete --itemize-changes ~/.workbuddy/skills/<skill>/ "$PKG/skills/<skill>/"
rsync -an --delete --itemize-changes ~/.dsh/skills/<dsh-skill>/ "$PKG/extras/dsh/<dsh-skill>/"
#   → 若出现 `>f  guides.mjs` 这类"要新增/覆盖"的行，说明镜像漂了，正是要修的
# ② 确认后真同步
rsync -a --delete ~/.workbuddy/skills/<skill>/        "$PKG/skills/<skill>/"
rsync -a --delete ~/.dsh/skills/<dsh-skill>/          "$PKG/extras/dsh/<dsh-skill>/"
# ③ 改完务必 diff 确认（两个镜像都要）：
diff -rq ~/.workbuddy/skills/<skill> "$PKG/skills/<skill>" && echo SYNCED
diff -rq ~/.dsh/skills/<dsh-skill>   "$PKG/extras/dsh/<dsh-skill>" && echo SYNCED
```

> 注意 `--delete` 是**单向**（源头为准），会把包里多出来的旧文件删掉 —— 这正是"清掉上几版
> 残留的陈旧脚本"所需的。dry-run 里看到 `*deleting` 的行，先确认真的是废弃文件再往下走。

- **推送前再做一次三方比对**（live / 包镜像 / 远端 head），确认"这次到底会改远端哪些文件"。
  用 git blob sha 逐文件比：`sha1(b"blob <len>\0" + content)`，与远端 `GET /git/trees/<sha>?recursive=1`
  给的 `sha` 直接比（相同=内容一致）。
  真实收益：这么做时发现**包镜像与远端都停在旧版，而 live 里的关键修复一直没发布**
  —— 只看 `rsync -an` 的 live→mirror 差分会漏掉这一点。

### 2) 校验

```bash
cd <marketplace>/plugins
python3 .../validate_expert.py <name>      # 期望 "✅ Expert package is valid!"
```

### 3) 打包 —— 输出目录**必须在包外**（血泪）

```bash
OUT=~/WorkBuddy/<session>/dist && mkdir -p "$OUT"
python3 .../package_expert.py <name> "$OUT"
```

> ⚠️ **绝不要**把 `OUT` 指到包目录**里面**（如 `<pkg>/dist`）。
> `package_expert.py` 会 `rglob` 整个 expert 目录并边写边扫，输出目录在包内时
> 它会把自己正在写的 zip 再包进去 → 无限膨胀，实测涨到 **7.5GB** 才被 SIGTERM
> 杀掉（exit 137）。清理：`rm -f <pkg>/dist/*.zip && rmdir <pkg>/dist`。
> 另外：发布到 GitHub 的树**不含** zip/dist，只有 6 个顶层项
> （`.codebuddy-plugin/ agents/ avatars/ extras/ skills/ README.md`）。

> ⚠️ **别在包目录里跑"会生成产物"的命令。** 踩过：为了校验语法跑了
> `python3 -m py_compile <pkg>/extras/dsh/_tab_entry.py`，它在源文件旁生成了
> `__pycache__/_tab_entry.cpython-313.pyc` —— **`package_expert.py` 不过滤它**，
> 于是 `.pyc` 被打进 zip 又推上了 GitHub（commit 里能看到 `extras/dsh/__pycache__/…`）。
> 发布前自检一下：
> ```bash
> find "$PKG" -name '__pycache__' -o -name '*.pyc'      # 有输出就先清掉
> python3 -c "import zipfile;print([n for n in zipfile.ZipFile('$OUT/x.zip').namelist() if 'pyc' in n])"
> ```
> 想校验 py 语法就 `cd` 到包外，或用 `python3 -m py_compile -q` 后立刻清理。

### 4) 版本号

`<pkg>/.codebuddy-plugin/plugin.json` 里 `"version"` 手动 bump（patch/minor 自定）。
marketplace 根 `my-experts/.codebuddy-plugin/*.json` 只列 plugin 名，**不带版本**，不用动。

### 5) 推 GitHub —— 走 REST，不要 git push

`git push` / `git fetch` 在本环境被代理拦（`github.com:443` CONNECT → 502）；
但 **`api.github.com` 放行**。用 Git Data REST。

**优先用增量（带 `base_tree`），别做整树替换**：

```
1. GET  /git/ref/heads/<br>            → base_sha
2. GET  /git/trees/<base_sha>?recursive=1   → 远端 {path: {sha, mode}}
3. 本地算 git blob sha：sha1(b"blob %d\0" % len(data) + data)，逐文件比对
4. POST /git/trees  {"base_tree": base_sha, "tree":[ {path,mode,type:"blob",content:"..."} ]}
5. POST /git/commits {"message":MSG,"tree":<new>,"parents":[base_sha]}
6. PATCH /git/refs/heads/<br> {"sha":<commit>}
```

要点：
- **tree 条目可以直接带 `content`**，不用先 POST `/git/blobs` 建 blob（少一轮请求）。
  ⚠️ **但只对文本有效。** tree 的内联 `content` 一律按 UTF-8 文本处理，多传
  `"encoding": "base64"` 会被**静默忽略**：base64 字符串本身被当成内容提交。
  实测 155 576 B 的 PNG 落地成 **207 436 B**（恰好 ×4/3，即 base64 文本的长度），
  体积和内容全错、且不报任何错。
  **二进制（`assets/*.png` 等）必须走两步**：
  ```
  POST /git/blobs  {"content": base64.b64encode(raw).decode(), "encoding": "base64"}  → {sha}
  tree 条目改成 {"path":…, "mode":…, "type":"blob", "sha": <那个 sha>}      # 不带 content
  ```
  建完 blob **立刻自检**：`blob["sha"] == hashlib.sha1(b"blob %d\0" % len(raw) + raw).hexdigest()`。
  这一条断言能一次性抓住整类"内容被改写过"的 bug，成本几乎为零。
  另外：只有二进制变化时别提前 `if not entries: exit` —— 二进制是后面才追加进 entries 的，
  判断要写成 `if not entries and not pending_binary`。
- 只传**内容真变了**的文件。整树替换要先下载全部 blob 才能重建 —— 实测 88 个文件 / 1.6MB
  就跑到 120s 被 SIGTERM（exit 137），而且 `urlopen().read()` 会抛
  `IncompleteRead`（代理截断），必须**重试 + timeout=90**。增量只要几次请求。
- **删除要显式开关**：远端有、本地镜像里没有的文件，默认**不要删**。
  实测 `extras/dsh/florr-dashboard-plugin/*` 在本机 `~/.dsh/skills` 下找不到，
  但它其实是装在我没扫到的位置的插件 —— 按"镜像里没有就删"会误删。
  `auto-florr` 仓里**长期存在 19 个这类文件**（`extras/dsh/dsh-interface/*`、
  `extras/dsh/florr-doctor/*`、`extras/dsh/auto-model/dsh.plugin.json`、
  `extras/dsh/florr-autoplay/scripts/doctor.sh`），每次发布都会出现在"远端独有"列表里
  —— **看到 19 这个数是正常的，别当成要清理的东西**。
  要删得在 tree 里放 `{"path":..., "sha": null}`，并加 `DELETE=1` 之类的开关。
- 推完**再 dry-run 一次**自证"新增 0 / 修改 0 / 删除 0"。

- 现成脚本：**`<pkg>/docs/dsh-deploy/scripts/github-api-push.py`**（注意：它在**包目录里**，
  不在本 skill 下 —— 早期这里写的是 `scripts/github-api-push-dir.py`，那个文件**根本不存在**，
  照它找会浪费一轮）。用法是从包目录里跑、传相对路径：
  ```bash
  cd <pkg>
  PAT=$(读 ~/.git-credentials) python3 docs/dsh-deploy/scripts/github-api-push.py \
      --repo alexjingwen/auto-florr --branch main --message "..." \
      --files skills/... README.md .codebuddy-plugin/plugin.json
  ```
  它**默认 merge**（带 `base_tree`），未列出的远端文件保留；`--replace-tree` 才会整树替换（会删文件）。
  ⚠️ 35 个以上的路径别用 shell 拼 argv（本环境 unquoted `$VAR` 不做词分割 → 所有路径会并成**一个**
  参数）。要么在 Python 里 `subprocess.run([...])` 传列表，要么直接照第 5 步自己写 REST 调用
  （顺带能做下面那条 blob sha 自检）。
- **推之前先自己算好待推清单**：不要凭"我记得改了哪几个"列 `--files`。用三方比对（`base_tree`
  递归树 vs 本地逐文件 git blob sha）拿到精确差异 —— 实测从"我以为 4 个"变成"实际 35 个"
  （跨了好几轮没发布的积压：fixtures、`crop-montage.mjs`、`games.json`、`core.mjs` 等）。
- ⚠️ **推之前扫一遍待推文件有没有凭据**。`*/providers.json` 这类配置最容易藏着 key
  （本仓的写法是 key 走环境变量注入、文件里只有网关地址，扫描命中 0 才算过）。
  用一条正则扫 `sk-*` / `ghp_*` / `github_pat_*` / `AKIA*` / `"api_key": "..."` 即可。
- ⚠️ 清 `__pycache__` 要连**镜像**一起清 —— 实测它不只出现在包目录，也在
  `$PKG/skills/<skill>/scripts/__pycache__/`（两者都要 `find` 一遍）。
- PAT 从 `~/.git-credentials` 运行时读（`https://user:TOKEN@github.com`），**别打印**。
- 每次发布记得改脚本里的 `MSG`（写清这一版改了什么）。
- 私有库未授权 GET 返回 **404**（不是 403），别误判成"仓库没了"。

### 6) 回读远端自证（用 Python，别用 curl）

⚠️ 本沙箱 shell 里 `curl`/`grep`/`head` **不在 PATH**（报 `command not found`），远端校验
一律走 Python `urllib`。`api.github.com` 走代理放行通道，直连即可。

```python
import re, os, urllib.request
raw = open(os.path.expanduser("~/.git-credentials")).read()
tok = None
for line in raw.splitlines():
    m = re.match(r"https?://[^:/]+:([^@]+)@github\.com", line.strip())  # user:TOKEN@
    if m: tok = m.group(1); break
assert tok, "no github token in ~/.git-credentials"
REPO="alexjingwen/auto-florr"; BASE=f"https://api.github.com/repos/{REPO}/contents/"
def get_raw(path):
    req=urllib.request.Request(BASE+path, headers={
        "Authorization":f"Bearer {tok}",
        "Accept":"application/vnd.github.raw","User-Agent":"verify"})
    return urllib.request.urlopen(req, timeout=30).read().decode("utf-8","replace")
VER = "<当前版本>"          # ← 每次改成刚发布的版本，例如 "1.8.2"
checks=[(".codebuddy-plugin/plugin.json", f'"version": "{VER}"'),
        ("extras/dsh/install.sh", "挂机面板")]
for p,exp in checks:
    print(("✅" if exp in get_raw(p) else "❌"), p, "→", exp)
```
核对：`plugin.json` 版本号、README/SKILL/install.sh 是否含本版新内容、关键脚本是否更新。
token 正则**必须**是上面的 `https://user:TOKEN@github.com` 写法（不是 `github.com:TOKEN@`）。

⚠️ `urllib.request.Request(url, header_dict)` 的 `headers` **必须关键字传**
（`Request(url, headers=H)`）。写成位置参数 `Request(url, H)` 会把 dict 当成 `data`，
报 `can't concat str to bytes` —— 自制校验脚本时最容易踩这一下。
（另：shell 的 `grep` 对**含中文**的文件可能返回空，别用它做"文件里有没有某中文串"的判断；
用 Grep 工具或 Python。）

### 7) 本地 git 仓库 ≠ 发布通道（别在它上面浪费时间）

`~/WorkBuddy/<session>` 那个 git 仓库（`origin = alexjingwen/auto-florr`）**只跟踪 27 个文件**
（README / LICENSE / `extras/dsh/florr-*` / 几个脚本），**专家包本体根本不在它里面** ——
`git status` 看到一堆未跟踪的 PNG、`git ls-files` 里没有 `skills/`，都是正常的。
**发布一律走 REST 直接把包目录内容推到仓库根**，不要用 `git add/commit/push`：
那个工作树里塞着上百个调试截图，commit 进去就是灾难。

### 一句话记忆

**镜像 dry-run 再 rsync → validate → 包外打包 → bump 版本 → REST 推送 → 回读远端自证。**
输出目录进包内 = 7.5GB 僵尸；`git push` = 502；跳过 dry-run = 漏镜像（曾整个文件没进包）。
