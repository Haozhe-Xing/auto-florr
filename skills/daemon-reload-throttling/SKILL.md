---
name: daemon-reload-throttling
description: Stop a long-running browser-automation daemon from hammering a page with full reloads when the fault is server-side. Use when a daemon's log shows far more reloads/restarts than successful outcomes, when "it keeps refreshing and never gets in", when a site is unreachable-but-alive (bad TLS chain, busy nodes, outage), or when you need to add backoff/shared throttling to any "just reload it" escape hatch.
metadata:
  version: "1.0.0"
  date: "2026-09-18"
  agent_created: true
---

# 给"整页重来"加一道限流闸门

## 什么时候用

日志里出现这种形状就说明该治了：

```
event=restart  reason=loading_timeout   ← 反复出现
event=loading  streak=12                 ← 每一步都在"连接中"
（整晚）进局次数 = 0
```

实测样本：某游戏守护进程一夜 380 分钟、7 轮，**刷新 35 次、进局 0 次**。
当时查到的可疑外部原因（服务端只在 TLS 里下发了叶子证书，链长 1）**后来被证明不足以解释**：
链长没变的情况下第二天一轮就进局了。真正的教训是——
**当你不知道它为什么不好、而且它不在你手里的时候，正确动作是"等"，不是"刷"。**
而满屏的 `restart` 会把真原因彻底埋掉，让你连"该不该等"都判断不了。

判断标准很简单：**刷新次数 ÷ 有效进展次数**。分母是 0 的时候，分母不是"运气不好"，
是"你刷的那个东西很可能不会因为刷新变好"。

⚠️ 配套的一条纪律：**别急着宣布根因**。外部依赖（DNS/证书/上游服务）的"异常测量值"
很容易看起来像根因，但除非你能用它**解释并复现**故障，它只是嫌疑。
本例就是先写下了"确诊：证书链残缺 → Chromium 拒绝 → 永远连不上"，第二天被自己的
实测推翻。要治的是"**刷得太多**"这个行为，这与根因是否查明无关 —— 所以先加闸门，
根因慢慢查。

## 先分清三种"卡住"

不同的病要不同的药，混在一起治必然出错：

| 症状 | 判据 | 药 |
| --- | --- | --- |
| **页面主线程冻死** | 截图正常，但 `page.evaluate` 超时（2–3s 探活） | **立刻重载**（页面不会自己好），但要有自己的退避 |
| **服务端繁忙 / 不可达 / 证书坏** | 页面是**活的**（探活通过），只是画面停在"连接中" | **只等**，攒够耐心后走闸门 |
| **定位失败**（按钮点不中） | 屏幕上按钮在、点几次都没反应 | 先重试点击，最后才考虑重载 |

关键：**"连接中"是等，不是错。** 把它当错误处理就会得到重载风暴。

## 配方

### 1. 抽出纯逻辑的闸门（时钟可注入）

单独一个模块，不 import 任何浏览器/IO 东西 —— 这样才能离线单测（见第 4 步）。

```js
const delayNum = (v, dflt) => {            // 脏值 → 默认，绝不退化成 0（0 = 不限流）
  if (v === undefined || v === null || v === "") return dflt;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
};

export class ReloadGate {
  constructor({ firstDelayMs = 300000, maxDelayMs = 3600000, clock = Date.now } = {}) {
    this.firstDelayMs = delayNum(firstDelayMs, 300000);
    this.maxDelayMs = Math.max(this.firstDelayMs, delayNum(maxDelayMs, 3600000));
    this.clock = clock;                    // ← 唯一的时间入口，测试才能注入
    this.used = 0; this.nextAllowedAt = 0; this.lastDelayMs = 0;
  }
  check(now = this.clock()) {              // 只读，可反复问
    const waitMs = this.nextAllowedAt - now;
    return waitMs > 0 ? { allowed: false, waitMs, used: this.used } : { allowed: true, waitMs: 0, used: this.used };
  }
  recordUse(now = this.clock()) {
    this.used += 1;
    const delay = Math.min(this.firstDelayMs * 2 ** (this.used - 1), this.maxDelayMs);
    this.lastDelayMs = delay; this.nextAllowedAt = now + delay; return delay;
  }
  reset() { const had = this.used; this.used = 0; this.nextAllowedAt = 0; this.lastDelayMs = 0; return had; }
  stats() { return { used: this.used, nextInMs: Math.max(0, this.nextAllowedAt - this.clock()), lastDelayMs: this.lastDelayMs }; }
}
```

设计取舍（每条都有理由）：
- **首次放行**：第一次重载通常是对的（真正卡死的页面只能靠它救），不该惩罚。
- **指数退避 + 封顶**：5→10→20→40→60→60 分钟。封顶值决定了"长期故障时每小时最多刷几次"。
- **取得进展就 `reset()`**：昨晚的繁忙不该连累今早一次偶发掉线的恢复速度。
- **单一出口**：所有"整页重来"路径**共用一只时钟**。分开计时 = 分开的漏洞。

### 2. 收口成一个出口

```js
const reloadIfAllowed = async (why, i) => {
  const gate = reloadGate.check();
  if (!gate.allowed) {
    const tick = Math.min(gate.waitMs, reloadWaitTickMs);
    await emit({ event: "reload_throttled", why, nextReloadInMs: gate.waitMs, tick, reloads: gate.used });
    await page.waitForTimeout(tick);          // ← 退避期间**保持观察**，不是瞎等
    return false;
  }
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForTimeout(def.loadMs || 15000);
  const delay = reloadGate.recordUse();
  restarts += 1;                              // ← 记账只在这里做，调用方**不要**再加一遍
  await emit({ event: "reload", why, reloads: gate.used, nextReloadInMs: delay });
  return true;
};
```

