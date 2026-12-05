---
name: github-api-push
description: 在本机把 git 提交推到 GitHub。当 `git push` 连不上（代理拦 github.com:443 / 没有 SSH 密钥）时，改用 GitHub Git Data API 推送，历史一比一保留。用户说"推到 GitHub / push 一下 / 上传 GitHub"且 git push 失败时使用。
agent_created: true
---

# 用 API 推 GitHub（`git push` 连不上时的通道）

## 什么时候用

先判一次：`git push` 报连接失败 / 直接被 SIGTERM（exit 137，零输出）/ 卡住不动。
本机的实测结论，**别再重新试一遍 git push**：

| 目标 | 结果 |
|---|---|
| `https://github.com`（走代理） | `CONNECT tunnel failed, response 502` |
| `https://github.com`（`--noproxy '*'` 直连） | 超时 |
| `https://api.github.com` | **200 ✅ 唯一放通** |
| `github.com:22`（SSH） | TCP 通，但 `~/.ssh` 里**没有任何密钥** → `Permission denied (publickey)` |

另注意 git 全局配了 `url.https://github.com/.insteadof git@github.com:`，
它会把 `git@github.com:` 形式也改写回 https —— 想走 SSH 得写全
`ssh://git@github.com/o/r.git`（那个 insteadOf 只匹配带冒号的前缀）。

探活命令（这个 shell 里**没有 `timeout`**，用 `curl --max-time`）：
`curl -sS -o /dev/null -w '%{http_code}' --max-time 12 https://api.github.com/`

## 怎么用

脚本在 auto-florr 仓库里：`tools/push-via-api.py`（PAT 运行时从
`~/.git-credentials` 读，只在内存里传给 API，不落盘不打印）。其它仓库照抄一份即可。

```bash
python3 tools/push-via-api.py --dry-run        # 先看要推几个提交
python3 tools/push-via-api.py                  # 重放提交（保留历史）
python3 tools/push-via-api.py --sync-tree --message "..."   # 按「本地 HEAD 的树」补齐远端
```

耗时参考：220 个文件 ≈ 6 分钟（逐个 blob 建过去）。**用 `run_in_background` 跑**，
前台会被 Bash 工具的上限掐断。

## 两种模式怎么选

- **默认（重放提交）**：`rev-list origin/<branch>..HEAD` → 每个提交建 blob →
  `POST /git/trees`（带 `base_tree`；删除用 `"sha": null`）→ `POST /git/commits`
  → 最后 `PATCH /git/refs/heads/<branch>`。历史一比一，不会压成一个提交。
- **`--sync-tree`**：直接拿本地 HEAD 的树和远端树比，**只增改、绝不删**远端多出来的文件。
  用于两条线已经不是同一条祖先链、重放没有意义的时候（比如远端此前就是被 API 推出来的）。

## 三个必须知道的坑

1. **远端可能比本地 tracking ref 新。** 之前用 API 推过的提交本地没 fetch 到，
   `origin/main` 是过期的。脚本的 base 永远从 **API 读远端当前 HEAD**，
   所以新提交是挂到真正的远端 HEAD 之后，不会覆盖远端已有的东西。
2. **过期的 tracking ref 会让同一批提交被重放第二次** → 远端出现重复提交。
   脚本里有守卫：先比「本地 HEAD 的树」和「远端 HEAD 的树」，一致就直接收工。
   ⚠️ 但树只在"远端没有多余文件"时才相等 —— 远端若另有文件，守卫不触发，
   这时请改用 `--sync-tree`。
3. **推完不要指望 `git fetch` 能同步回来**（同样连不上 github.com，前台还会卡到 SIGTERM/exit 137）。
   本地 `origin/main` 就让它过期着，反正脚本每次都从 API 读远端 HEAD。
   ⚠️ 别想用 `git update-ref refs/remotes/origin/main <新sha>` 手工对齐 —— 那个 sha 只存在于远端，
   本地没有对象，必报 `trying to write ref ... with nonexistent object`。要对齐只能 `git fetch`，
   而它在这台机器上连不上。脚本末尾那句「跑 git fetch origin main」是**劝退用的，照做只会卡死**。

## 推完怎么验（别只看脚本说成功）

按路径 + blob sha 逐一比对，比看 tree sha 更有用：

```python
remote = api(f"/repos/{repo}/git/trees/{remote_head}?recursive=1")   # 路径 -> sha
local  = git("ls-tree", "-r", "HEAD")                                # 路径 -> sha
# 三个数：内容不同 / 只在本地 / 只在远端
```

判据：**「内容不同 0」+「只在本地 0」= 没覆盖也没漏**。「只在远端 N」通常是
专家包之类别人推的产物，属于正常，不要去删。两棵树的 sha 不相等**不代表出错**。
