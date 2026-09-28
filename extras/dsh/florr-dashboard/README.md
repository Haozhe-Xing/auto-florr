# dsh-florr-dashboard

把 florr.io 挂机实时面板（`http://127.0.0.1:8787/`）做成 dsh 侧边栏里的一个**固定 tab**
（「挂机面板」），不用每次去浏览器 tab 里手输地址。

## 装 / 查 / 卸

```bash
bash install.sh              # 安装（幂等，已装先备份再覆盖）
bash install.sh --check      # 只体检，不动文件
bash install.sh --uninstall  # 卸载（摘条目 + 包挪到 .bak-<时间戳>）
```

装完 dsh **不用重启**（profile 是 `patchReload: live`，新增条目数秒内热生效）。
用法：右侧栏 → 「+」→ **挂机面板**。

## 两件事都要做，缺一不可

1. **把包拷进** `~/.dsh/profiles/web/node_modules/dsh-florr-dashboard/`
2. **在** `~/.dsh/profiles/web/cordis.patch.yml` **注册成 Loader 条目**

只做第 1 步是**不生效**的：dsh-web 的 `@deepseek-ai/dsh-client-modules` 只扫描「已启用的
Loader 条目」，node_modules 里的孤儿包永远不会被加载。`install.py` 两步都做。

同一个 `id` 出现两次会触发 `duplicate loader entry id`，**dsh 会直接起不来**。所以安装器
对旧版手工条目块做的是**迁移**（换标记），不是再插一条。

## 职责边界

| 谁 | 干什么 |
|---|---|
| 本插件 | 只贡献 tab UI（一个内嵌 iframe） |
| `sidebar.sh` | 拉起面板进程 + 写回环白名单 + 调本安装器 |

面板**没在跑**时，tab 会显示提示 + 「立即重试」，而不是一块白屏 —— 靠的是面板自带的
`Access-Control-Allow-Origin: *`，父页面能跨域探 `/api/state`。

## 关于 `browserAllowedLoopback`

这个白名单**只管内置「浏览器」tab 的地址栏**。本 tab 是自己挂 iframe，不走那条路径，
所以白名单为空也不影响本 tab 显示。`sidebar.sh` 仍然会写它 —— 那是给「浏览器 tab 手输
URL」这条备用路径用的。
