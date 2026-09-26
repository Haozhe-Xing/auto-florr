# florr.io 卡「连接中……」根因诊断报告

> ## ⚠️ 2026-09-18 17:00 更正：本报告的**结论部分已被实测推翻**，测量部分仍然有效
>
> - **仍然成立**：三个游戏节点确实只下发叶子证书（链长 1），`Verify return code: 21`。
> - **已被推翻**：09-18 16:55 复测链长**仍然是 1**，而 daemon 一轮就进局开打了
>   （`life_start` + `xp level=10 pct=0.373`，模型报「玩家10级，瓢虫/蜜蜂」并在正常走位）。
>   → Chromium 系**会**通过证书缓存或 AIA 把中间证书补上，**链残缺不足以挡死入口**。
> - **为什么当时会误判**：`openssl` 的链长异常 + `ERR_CERT_AUTHORITY_INVALID` 的错误文本
>   与现象高度吻合，但**没有做"用这个原因复现故障"这一步**，也漏了反例（curl 已 200）。
>   判据应当是「实测能不能进局」，不是「某个测量值是否异常」。
> - **这次真正有效的动作**（同在 09-18 17:00 观察到）：菜单连点 3 次都进不去
>   → **整页重载 1 次** → 直接进局。所以重载是有用的解药，只是不能猛刷。
> - **当前处置**：不追这个根因了。行为侧的修法是把"整页重来"收口到带退避的闸门
>   （`~/.workbuddy/skills/ego-game-daemon/scripts/reload-gate.mjs`），
>   详见技能 `daemon-reload-throttling` 与 `ego-game-daemon/SKILL.md`。
>
> 以下为 09-17 的原始记录，保留以便对照（**结论请以上面的更正为准**）。

- 诊断时间：2026-09-17 23:30 ~ 23:45 (CST)
- 现象：客户端停在「连接中……」，WebSocket 反复以 `code 1006` 异常关闭，永不进入游戏
- 结论：**游戏服务器 TLS 证书链残缺（只发叶子证书、不发中间证书），Chromium 系浏览器拒绝建连** ← 已推翻，见上
- 影响面：~~所有 Chromium 内核浏览器~~（实测 ego lite 在链残缺时仍能进局）
- 归属：~~上游服务端配置问题，客户端无法修复~~ → 不成立

---

## 1. 复现路径

1. 打开 `https://florr.io/`，点「以游客身份游玩」
2. 画面停在 `florr.io / 连接中……`
3. DevTools 中可见对 `wss://<node>.s.m28n.net:443` 的 WebSocket 连接反复建立、反复以 1006 关闭

## 2. 关键证据

### 2.1 浏览器顶层导航报证书错误

```
GET https://25ni.s.m28n.net/   →  net::ERR_CERT_AUTHORITY_INVALID
GET https://example.com/       →  正常
GET https://api.n.m28.io/      →  正常      （同一家运营方，同一 CA，却正常）
```

### 2.2 证书链长度对比（决定性证据）

| 主机 | 服务端下发的链长 | 叶子证书 issuer |
|---|---|---|
| `25ni.s.m28n.net` (vultr-tokyo) | **1（仅叶子）** | `C=US, O=Let's Encrypt, CN=YE1` |
| `25jk.s.m28n.net` (vultr-miami) | **1（仅叶子）** | `C=US, O=Let's Encrypt, CN=YE1` |
| `25jl.s.m28n.net` (vultr-frankfurt) | **1（仅叶子）** | `C=US, O=Let's Encrypt, CN=YE1` |
| `api.n.m28.io`（对照组） | **4（完整）** | `C=US, O=Let's Encrypt, CN=YE1` |

对照组 `api.n.m28.io` 的完整链：

```
[0] CN=m28.io                        ← CN=YE1
[1] CN=YE1                           ← CN=Root YE
[2] CN=Root YE                       ← CN=ISRG Root X2
[3] CN=ISRG Root X2                  ← CN=ISRG Root X1   （浏览器内置可信根）
```

