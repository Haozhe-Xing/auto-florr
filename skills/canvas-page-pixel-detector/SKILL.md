---
name: canvas-page-pixel-detector
description: Find and click UI elements on canvas-rendered pages where the DOM is useless (no input/button, body.innerText="Loading..."). Use when a browser automation loops clicking stale coordinates, "can't find the button" on a page you can plainly see, a color/threshold check gives false positives, or you need to add a new self-healing step to a runSteps-style pipeline. Covers geometry-based pixel detection, threshold calibration on real frames, idempotent step registration, and contradictory-state guards.
metadata:
  version: "1.0.0"
  date: "2026-09-18"
  agent_created: true
---

# 在 canvas 页面上用像素找 UI（并把它做成可自愈的一步）

页面整块是 `<canvas>` 时，DOM 是**空的**：`document.querySelector("input")` 返回 0 个、
`body.innerText` 只有 `"Loading..."`。任何基于 DOM/文本/无障碍树的定位在这里必然失效，
而"上一次成功时记下的坐标"在新界面上就是**点在空气里**——还不报错，于是循环空转。

这套方法来自 florr.io 的两个真实 bug（起名页整轮 0% 进游戏；海水颜色骗过"背包已开"判据），
每一步都是实测踩出来的。

## 什么时候用

- 自动化在"明明看得见的页面"上找不到按钮，日志里出现 `click source="cache"` 反复刷屏；
- 需要判断"某个面板现在是开着的还是关着的"；
- 要给一条 `runSteps` 风格的流水线加一个新步骤（登录 / 起名 / 二次确认 …）；
- 一个颜色阈值偶尔给出离谱结果（把海水当成面板、把草地当成按钮）。

## 第一步：先证明它真的是 canvas 页面

别猜。一次探测就能定性：

```js
await page.evaluate(() => ({
  inputs: document.querySelectorAll("input").length,
  text: document.body.innerText.slice(0, 200),
  canvases: document.querySelectorAll("canvas").length,
}));
// canvas 页面典型结果：{ inputs: 0, text: "Loading...", canvases: 1 }
```

**结论落到代码注释里**，否则后面的人（包括三周后的你）会继续往 DOM 方向试。

## 探测器：几何约束比"第一个非背景色像素"重要得多

朴素写法"从某点向右扫，遇到第一个不是背景色的像素就是目标"在这两个场景都翻车过：

1. **目标自己是白的**（按钮上的文字是白色）→ "非白即断"把按钮切成两半，中心偏了 0.024（≈40px）；
2. **目标外面有一圈深色描边**（输入框有 5px 深灰边框）→ 描边被当成"背景结束"，起点落在框上。

正确顺序是**先跨过缝隙，再找目标**：

```
从白框右缘出发
  → 先要求看到 >=3px 的连续背景色（这一步保证已经离开白框，也跳过了描边）
  → 再取第一个「非背景色」像素 = 按钮起点
  → 纵向按「仍是非背景色」扩张上下边界
```

同时给"白色横条"加**上下宽度界**（按画面宽度的比例），这一条同时挡掉两种误检：

- 白色标题文字（比输入框窄很多）
- 大片白色面板（比输入框宽很多）

```js
// 找输入框：逐行取最长连续白色横条，但必须落在 [minRun, maxRun] 之内
const minRun = Math.round(w * 0.10), maxRun = Math.round(w * 0.30);
```

**规则：像素探测器必须带尺寸/比例约束。只有颜色、没有几何，等价于没有判据。**

## 阈值：在真实帧上标定，不许拍整数

"看起来差不多"的容差必然出事。真实案例：

```
面板蓝 (96,144,208) vs 海水 (78,131,193)
逐通道差 = (18, 13, 15)
tol = 32  → 三个通道全部通过 → 误判"面板已开"（countColor 36559 >= minPx 30000）
```

后果是链条式的：`跳过"打开背包"` → 在普通战斗帧上认出 1 片假花瓣 → 得出"无需改动"。

正确做法：**抓 N 张真实帧（这里用了 640 张），分别统计正负样本的计数，按分离度选阈值。**

```
tol = 12  →   关闭态 1267  vs  打开态 57390   （45 倍间隔，干净）
```

选完之后把**为什么**写进配置（`$tolWhy` 字段）和回归测试里，否则下一个人会"顺手调大一点"。

另注：`countColor` 用的是**逐通道容差**，不是欧氏距离。逐通道容差下，
一个在三个通道上都差一点的颜色（海水）比"一通道差很多、两通道完全一致"的颜色更容易通过。
调阈值时要明确自己用的是哪一种。

## 注册成步骤：幂等、可重入、不抛

新步骤挂进 `runSteps` 时要满足三条（缺一条就会在某条分支上把整条流水线打断）：

