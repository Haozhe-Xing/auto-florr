---
name: ego-ui-locate
description: Turn "the thing the model described in words" into a precise clickable/draggable coordinate on any canvas screen - the model supplies semantics, relative judgement supplies the where, pixels supply the exact position, and verified results are cached so the plugin learns a new game's layout by looking at it. Use whenever a UI element must be found on a screen with no DOM, especially for games the registry has never measured.
metadata:
  version: "1.1.0"
  date: "2026-09-14"
  agent_created: true
---

# ego-ui-locate

**模型说"是哪个东西"，二分问出"在哪半边"，像素说"具体在哪一点"。**

画布游戏（florr.io 这类）抓不到 DOM，找 UI 元素只有两条路，各有各的病：

| 做法 | 病 |
|---|---|
| 让 VLM 看整屏**直接报绝对坐标** | 它"看图估"的能力很差 —— 实测 florr.io 主菜单的「开始」按钮，模型**嘴上描述得一字不差**（"正中央那个绿色按钮，在『游客』右边，带播放箭头"），给的框却偏了 **530px**，落在左边的空草地上。点空是常态。 |
| 像素分析 + 人工量坐标 | 准，但**换一个游戏就要重新量一遍**，注册表里塞满一次性数字 |

这一层把三件事拆开：

```
模型：语义      "找什么"（哪块是「背包」按钮、哪一片是卡组槽位）
  ↓ 只回答**相对**问题："在中线的左边还是右边/上边还是下边"
二分：方位      几轮下来把范围缩小到元素尺寸附近（相对判断实测很稳，绝对坐标很不稳）
  ↓ 只在小范围里找
像素：定位      取窗口众数色当背景 → 连通块 → 按尺寸/距离/长宽比打分 → 精确质心
  ↓ 验过就记住
缓存：学习      下次先在缓存位置附近再校正一次；布局变了自动重新找
```

于是**新游戏不需要预先量坐标**：注册表里那些实测数字从"必须"降级成"提示"（有就更快更准，没有也能自己找出来）。

## 实测教训（这些坑都是实机踩出来的，别再踩回去）

1. **绝对坐标不可信，相对判断可信。**
   模型报的框可以偏 500px+；但问它"目标在中线左边还是右边"，整屏/中带/小窗上都判得对。
   → 所以**二分是定位的第一信号**，模型框只是最后兜底。

2. **目标贴着中线时，模型必判错。** 实测目标距中线 **20~40px** 以内时，"左/右"它就翻。
   → 切分时**不切在中线、留一段重叠余量**（`marginFrac`，默认 0.12）：即便它答反，目标仍留在保留区里。
   多花一轮换正确，划算。

3. **编号问法会翻车。** "目标在 4 个格子里的第几个"（1=左上,2=右上,…）在整屏上连错 3 次 ——
   问题出在**编号映射**，不是它看不见。二元比较比"先记编号再选"可靠得多。

4. **别说"像素成功了"就万事大吉。** 像素在**错误位置**也能"找到"别的东西而报成功 ——
   于是整条链路直接采信、点空。→ 二分的优先级必须**高于**模型框；
   而且区域里有大块干扰时（旁边的面板/文字条），候选要按**尺寸是否离谱**筛（比目标大几倍的是面板），
   **不能**用"相对最大块"的比例阈值 —— 那会把真目标连坐扔掉（实测：面板 414×87 把真按钮 132×65 挤掉了）。

5. **`expectSize` 是调用方定的，不能被"传进来的框有多大"撑大。**
   框给的是"搜索范围"，不是"元素尺寸"。混淆这两个，搜索窗会漂到隔壁面板上。

## 链路顺序（每步都可能提前返回）

```
① 缓存        上次验过的位置 → 附近像素校正一次（吸收小幅漂移；校不出来就作废重找）
② 区域元素    target.count / variable → 模型给区域 + 像素找 N 个（卡组槽位、背包格子、天赋节点）
③ 注册表提示  games.json 里量过的坐标 → 当搜索种子 + 像素校正（最省事、最准，实测 ~18px）
④ 逐级二分    "在中线哪一侧"×N 轮 → 区域链 → 从小往大逐级像素复核（新游戏走这条，实测 ~18px）
⑤ 模型框兜底  才回头问"大概框"（绝对坐标不可靠，标 source=model，调用方要知道精度低）
```

## 模块

`scripts/locate.mjs`：