三个游戏节点**只发 [0]**。叶子证书的 AIA 指向 `http://ye1.i.lencr.org/`（可取到 `YE1`，
HTTP 200 / 655 B / `application/pkix-cert`），但**单靠 AIA 补不回 `Root YE` 的交叉签名**，
证书链无法闭合到浏览器内置的 `ISRG Root X1`，因此 Chrome 判定 `ERR_CERT_AUTHORITY_INVALID`。

> 已排除 MITM：同一主机的证书在「直连」与「经本地代理」两条路径下 **SHA-256 指纹完全一致**。

### 2.3 服务器本身完全正常（对照实验）

```
$ curl -i --noproxy '*' -H "Connection: Upgrade" -H "Upgrade: websocket" \
    -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" \
    https://25ni.s.m28n.net/
HTTP/1.1 101 Switching Protocols
Upgrade: websocket
Connection: Upgrade
Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=
```

WS 升级成功。**curl 会走 AIA 自动补链所以不受影响，Chromium 不会** —— 这正是
"命令行能连、浏览器连不上"的原因。

### 2.4 排除浏览器自身故障

同一个浏览器页面内：

| 目标 | 结果 |
|---|---|
| `wss://echo.websocket.org` | **OPEN**（2.3s） |
| `wss://ws.postman-echo.com/raw` | **OPEN**（1.0s） |
| `wss://25ni.s.m28n.net:443` | 永不 open，`close 1006` |

### 2.5 服务器发现接口正常，与证书无关

```
GET https://api.n.m28.io/endpoint/florrio-map-0-green/findEach/
200 OK
{"servers":{
  "vultr-miami":    {"id":"25jk","ipv4":"45.77.161.30"},
  "vultr-frankfurt":{"id":"25jl","ipv4":"95.179.243.159"},
  "vultr-tokyo":    {"id":"25ni","ipv4":"45.76.218.49"}}}
```

三个节点即设置页里的 3 个命名服务器（Juliett / Romeo / Sierra），**全部存在同一缺陷**，
因此「换服务器」无法绕过该问题。

## 3. 时间线

| 运行开始时间 | 进局决策数 | 卡加载决策数 |
|---|---|---|
| 2026-09-17 05:47 | **104** | 0 |
| 2026-09-17 19:14 | 0 | 7 |
| 之后每一轮 | 0 | 全部 |

断点在 **2026-09-17 06:47 ~ 19:14** 之间，符合"该时段内证书轮换后链未补全"的特征。

## 4. 建议修复（服务端）

在 `*.s.m28n.net`（三个节点）的 Web 服务器上，**把 TLS 配置改为下发完整证书链**，即
证书文件按「叶子 → 中间 CA」顺序拼接：

```
-----BEGIN CERTIFICATE-----
（*.s.m28n.net 叶子证书）
-----END CERTIFICATE-----
-----BEGIN CERTIFICATE-----
（Let's Encrypt CN=YE1 中间证书）
-----END CERTIFICATE-----
```

参考：`api.n.m28.io` 是同一个运营方下配置正确的对照 —— 它下发了 4 张。

可选交叉签名的完整性：为确保兼容尚未内置新根的旧客户端，建议链中包含
`CN=Root YE ← CN=ISRG Root X2` 的交叉签名证书（`api.n.m28.io` 已包含）。

## 5. 客户端侧临时绕过（不推荐长期使用）

- Chromium 启动参数 `--ignore-certificate-errors` 可绕过，但会**全局关闭证书校验**，
  降低该浏览器的安全性；
- 本机 `ego lite` 未提供任何证书相关开关（CLI 帮助与主 framework 内均无该字符串），
  是否接受该启动参数**未经验证**；
- 服务端修复后无需任何客户端改动 —— 挂机进程每 ~5 分钟重载一次页面，会**自动恢复**。