1. **幂等**：先探测"这一步是否已适用"，不适用就直接返回 `{asked:false}`，绝不副作用。
   起名页已经过了的时候，重复跑必须是 no-op。
2. **抓帧失败一律吞掉**：`grab()` / `probe()` 抛异常时返回"不适用"，**不向上抛**。
   踩过：在假页面上抛错，把 registry 端到端测试的重试链整条打断。
   这与 `probeAlive` 的立场一致——拿不到画面 ≠ 状态已知，只能当作"看不出来"。
3. **自带复检 + 有限重试**：做完动作再探一次，还在原页面就换随机后缀重试（`attempts` 次封顶）。
   起名这类场景要额外保证**名字永久唯一**，否则"重名"会让你以为是检测器坏了。

```js
// STEP_TYPES 里加一项；参数支持「注册表默认值 + 步骤覆写」两层合并
case "loginIfAsked":
  r = await loginIfAsked(page, { ...(ctx.def?.login || {}), ...(s || {}) }, { key });
  break;
```

调用方（daemon 的 menu 分支）要在**用它自己的缓存坐标之前**先跑这一步：

```js
const lg = await core.loginIfAsked(page, def.login || {}, { key });
if (lg?.asked) { /* 填完并确定 → 重置 streak，继续 */ }
// 否则才走 locateButton("menuStart")
```

## 互斥判据：两个都为真，说明有一个在骗你

如果系统里同时存在"预测器说有"和"检测器说没有"，把它们当成**矛盾态**丢掉，而不是取其一。

```js
// hasPred && r.ok && !panelSeen —— 在"没开背包"的画面上却认出了 N 个格子
// → 一定是误检，丢弃本次结果继续重试
r = { ok: false, why: `在非背包画面上误检到 ${n} 个...` };
```

这类"两个信号不可能同时成立"的断言是最便宜的假阳性捕手，值得为每一对互补判据都写一条。

## 真值来源：底色 > 模型

让模型判"稀有度/类别"这种**由渲染规则决定**的属性，是不必要的风险：

- 格子/槽位的**背景色**是渲染规则直接给出的，是 ground truth；
- 模型的判断只当**兜底**（底色读不出来时才用）；
- 模型负责它真正擅长的事：**认名字**、**判断空不空**。

重写提示词时把这条写死："稀有度一律以格子背景色判定（RARITY_COLORS），
模型给的稀有度仅在你完全看不出底色时作为兜底。" 实测把 1 号槽的 rock 从 `common` 纠正为 `unusual`。

配套原则：**"这个格子是空的"这个判断默认不接受**。
两种认错的代价极不对称——少填一个空位=少一张卡，下一轮还能补；
把有卡的格子当空的=拿随便一张把玩家的卡顶掉，方向完全相反、不可回滚。

## 回归测试：正样本 + 负样本都要来自真实帧

```js
// 正样本：真实起名页截图 → 必须找得到 field/submit，且 submit 在 field 右边
// 负样本：普通游戏画面 / 纯草地 → 必须 ok:false
// 阈值样本：拿 N 张真实帧断言「关闭态计数 × 10 < 打开态计数」，而不是断言某个魔法数
```

只测正样本等于没测。合成图（`mkImg` 画出来的）用来测算法边界，
真实帧用来测阈值——两者都要有。

## 上线前：确认没有"静默收工"的开关

修完代码重启守护进程时，先确认没有遗留的停止标记：

```
autopilot.sh 会先检查 $RUNS/STOP，存在就直接打印"检测到 STOP，收工"——
但 pid 照样写了，看起来像启动了其实没有。
启动脚本里必须先 rm -f $RUNS/STOP。
```

改完一定要在**生产日志里看到证据**，而不是只看"进程在跑"：
比如 `openSource:"actionBarCoord"`（真的点了开背包，不是"以为已经开着"）、
`槽位识别 10/10，背包可用花瓣 12/12`（原来是 `1/1`）。

## 检查清单

- [ ] 用 DOM 探测证明了页面确实是 canvas 渲染（结论写进注释）
- [ ] 探测器带了尺寸/比例约束，不只是颜色
- [ ] 扫描顺序是"先跨过背景色缝隙，再取目标"，处理了描边和目标自身同色
- [ ] 阈值在 N 张真实帧上标定过，正负样本分离度 >= 10 倍，理由写进配置字段
- [ ] 新步骤幂等、抓帧失败不抛、有复检和有限重试
- [ ] 互补判据之间加了"矛盾态"断言
- [ ] 真值来自渲染规则（底色），模型输出只兜底
- [ ] 回归测试含真实帧的**负样本**
- [ ] 生产日志里有可验证的证据，不只是"进程活着"