| 导出 | 作用 |
|---|---|
| `locate(vlm, provider, img, target)` | 一步到位走上面整条链路，返回精确坐标 + `source` |
| `locateGrid` / `locateItems` | 找**一排 N 个** / **数量不定**的同类元素 |
| `refineByZoom(vlm, provider, img, ask)` | 逐级二分：返回区域 + **走过的区域链 `chain`** |
| `withCross(img, box, {axis})` | 在裁剪图上画中线（`axis:"x"` 竖线问左右 / `"y"` 横线问上下） |
| `proposeTarget(vlm, provider, b64, ask)` | 只问模型要一个大概框/区域 |
| `snapToElement(img, box, opts)` | 纯像素：在框附近找出真实元素（可单测；带"不像目标就不认"的分阈值） |
| `snapPoint(img, at, opts)` | 把模型给的一个**点**免费校正到真实元素上（不花模型调用） |
| `gridFromRegion` / `detectItems` | 纯像素：一片区域里的 N 个 / 不定数量元素 |
| `modalColor` / `estimateBackground` / `foregroundMask` / `blobsIn` / `bgHypotheses` | 像素原语 |
| `loadCache` / `recordHit` / `recordMiss` / `writeCache` / `invalidate` / `persist` | 学习缓存（落盘会与磁盘内容**合并**，不会冲掉别人学到的） |

`scripts/targets.mjs`：元素词表（`VOCAB` / `KINDS`）+ 把注册表坐标降级成 `hint`（`hintOf` / `resolveTarget`）
+ 动作封装（`findOn` / `clickTarget` / `holdTarget` / `panelOpen` / `reportMiss` / `makeContext` /
`loadCacheFrom` / `correctPoint` / `cacheStats`）。

## 怎么接到游戏插件里（已落地的用法）

`ego-game-daemon` 与 `ego-game-play` 已经不靠手量坐标了：

```
targets.mjs   元素"长什么样"用一句中文说清楚（背包按钮 / 开始按钮 / 卡组槽位…）
      ↓        注册表里那些实测数字降级成 target.hint（有就省一次模型调用、当搜索种子）
locate()      二分定方位 → 像素定精确位置 → 动作复核过就写进 ui-cache.json
      ↓
下次          先看缓存，并在它附近再校正一次（吸收小幅漂移）
```

于是**换一个新游戏**：在 `games.json` 里只要写清"每个按钮大概是什么样"，不用量坐标。
量出来的数字仍然可以填（会更省一次模型调用、更准），但**不填也能跑** —— 这就是"把操作交给模型"。

## 硬约束

- **不猜**：像素拿不准、模型也说找不到时返回 `ok:false`，**不返回一个瞎猜的坐标** ——
  调用方拿到 `ok:false` 应当放弃这一步，而不是"随便点一下"。
- **余量优先于收敛**：二分"宁可范围大，也不能指到错的地方"。贴线判错时靠余量兜住。
- **框是搜索范围，不是元素尺寸**：`expectSize` 由调用方给，别让框的大小把它撑大。
- **候选按"尺寸是否离谱"筛**：比目标大几倍的是面板/背景，扔掉；**不要**用相对最大块的比例阈值。
- **验过才写缓存**：缓存里只放"动作确实生效过"或"像素高置信度"的位置；连续两次对不上就丢掉重学。

## 自测与标定

```bash
node scripts/test-locate.mjs     # 81 项单测（含实机截图当标准答案）
node scripts/test-targets.mjs    # 31 项（词表 / 提示降级 / 动作封装安全）
```

**实机标定**（换新游戏、或改了评分/阈值之后，量一下有没有退化）：

```bash
scripts/verify.sh florr.io --kind menuStart \
    --ask "主菜单正中央那个绿色、带播放箭头的『开始』按钮" --truth 1008,433
```

输出每一路的落点和误差，误差 ≤ 元素尺寸的一半就算"能点中"。florr.io「开始」按钮的实测基线：

| 路径 | 落点 | 误差 |
|---|---|---|
| 注册表提示（③） | (1026,436) | **18px** |
| 逐级二分 + 像素（④，**不给提示**） | (1026,436) | **18px** |
| 二分区域中心（像素锁不上时的兜底） | (1040,383) | 41~60px |
| ~~模型绝对框（旧的主路径）~~ | (483,504) | **530px ✗** |

`--region x0,y0,x1,y1` 可以把二分限制在一个小窗里测（验证"贴线判错靠余量兜住"）。