`return false` 的语义是"没刷，但我已经等了一会儿" → 调用方 `continue` 即可，
等价于"耐心等下一个窗口"。**不要**在调用方再睡第二轮。

### 3. 两条配套规则

- **攒耐心**：从第一次看到 loading 起计时（`loadingSince`），攒够
  `loadingRestartAfter × loadingWaitMs` 才去问闸门。在此之前**只等**。
  ⚠️ 重载成功后 `loadingSince` **故意不重置** —— 否则"退避 5 分钟 + 重新攒 9 分钟耐心"
  两笔叠加，退避形同虚设。语义上"我还在等这次进入"就继续计时。
- **给调用方一条有用的退路**：闸门不放行时，如果手上**还有别的动作可做**就做那个，
  而不是空等。例：死亡页不给刷 → 那就再点一次复活（成本 20 秒）；
  菜单页不给刷 → 那就再点一次开始。空等只有在"连按钮都没定位到"时才发生。

### 4. 用**时间模拟**证明它（这是最值钱的那条测试）

不要只测"类方法返回对不对"。要直接回答"**一夜到底刷几次**"：

```js
const simulate = ({ hours = 12, waitMs = 45000, loadMs = 15000, patience = 540000,
                    firstDelay = 300000, maxDelay = 3600000, tick = 180000, oldStyle = false } = {}) => {
  let now = 0, reloads = 0, steps = 0, since = 0;
  const at = [];
  const gate = new ReloadGate({ firstDelayMs: firstDelay, maxDelayMs: maxDelay, clock: () => now });
  while (now < hours * 3600_000) {
    steps += 1;
    if (oldStyle) {                       // 老逻辑：连续 N 步 → 立刻刷，计数器清零后重新攒
      if (steps >= 12) { at.push(now); reloads++; steps = 0; now += loadMs + waitMs; continue; }
      now += waitMs; continue;
    }
    if (now - since < patience) { now += waitMs; continue; }   // 只等
    const g = gate.check(now);
    if (!g.allowed) { now += Math.min(g.waitMs, tick); continue; }
    now += loadMs; gate.recordUse(now); at.push(now); reloads += 1;
  }
  return { reloads, at };
};
```

断言（这才是"玩家说的那条要求"的可测形式）：
- `bad.reloads >= 40` —— 先证明老逻辑**确实在猛刷**，否则这个对比没意义；
- `good.reloads <= bad.reloads * 0.35` —— 降到 1/3 以下；
- `good.at[0] >= patience` —— 第一次刷新要**等够耐心**，不再一动就刷；
- 相邻两次刷新的间隔 ≥ `firstDelay`；
- 被拦下时的"回看一眼"间隔 `<= 5 分钟` —— 否则退避到 60 分钟时**中间完全失明**。

实测数字：老 77 次 → 新 15 次（12 小时），且每小时最多 1 次。

### 5. 加**源码级接线断言**（防"静默漏接线"）

逻辑对但某一处忘了接线，是**看不出**的 —— 时间模拟只测那个纯模块，测不到 daemon 里
有没有真的调用它。补几条静态断言：

```js
const reloadSites = (src.match(/await\s+page\.reload\(/g) || []).length;  // 只数真调用
ok(reloadSites === 2, "恰好 2 处：闸门内部 1 处 + 故意绕闸门的那 1 处");
for (const why of ["loading_timeout", "dead_restart", "menu_restart"])
  ok(new RegExp(`reloadIfAllowed\\(\\s*"${why}"`).test(src), `${why} 路径走闸门`);
ok(/reloadGate\.reset\(\)/.test(src), "取得进展会 reset");
```

## 踩过的坑（都是静默的）

1. **记账双计**：`reloadIfAllowed` 内部加了 `restarts += 1`，而调用方原来那行没删 →
   数字翻倍。收口时**必须**把调用方的记账删掉。
2. **注释被正则数进去**：注释里写"不要再直接调 `page.reload()`"，把 `page.reload(` 计数从
   2 变成 3。用 `/await\s+page\.reload\(/`。
3. **`Number(null) || 0` = 0**：显式传 `null` 时"耐心"整个消失 → 立刻开刷。
   凡是"缺省 = 用默认值"的数值参数，都要区分 `null/undefined/NaN`（→ 默认）与 `0`（→ 真的是 0）。
4. **包装脚本把默认值盖掉**：如果启动脚本（`daemon.sh` 之类）把每个 cfg 键都写进配置对象，
   而 shell 缺省是 `0`，那么**新增键忘了透传就永远是 0**，代码里写的默认值完全不生效。
   配套约定：① 新键必须一并透传；② 解析时用 `Number(x) > 0 ? ... : 默认`，**不要用 `??`**
   （`??` 会把 0 当合法值）。
5. **别把"故意不走闸门"的那条顺手统一掉**：页面冻死那条**必须**能立刻重载。
   在代码里写明「故意不走 reloadGate」的原因，并用测试盯住这句话还在。
6. **区分"等"和"睡"**：退避期间如果整段睡满，会错过服务端恢复的时刻。按
   `reloadWaitTickMs` 分片睡 + 每片醒来重新判读画面，恢复能被立刻接住。

## 参考实现

- `~/.workbuddy/skills/ego-game-daemon/scripts/reload-gate.mjs` —— 闸门本体
- `~/.workbuddy/skills/ego-game-daemon/scripts/daemon.mjs` —— `reloadIfAllowed` 出口与三条路径接线
- `~/.workbuddy/skills/ego-game-daemon/scripts/test-daemon.mjs` —— 单测 + 一夜模拟 + 接线断言
