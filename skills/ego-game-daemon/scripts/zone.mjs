// zone.mjs —— **区域地图**：认出游戏右上角小地图上的"区域名"，按区域累计停留/升级/死亡。
//
// 为什么只能做"区域"而不是"坐标热力图"（2026-09-22 调研结论，别再走回头路）：
//   **日志里根本没有世界坐标** —— 角色恒在屏幕正中，`mistakes.jsonl` 的 inert 只有 2 条来自
//   模型 clickAt 的垃圾值，`experience.jsonl` 只有 level/livedMs/deathCause；`knowledge.mjs`
//   里的 `deadSpots` 名字像"死亡地点"，其实是**无效 UI 点击位置**的聚类，跟地图无关。
//   唯一带空间信息的 UI 是右上角那块小地图（黄玩家点 + **区域名文字**）。
//   ⚠️ 黄色玩家点跨 20 分钟固定在 (1840,69)，疑似静态标记 —— **玩家位置热力图已否决**。
//
// ── 分工（2026-09-26 改版）：**像素判"变没变"，识别器判"叫什么"，模型只兜底** ──
//
//   ① 像素只回答一个**粗问题**："这帧和上次读名字时比，变没变" —— 阈值取很高（0.92），
//      只有"几乎一模一样"才复用旧名字，拿不准就往下走一步。判错的最坏后果只是**多读一次**，
//      不会记错账；再加一道**周期复核**（默认 10 分钟强制重读）把像素去重的误判关进笼子里。
//   ② 命名**先交给专用识别器**（`readZoneName` → ocr.mjs 的 macOS Vision，多尺度投票）。
//      理由是全链最硬的一条：**屏幕上印着的那几个字是"位置类事实"，不是语义** ——
//      它就在 `zoneProbe` 探到的这 68×15 里，何必绕一圈让 3B 模型去猜？
//      2026-09-26 七张真帧实测（含死亡页那张灰遮罩）：识别器 **6/6 全对**
//      （训练场 / 花园，都 ≥2 票；`fixtures/zone/` 就是这七张）。
//      而同一时期线上日志里 `zone_named` 有 **82% 是 `ok:false`（模型答 null）** ——
//      失败的原因从来不是几何（`zoneProbe` 12/12 选对框），而是"把印在屏幕上的字交给模型认"。
//   ③ 识别器读不出（没编 / 投票不够 / 报错）→ **退回模型**（`nameZone`，逐字保留旧行为）。
//      它既是兜底，也是**退化等价**的开关：识别器不可用时行为与本改动前完全一致。
//   ④ 两条都读不出才走匿名兜底：按签名簇 id 记 `区域#N`，账照样分得开，只是没名字。
//   ⚠️ 绝不让识别器/模型的抽风影响主流程：两条调用都在 try/catch 里，失败只是"这帧没名字"。
//
//   ── 历史（2026-09-22 初版）：曾定"模型判叫什么"。当时这么定是把它跟**卡组认名**的教训搞混了：
//      卡名确实带语义歧义（"轻"和"玫瑰"在指纹表里真的错过），而区域名是**固定的少数几个词**、
//      字还印得比卡名大 —— 属于"读出来就行"的那一类，OCR 才是对的工具。
//
// ── 🔴 2026-09-26 再修正：**UI 换了一代 —— 局内也从"大面板"变成"小面板"** ──
//
//   下面那节"两套布局"（局内 298 / 标题页 99）是 **2026-09-24 及以前**的样子。
//   2026-09-26 起，局内右上角也只剩那个 **99px 小面板**了。这条不是推的，是量出来的：
//     · 取最近一轮 run 的 40 张 in-game 帧（`1790477xxxxxx-d*.png`），逐张按"白块占比 >25%
//       且 黑块占比 >10%"判"这块是不是面板"：小面板框 **39/40 命中**，大面板框 **0/40 命中**
//       （剩下那 1 张整帧没有区域名）；
//     · 同一批帧上 `zoneProbe` 选出的 `side` **全是 99**，名字行墨迹占比 0.158~0.173；
//     · 线上 `zone_named {name:"花园", ok:true, src:"ocr", agree:4, boxSrc:"candidate"}` 照常出
//       —— 说明"小面板"这一支在新 UI 下**本来就是对的**，只是大候选从此成了死路。
//   ⚠️ 于是 `panelSides` 里那个 298 **不再代表任何当代画面**，只作为历史候选留着。留着的理由
//      不是"它还会用到"，而是"它在当代帧上命中 0 次（墨迹远低于 0.04 的闸），留着不会误选，
//      将来 UI 再变回去时不用重新考古"。
//      🔴 **但别再拿它当"局内"的代名词**：`zoneProbe` 返回的 `side` 现在**恒为 99**，
//        任何 "`side === 298` ⇒ 局内" 的推断都已失效。
//   🔴 这次的教训是 2026-09-25 那次的**另一半**：那次是"夹具只有一种布局 → 测试全绿掩盖了错几何"，
//      这次是"**常量会随 UI 换代过期，而夹具不会跟着过期**" ——
//      `fixtures/zone/` 里那三张"局内"帧（d26 / d97 / d176）**全是旧 UI**，测试照样全绿，
//      于是"局内 = 大面板"这条过期认知被测试**保护**了下来。
//      → 已补一张**当代局内帧** `1790477864429-d5`（小面板 / 花园 4 票 conf 1.00），
//        test-zone 的几何断言从此**同时钉两代 UI**。
//
// ── 🔴 2026-09-25 修正：**这套几何有两套布局，旧常数只对了一半**（⚠️ 描述的是 2026-09-24 及以前的 UI）──
//
//   这是"区域名从来没读出来"的真根因。**别再信本文件里原来那段"Otsu / p05 分位阈值"的推理** ——
//   它是在一个**错误的框**（整个落在小地图迷宫线里）上做的实验，结论全是关于迷宫的，不是关于文字的。
//
//   实测（@1910×842，两套布局都是"面板贴屏幕右上角、正方形"）：
//     · **局内**：面板 [1592,20,1889,317] 297×297，区域名"花园"  在 [1728,321,1753,334]
//     · **标题页**：面板 [1791,20,1889,118]  99× 99，区域名"训练场"在 [1820,123,1859,135]
//   面板边长差 3 倍（同一个组件在菜单里是缩小的预览）。旧的 MINIMAP_BOX `[1791,20,1889,134]`
//   与 NAME_BOX `[1814,120,1868,142]` 量的正是**标题页**那一套，于是：
//     · **离线测试全绿** —— `fixtures/zone/` 三张夹具恰好**全是标题页帧**（其中一张还压了灰遮罩）；
//     · **线上常年 `zone_named {name:null, ok:false}`** —— 局内那个框整个落在迷宫线里，
//       模型每次都诚实地回 null（实测 i=0/54/108/153 四连）。
//   ⚠️ 教训记牢：**夹具与线上不是同一种画面时，绿测试什么也证明不了**。测试必须同时钉住两套布局。
//
//   所以几何改成**两个候选框**（局内大面板 / 标题页小面板），用"名字行的墨迹占比"挑其中一个：
//     · 名字行 = 面板**正下方**、以面板中轴居中、**绝对**半宽 34px 的一条。
//       字体是**绝对**大小，不随面板缩放：实测两套布局字高都是 13~14px、2 字 26px、3 字 40px，
//       所以名字条相对面板底的偏移也是绝对量（底+4 .. 底+17）。
//     · 墨迹 = 低饱和度 **且** 够亮（`sat<60 && lum>170`）—— 取的是**白色字身**。
//       判据是**绝对**的，不看框内背景的亮度分布：名字是画在世界上的，底可能是草地/泥地/灰遮罩/雪地。
//     · 实测占比：局内大候选 0.171~0.180、标题页小候选 0.218~0.263；
//       而**选错的那个候选**分别落到 0.625（大候选范围落在小地图里 = 迷宫的黑白块）
//       和 0.000（小候选落在菜单/世界底色上）—— 分离度远比阈值宽，取 [0.04, 0.35] 即可。
//
//   🔴 判据**不要**写回"白字 + 深描边"（`lum<70 || lum>180`）。看着更"完整"，实测是坑：
//      描边那一路会随**背景**深浅漂 —— 背景是泥地（深棕）时，字形边缘的抗锯齿像素整片掉到 70 以下、
//      被算成描边，掩码整圈变胖。同一个"花园"跨背景的 IoU 从 0.95 掉到 **0.58**（实测四帧两两比），
//      于是像素会不停地喊"变区域了"，模型被反复叫醒。只取白色字身则跨背景 IoU = 0.946~1.000，
//      而"花园 vs 训练场"只有 0.234~0.277 —— 判据 C 两边都留足了余量（阈值 0.92）。

const SELF = decodeURIComponent(import.meta.url.replace(/^file:\/\//, ""));
const SCRIPTS_DIR = SELF.slice(0, SELF.lastIndexOf("/"));
const SKILL_DIR = SCRIPTS_DIR.slice(0, SCRIPTS_DIR.lastIndexOf("/"));
const SKILLS_ROOT = SKILL_DIR.slice(0, SKILL_DIR.lastIndexOf("/"));
const pixels = await import(`${SKILLS_ROOT}/ego-browser-core/scripts/pixels.mjs`);
// 区域名改由**专用识别器**读（2026-09-26）。静态导入：同目录、只依赖 node 内置、无循环。
// ⚠️ 别把 `SCALES` 抄一份常数进来 —— 它就是 `ocr.mjs` 那一组（3/4/5/6），
//    两边分开维护迟早会漂（卡组认名的倍率组合是踩出来的，见 ocr.mjs 文件头 ①）。
import { looksLikePrompt, ocrAvailable, readBoxesText, SCALES as OCR_SCALES } from "./ocr.mjs";

/**
 * 小地图 / 区域名的几何（**归一化**，真帧实测见文件头）。
 *
 * ⚠️ 面板是**正方形**且贴屏幕右上角，两套布局只有边长不同 —— 所以这里只需要一组锚点 + 两个边长。
 *   面板的右边距/上边距实测都是 20px（@1910×842），其余量按归一化比例缩放（换成别的视口尺寸时
 *   整套 UI 是等比缩放的，这是本文件一直沿用的约定）。
 */
export const ZONE_GEOM = {
  /** 面板右上角：实测 [1889,20] @1910×842（右边距 20、上边距 20）。 */
  panelRight: 1889 / 1910,
  panelTop: 20 / 842,
  /**
   * 面板边长候选（正方形）：**旧 UI 局内**大面板 297~298px / 小面板 99px。
   *
   * ⚠️ 2026-09-26 实测：当代（含局内）只剩 **99px** 这一个，298 在 40 张当代帧上命中 0 次。
   *    两个候选仍按"大→小"的顺序试（墨迹闸会自己淘汰不合格的那个），
   *    **不要**因为"298 没用了"就把它删掉或挪到后面 —— 顺序变了，旧 UI 的帧会先去试小候选，
   *    而小候选在旧 UI 局内帧上落在**大面板的迷宫里**（实测占比 0.625），虽然也会被闸挡掉，
   *    但等于给一条本已正确的路径平白加了一次误判机会。见文件头那一节。
   */
  panelSides: [298 / 842, 99 / 842],
  /** 区域名相对面板**底边**的上下偏移（绝对值：字体不随面板缩放）。 */
  nameDy: [3 / 842, 18 / 842],
  /** 区域名相对面板中轴的半宽（绝对值：够放 5 个汉字）。 */
  nameHalfW: 34 / 1910,
};

/** 名字行墨迹占比的有效区间。实测选对的候选 0.17~0.26、选错的 0.00 / 0.62，分离度很宽。 */
export const INK_RATIO_MIN = 0.04;
export const INK_RATIO_MAX = 0.35;

/** 墨迹判据：低饱和 **且** 够亮 —— 取白色字身。阈值来历见文件头（别改回"白+深描边"）。 */
export const INK_SAT_MAX = 60;
export const INK_LUM_MIN = 170;

/**
 * 两个候选框（大面板优先）。
 * @returns {{side:number, panel:number[], name:number[]}[]} 像素框 [x0,y0,x1,y1]，已夹在画面内
 */
export function zoneBoxes(img) {
  const W = img.width, H = img.height;
  const x1 = Math.round(ZONE_GEOM.panelRight * W);
  const y0 = Math.round(ZONE_GEOM.panelTop * H);
  const hw = Math.round(ZONE_GEOM.nameHalfW * W);
  const dy0 = Math.round(ZONE_GEOM.nameDy[0] * H);
  const dy1 = Math.round(ZONE_GEOM.nameDy[1] * H);
  const clamp = ([a, b, c, d]) => [
    Math.max(0, a), Math.max(0, b), Math.min(W, c), Math.min(H, d),
  ];
  return ZONE_GEOM.panelSides.map((s) => {
    const side = Math.round(s * H);
    const cx = x1 - side / 2;
    const pb = y0 + side - 1;                      // 面板底边
    return {
      side,
      panel: clamp([x1 - side, y0, x1, pb]),
      name: clamp([Math.round(cx - hw), pb + dy0, Math.round(cx + hw), pb + dy1]),
    };
  });
}

/**
 * 一个矩形里的"文字墨迹"掩码（1 = 笔画）。
 *
 * 判据 = **低饱和度 且 够亮**（取白色字身）。为什么不是"白字 + 深描边"见文件头：
 * 描边那一路会随框内背景深浅漂，同一个名字跨背景的 IoU 会从 0.95 掉到 0.58。
 * 白色字身是世界上的**绝对**色，与底无关 —— 这一点是相对于旧做法
 * （框内 p05/p50 分位取中点）的关键改进。
 *
 * @returns {{sig:Uint8Array, ratio:number}|null} ratio 不合格（字太少/太多）时 null
 */
export function inkMask(img, box) {
  const [x0, y0, x1, y1] = box;
  const w = x1 - x0, h = y1 - y0;
  if (w <= 4 || h <= 2) return null;
  const n = w * h;
  const sig = new Uint8Array(n);
  let ink = 0, k = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const c = pixels.rgbAt(img, x, y);
      if (!c) { k++; continue; }
      const mx = Math.max(c[0], c[1], c[2]), mn = Math.min(c[0], c[1], c[2]);
      const lum = 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
      if (mx - mn < INK_SAT_MAX && lum > INK_LUM_MIN) { sig[k] = 1; ink++; }
      k++;
    }
  }
  const ratio = ink / n;
  // 墨太少 = 这一帧没有区域名（不在局内 / 整个候选框压在纯色底上）；
  // 墨太多 = 候选框选错了（落进小地图迷宫，那里整片是黑白）。
  if (ratio < INK_RATIO_MIN || ratio > INK_RATIO_MAX) return null;
  return { sig, ratio };
}

/**
 * 从**区域层给的** `minimap` 框推出名字行（像素框）。
 *
 * ── 🔴 只用那个框的**一条边**：下边界 `y1`（2026-09-26 真帧探针实测逼出来的）──
 *
 * 最初写的是"底边 = 名字行的底边（因为提示词要求把面板和它下面那行字一起框住）"。
 * **真模型一测就塌**：在真帧上连问 36 次，模型给的框**下边界就是面板自己的底边**
 * （实测 319/320/319/314 vs 面板底 317，4/4 误差 ≤7px），它并没有把那行字框进去。
 * 于是旧写法推出来的是"面板底边往上 15px"的一条 —— 正好压在**面板自己的白边框**上，
 * 墨迹占比 0.125 蒙过了 0.04 的闸：**位置全错却判成功**，比读不出来更坏（闭环会把错框锁死）。
 *
 * 改成"`y1` = **面板底边**"之后同四条样本全部对上（推出来的行 y 落在 322~337，
 * 真字在 321~334），而面板**是不是正方形、贴不贴顶**这两件事本来就有实测支撑（见文件头），
 * 于是：
 *
 *     side = y1 - panelTop + 1      （正方形、贴屏幕顶 → 边长 = 底 − 顶；+1 是 zoneBoxes 的约定）
 *     cx   = panelRight - side / 2  （贴屏幕右 → 中轴由右边界与边长定）
 *     name = [cx ± 34, y1 + 3, y1 + 18]
 *
 * 为什么**不用**模型框的 `x`：同批实测里 `x1`（右边界）误差 −9~+21px 尚可，`x0` 误差
 * **51~321px**（提示词要求"宁大勿小"，它就把左边界一路放宽）。而面板贴右上的边距是
 * 20px、两套布局都不变 —— 用常数比用模型那只飘的左手更准，且不影响"换地图"的意图
 * （面板尺寸/纵向位置一变，`y1` 立刻跟着变）。
 *
 * ── 🔴 关于注册表里那条 `minimap.fallback`（2026-09-26 的血案，别只当注释看）──
 *
 * 它曾经是 `[1591,20,1889,317]`（旧 UI 的大面板），而 UI 早就换代了 —— 于是：
 *   ① 喂进这里推出的是 `side=316 → cx=1731`，一个**根本不存在的**名字行；
 *   ② 更糟的是 `games.json` 里的面积闸 `minArea: 0.02` **是照着这个错 fallback 定的**
 *      （真值面积只有 0.0060）→ 122B 每次都答对（框换算成像素与真值逐像素吻合），
 *      却 **100% 被 `too_small` 拒掉**：模型没错、代码没错，**错的是"下限从哪来"**。
 *
 * 现在 `fallback` 已按真值改成 `[1793,20,1889,118]`（小面板），喂进来推出的名字行
 * `[1806,121,1874,136]` 与写死的小候选**逐像素相同** —— 这个等式由 test-zone 第 ⑧ 节钉住。
 *
 * ⚠️ 但**不要用"fallback 现在是对的"去论证"退化等价"**：它刚刚错过一整代 UI，
 *   下次 UI 再换它照样会错。真正的退化等价只有一条 ——
 *   `panelBox` 为 null 时**一个候选都不加**（见 `zoneProbe`）：少一层最多是没答案，
 *   绝不会是错答案。（改这类闸之前先问：**这个下限是从哪个真值推出来的？**）
 *
 * @param {number[]} normBox 归一化框 [x0,y0,x1,y1]（`LayoutTracker.boxOf` 给的就是这个）
 * @returns {number[]} 像素框 [x0,y0,x1,y1]
 */
export function nameRowFor(img, normBox) {
  const W = img.width, H = img.height;
  const pb = Math.round(normBox[3] * H);                    // 模型框的下边界 = 面板底边
  const top = Math.round(ZONE_GEOM.panelTop * H);
  const side = pb - top + 1;                                // 正方形 + 贴顶
  const hw = Math.round(ZONE_GEOM.nameHalfW * W);
  const cx = Math.round(ZONE_GEOM.panelRight * W) - side / 2;
  const dy0 = Math.round(ZONE_GEOM.nameDy[0] * H);
  const dy1 = Math.round(ZONE_GEOM.nameDy[1] * H);
  return [
    Math.max(0, Math.round(cx - hw)), Math.max(0, pb + dy0),
    Math.min(W, Math.round(cx + hw)), Math.min(H, pb + dy1),
  ];
}

/**
 * ★ 探一次区域名。候选框按**可靠性**排：模型稳票的那个 → 局内大面板 → 标题页小面板，
 * 取第一个墨迹占比合理的。
 *
 * 为什么敢用"候选 + 占比判据"而不是"先把小地图面板找出来再推导":
 *   实测这两个写死候选的占比分布**完全不重叠**（0.18~0.30 vs 0.00 / 0.97），比任何面板探测都稳；
 *   而面板探测（低饱和连通域）在**死亡页**会整块失效 —— 那一页整个世界被压成中灰，
 *   面板的迷宫线和灰色世界连成一片，分不出来。候选框根本不需要"看出面板在哪"。
 *
 * ── 模型框（2026-09-26 用户定调："先交个模型来和代码投票，后面换地图后就会有变化"）──
 *   这是"模型和代码投票"里**代码那一半仍然在投**的地方：模型给的框只是**排在最前的一个候选**，
 *   它不合格时自动落回那两个写死的候选，所以"模型答错"退化成"没有这一层"，不会更坏。
 *   而它的价值是**将来**：哪天地图/UI 挪了家，写死的候选全落空（`no_name_row`），
 *   而模型框会投出一个新位置并被采信 —— 有路可走，而不是只能靠人来改常数。
 *
 *   🔴 **2026-09-26 真模型实测（36 次，8 张真帧，本地 qwen2.5vl:3b）—— 现有的模型一个都用不上**：
 *     · **6/9** 能把名字逐字答对（`"minimap"`；剩下 3 条答 `迷宫图` / `固定不动的 UI 区域` /
 *       `正方形小地图面板` 这种**改名**，`parseLayout` 只能记 `unknown` → 整条作废）；
 *     · 名字答对的那 9 条里，**框的下边界 4/4 准**（误差 ≤7px），`x0` 误差 51~321px；
 *     · 按现在这条"只取下边界"的推导，其中 **2/3 张局内帧推出了正确的名字行**（能读），
 *       其余的框下边界差太远 → 推出来的行没有墨 → **自动回落**（不是错答案，是没答案）。
 *     ⚠️ 所以这一层**今天是 no-op**（`usedModel` 永远为假）—— 这是**预期内**的，不是接错了：
 *       它是一条"等换地图/换大模型时才生效"的路，代价为 0（候选全落空时行为与本改动前逐字相同）。
 *       真要它现在就出力，得给 `--region-provider` 配一个比 3b 强的模型（daemon 已支持）。
 *     📌 顺带量出来的提示词规律：**desc 里的中文名词越少，3b 越不会拿它当区域名**
 *       （V1 名词最少 → 6/9 答对；V3 塞了"正方形/三分之一/面板" → 3/9）。
 *       要调 desc 就往"更短、更少名词"的方向调，别往"更详细"的方向调。
 *
 * ⚠️ 传 `panelBox` 时**返回里多了 `src`**（`"model"` / `"candidate"`）：调用方靠它回答
 *    "这一帧的签名到底是哪个框算出来的"，并据此走闭环（见 daemon 的 `reportOutcome` 那一行）。
 *
 * @param {object} img
 * @param {{panelBox?: number[]|null}} o `panelBox` = 区域层给的 `minimap` 归一化框
 * @returns {{sig:Uint8Array, box:number[], panel:number[]|null, side:number|null,
 *            ratio:number, src:"model"|"candidate"}|null}
 */
export function zoneProbe(img, { panelBox = null } = {}) {
  const cands = [];
  if (panelBox) cands.push({ box: nameRowFor(img, panelBox), src: "model", panel: null, side: null });
  const [big, small] = zoneBoxes(img);
  for (const b of [big, small]) cands.push({ box: b.name, panel: b.panel, side: b.side, src: "candidate" });
  for (const c of cands) {
    const r = inkMask(img, c.box);
    if (r) return { sig: r.sig, ratio: r.ratio, box: c.box, panel: c.panel, side: c.side, src: c.src };
  }
  return null;
}

/**
 * 区域指纹（保持旧签名：`Uint8Array|null`）。需要框的时候用 `zoneProbe`。
 * @param {object} img
 * @param {{panelBox?: number[]|null}} [opts] 同 `zoneProbe`
 * @returns {Uint8Array|null} null = 这一帧没有可用的区域名
 */
export function zoneSignature(img, opts) {
  const p = zoneProbe(img, opts);
  return p ? p.sig : null;
}

/**
 * 两份指纹的相似度 = **墨迹集合的 IoU**（交集/并集）。
 *
 * 不用"逐格相等"的原因：掩码里绝大多数格是底（0），逐格相等天然虚高。IoU 只数笔画。
 * ⚠️ 两个候选框的**位置不同**（局内 y≈320 / 标题页 y≈122），但掩码都从各自框的原点算起、
 *   尺寸也相同（都是 68×15 @1910×842）—— 于是"标题页的训练场"和"局内的花园"照样能比，
 *   比出来就是"变了"，正是我们要的。
 */
export function sigSim(a, b) {
  const n = Math.min(a.length, b.length);
  if (!n) return 0;
  let inter = 0, uni = 0;
  for (let i = 0; i < n; i++) {
    if (a[i] | b[i]) uni++;
    if (a[i] & b[i]) inter++;
  }
  return uni ? inter / uni : 0;
}

/** 指纹序列化（落盘/跨轮用）：Uint8Array → base64。 */
export const sigToB64 = (sig) => Buffer.from(sig).toString("base64");
export const b64ToSig = (s) => new Uint8Array(Buffer.from(String(s), "base64"));

/**
 * 区域名要**几票**才采信（多尺度投票）。
 *
 * 为什么是 2，而且**故意不给单票开后门**（卡组认名那边是开的：单票 + conf≥0.9 采信）：
 *   两边判错的代价完全不对称 —— 卡名读岔了只是"这一格没名字"，指纹表下次还能纠；
 *   区域名读岔了会**直接把账记歪**（停留时长/升级数/死亡次数全挂到一个不存在的区域上），
 *   而事后从账本里根本看不出哪一笔是歪的。
 *   而"拒绝单票"的成本几乎是零：退回模型就是**旧行为**，多花一次调用而已。
 *   → 宁可多问一次模型，也不接受一条没法交叉验证的名字。
 */
export const ZONE_NAME_MIN_VOTES = 2;

/**
 * 区域名最多几个"字" —— **汉字和其他文字两条上限分开**。
 *
 * 来历：名字行只有 68px 宽（`readBoxesText` 外扩 6% 后 76px），13~14px 字号下一行**顶多排
 * 5~6 个汉字**；拉丁字母窄得多，同样宽度能放到十几个。所以不能用一个数糊两者：
 *   · 全汉字（含假名）：`ZONE_NAME_MAX_CJK = 6`（实测 florr 的中文区域名最长 3 个字：
 *     花园 / 训练场 / 下水道 / 蚂蚁地狱）
 *   · 其余（拉丁 / 混排 / 带空格）：`ZONE_NAME_MAX_LATIN = 18`
 *     （`Crystal Room` 12、`Training Grounds` 16）
 * 🔴 只用一个 16 的后果是**两头都错**：中文侧放进"识别器把一整句提示抄下来"的读数
 *    （8 个汉字 ≤16 照样过，而汉字根本不可能在 68px 里排下 8 个 → 一定是读错了）；
 *    拉丁侧又会把将来更长的官方区域名挡在外面。这一条是 2026-09-26 独立审查提出来的。
 */
export const ZONE_NAME_MAX_CJK = 6;
export const ZONE_NAME_MAX_LATIN = 18;

/** 区域名允许的字符：**任何语言的字母** + 空格 / 撇号 / 连字符 / 间隔号。 */
const ZONE_NAME_RE = /^\p{L}[\p{L} '’·-]*$/u;

/** 宽字符：汉字 / 假名 / 谚文。它们**没有大小写**，一行也排不下几个。 */
const WIDE_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
/** 整条都是宽字符。 */
const ALL_WIDE_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u;

/**
 * 洗一条区域名读数。**不能直接用 `ocr.cleanOcrText`** —— 它是给卡名写的，
 * 卡名上限 5 个汉字，而区域名有**拉丁语系**的名字（这条是线上真帧抓出来的，见下）。
 *
 * 🔴 为什么不复用 `cleanOcrText`（2026-09-26 独立验证抓出来的真 bug）：
 *   `cleanOcrText` 的 `MAX_NAME_LEN = 5` 会把 ≥6 个字符的名字**整条丢掉** →
 *   `Jardim`(6) / `Jardin`(6) / `Garden`(6) / `Crystal Room`(12) / `Training Grounds`(16)
 *   全部被判成"读不出来" → 投票池是空的 → `why:"no_read"` → 退回模型（而模型答 null）。
 *   实测：20 张葡语界面的真帧**全部** fail，而同一批帧的识别器其实**读得完全正确**
 *   （`Jardim` 4/4 倍率、conf 全 1.00）—— 也就是说这个 bug 让"已经修好的那条路"
 *   在葡语/英语界面下**静默退回**到 86% 答 null 的旧行为。
 *   ⚠️ 界面语言会自己漂（`florrio_lang`，见本 skill 的 MEMORY）—— 所以这不是"小众语言"问题，
 *      是"某次重启后突然整层失效"的那种问题。
 *
 * 与 `cleanOcrText` 的其余差异（每一条都有实测样本，见各处行内注释）：
 *   · **保留空格**（区域名可以是两个词），只把连续空白压成一个；
 *   · **限字符集**：只留字母/空格/撇号/连字符/间隔号 —— 把「花|」这种"识别器把相邻 UI 的
 *     边缘蹭进来"的读数丢在投票之外（`cleanOcrText` 只挡括号和数字，`|` 会漏过去）；
 *   · **长度两把尺子**：全宽字符 6 / 其余 18（一行 68px 排不下更多）；
 *   · **不许混书写系统**（一个区域名只有一种文字）；
 *   · **首字母必须大写**（名字行是标题式印的）。
 * ⚠️ 三条"误读护栏"来自独立验证给的 3 条误读样本，能挡住其中 2 条；剩下的 1 条
 *    （`Jaedimnh`，`Jardim` 的 1 字之差且 2 票一致）**故意留着**，见 test-zone 里那条
 *    "钉住现状"的断言与它的理由。
 */
export function cleanZoneName(t) {
  if (!t) return null;
  const s = String(t).replace(/\s+/g, " ").trim();
  if (!s) return null;
  if (looksLikePrompt(s)) return null;              // 带括号/数字 → 蹭到旁边 UI 了
  if (!ZONE_NAME_RE.test(s)) return null;           // 只留"字"，别把符号带进票池

  if (ALL_WIDE_RE.test(s)) {
    // 宽字符一行只排得下 5~6 个（名字行才 68px）→ 超了就是把整句抄下来了
    return s.length <= ZONE_NAME_MAX_CJK ? s : null;
  }
  // 🔴 一个区域名**不会混着两种书写系统**（线上见到的只有「训练场」/`Jardim` 这种单一种）。
  //    混排一律当误读 —— 独立验证给的样本 `一Jardim` 就是识别器把左下角那一横读成了「一」。
  if (WIDE_CHAR_RE.test(s)) return null;
  // 🔴 名字行的字是**标题式**印的（`Jardim` / `Crystal Room` 首字母都大写），
  //    而实测的误读样本里 `ala do Crist`（← `Sala do Cristal` 掉了 S）、`jardim` 全是小写开头。
  //    ⚠️ 代价想清楚了：万一某语言的官方区域名真是小写开头，这条路会整层退回模型
  //       —— 那是**旧行为**（拿 null 走匿名兜底），不记错账，可以接受。
  //       依据：100/107 张真帧的正确读数**全部**首字母大写，误读样本 3 条里有 2 条栽在这条上。
  if (!/^\p{Lu}/u.test(s)) return null;
  return s.length <= ZONE_NAME_MAX_LATIN ? s : null;
}

/**
 * ★ 多尺度投票：区域名是哪几个字。
 *
 * 与 `ocr.voteSlots`（卡名）刻意分开的三个差异：
 *   ① **用 `cleanZoneName` 洗**（不是 `cleanOcrText`）：理由见上，长度上限与字符集都不同，
 *      而且区域名不含数字，`./区域名` 这类读数里的符号基本都是蹭进来的。
 *   ② **保留空格**：`Crystal Room` 是一个名字，不是两个。
 *   ③ **不给单票开后门**（理由见上）。所以判定是"票数 ≥ minVotes **且** 严格领先"。
 *      平票 = 自相矛盾 → 返回 null 交给模型，绝不"按字典序挑一个"。
 *
 * ⚠️ 已知未处理的边界：**大小写变体算两个不同的名字**（`Jardin` 与 `jardin` 会各记一票、
 *    平票 → weak_vote → 退模型）。实测识别器在 4 个倍率上给的大小写是**一致的**
 *    （`Jardim` 4/4），所以暂时没做大小写折叠 —— 如果哪天真出现平票，先看 `reads` 再决定，
 *    别凭感觉加 `toLowerCase`（折叠之后"返回哪种写法"又是个没有依据的选择）。
 *
 * @param {{text:string|null, conf?:number, scale?:number}[]} reads 每个倍率一条读数
 * @returns {{name:string|null, votes:[string,number][], agree:number, conf:number, scales:number[], why:string|null}}
 */
export function voteZoneName(reads, { minVotes = ZONE_NAME_MIN_VOTES } = {}) {
  const tally = new Map();
  for (const r of reads || []) {
    const t = cleanZoneName(r && r.text);
    if (!t) continue;
    if (!tally.has(t)) tally.set(t, { name: t, votes: 0, conf: 0, scales: [] });
    const v = tally.get(t);
    v.votes += 1;
    v.conf = Math.max(v.conf, Number(r.conf) || 0);
    if (r.scale != null) v.scales.push(r.scale);
  }
  const ranked = [...tally.values()].sort(
    (a, b) => (b.votes - a.votes) || (b.conf - a.conf) || a.name.localeCompare(b.name),
  );
  const votes = ranked.map((v) => [v.name, v.votes]);
  const top = ranked[0] || null;
  const second = ranked[1] || null;
  const agree = !!top && top.votes >= minVotes && top.votes > (second ? second.votes : 0);
  if (!agree) {
    return {
      name: null, votes, agree: 0,
      conf: top ? top.conf : 0, scales: top ? top.scales : [],
      why: top ? "weak_vote" : "no_read",
    };
  }
  return { name: top.name, votes, agree: top.votes, conf: top.conf, scales: top.scales, why: null };
}

/**
 * ★ 读一帧的区域名（命名的**第一来源**）。三步：探名字行 → 送识别器多尺度读 → 投票。
 *
 * 🔴 **一个字都不许外扩**（2026-09-26 逐帧实测，代价是把好帧读坏）：
 *   `readBoxesText` 内部已经按框尺寸外扩 6%（`padFrac`）；对 68×15 的名字行就是
 *   `[x0-4, y0-1, x1+4, y1+1]` = 76×17 —— **这个量刚好**。再自己外扩就过头了：
 *     · 原框（走内部 6%）     → 训练场 ×4 / 花园 ×3、×2   **全对**
 *     · 再外扩 [-4,-3,+4,+2]  → 「花园」只读出光秃秃一个「花」；灰遮罩那张直接空白
 *     · 再外扩 [-6,-5,+6,+3]  → 「训练场」变「训练坳」、「花园」变「花 / 化區」
 *   为什么外扩会读坏（不是玄学）：名字行**上下都是世界**，多带进来的每一行都是干扰；
 *   而 `zoneProbe` 给的行框是"面板中轴 ±34px、面板底 +3..+18px"，本来就**比文字框宽**
 *   （实测文字只占中间 31px），横向余量已经够识别器定位了。
 *   ⚠️ 所以：别在这里加 pad，也别去调 `readBoxesText` 的 `padFrac`。
 *
 * 识别器缺失/没编时返回 `why:"no_ocr"` —— 调用方据此**逐字退回旧行为**（问模型）。
 *
 * @param {object} img 解码后的整帧
 * @param {object} o
 * @param {number[]|null} o.panelBox 区域层给的 `minimap` 归一化框（没有就传 null = 今天的行为）
 * @returns {{name:string|null, box:number[]|null, votes:[string,number][], agree:number,
 *            conf:number, why:string|null, src?:string, reads?:string[], error?:string}}
 */
export function readZoneName(img, { scales = OCR_SCALES, minVotes = ZONE_NAME_MIN_VOTES, bin, panelBox = null } = {}) {
  const p = zoneProbe(img, { panelBox });
  if (!p) return { name: null, box: null, votes: [], agree: 0, conf: 0, why: "no_name_row" };
  // 识别器没编就**别去 spawn**（省一次必然失败的进程 + 一堆临时文件），直接交给模型。
  if (!ocrAvailable(bin)) return { name: null, box: p.box, votes: [], agree: 0, conf: 0, why: "no_ocr" };
  let reads;
  try {
    reads = (readBoxesText(img, [{ id: "zn", box: p.box }], pixels, { scales, bin }).get("zn")) || [];
  } catch (e) {
    return { name: null, box: p.box, votes: [], agree: 0, conf: 0, why: "ocr_error", error: String((e && e.message) || e) };
  }
  const v = voteZoneName(reads, { minVotes });
  return {
    ...v,
    box: p.box,
    // ★ 这一帧的框到底是谁给的（`"model"` = 区域层那条 `minimap` 框，`"candidate"` = 写死候选）。
    //   调用方靠它走闭环：模型框**这一帧被墨迹闸采信**才算成功，否则记一笔（攒够就撤掉重新投）。
    src: p.src,
    // 每个倍率读了什么，原样带上 —— "识别器为什么没读出来"只能靠这个事后查
    reads: reads.map((r) => `${r.text == null ? "∅" : r.text}@${(Number(r.conf) || 0).toFixed(2)}`),
  };
}

/**
 * 区域追踪器。
 *
 * 它只做两件像素擅长的事：
 *   ① 这帧有没有区域名（没有就 null，主流程跳过）；
 *   ② 和"上次问模型时"比，是不是几乎没变（是 → 复用旧名字，省一次模型调用）。
 * "这到底是什么区域"一律交给 `nameZone()` 的模型读数，按**名字字符串**聚合。
 *
 * @param {object} o
 * @param {number} o.sameMin     认为"还是同一个区域"的 IoU 下限（默认 0.92，故意取很高：
 *                               判错只是多问一次模型，不会记错账；宁可多问也别认错）
 * @param {number} o.maxUnknown  模型读不出时，最多留几个匿名簇（默认 24）
 */
export function zoneTracker({ sameMin = 0.92, maxUnknown = 24 } = {}) {
  /** 匿名兜底簇（只在模型读不出名字时使用）：{id, sig} */
  const unknown = [];
  let nextId = 1;

  // 上一次**问过模型**的状态 —— 像素比对永远跟它比，不跟上一帧比
  // （跟上一帧比会在区域内部抖动时反复触发提问）。
  let lastSig = null;
  let lastName = null;      // 上次模型给的名字（null 表示模型当时没读出来）
  let lastAnon = null;      // 上次模型没读出来时的匿名 id

  const anonFor = (sig) => {
    let best = null, bs = 0;
    for (const u of unknown) { const v = sigSim(u.sig, sig); if (v > bs) { bs = v; best = u; } }
    if (best && bs >= 0.75) return best.id;
    const u = { id: nextId++, sig };
    unknown.push(u);
    if (unknown.length > maxUnknown) unknown.shift();
    return u.id;
  };

  /**
   * 喂一帧。
   * @param {object} img
   * @param {{panelBox?: number[]|null}} [opts] 区域层给的 `minimap` 框 —— **必须和后面
   *   `readZoneName(img, opts)` 用的是同一个**：签名和读数必须来自同一个框，
   *   否则"settle 记下的指纹"和"读出来的名字"对不上（换框那次签名会抖一下，
   *   代价只是多读一次，但两边不同步会让去重逻辑没法解释）。
   * @returns {{sig:Uint8Array|null, same:boolean, id:string|null, isNew:boolean,
   *            src?:string|null, side?:number|null, why?:string}}
   *   `same=false` 就是"该去问模型了"；`id` 是仅在复用旧读数时给出的现成区域标识。
   *   `src`/`side` 是这一帧**实际选中的那个框**的来源与面板边长 —— 调用方（daemon）
   *   拿它走闭环（"模型框这一帧赢了没有"）并区分局内/标题页两套布局。
   */
  const push = (img, opts) => {
    const probe = zoneProbe(img, opts);
    const sig = probe ? probe.sig : null;
    const meta = { src: probe ? probe.src : null, side: probe ? probe.side : null };
    if (!sig) return { sig: null, same: false, id: null, isNew: false, why: "no_name_row", ...meta };
    if (lastSig && sigSim(lastSig, sig) >= sameMin) {
      const id = lastName || (lastAnon != null ? `区域#${lastAnon}` : null);
      return { sig, same: true, id, isNew: false, ...meta };
    }
    return { sig, same: false, id: null, isNew: true, ...meta };
  };

  /** 把模型的读数记下来（之后同区域就复用，不再问）。 */
  const settle = (sig, name) => {
    lastSig = sig;
    if (name) { lastName = name; lastAnon = null; }
    else { lastName = null; lastAnon = anonFor(sig); }
    return lastName || `区域#${lastAnon}`;
  };

  return {
    push,
    settle,
    get current() { return lastName || (lastAnon != null ? `区域#${lastAnon}` : null); },
    /** 周期复核用：强制让下一次 push 认为"变了"（去重新问模型）。 */
    invalidate() { lastSig = null; },
    reset() { lastSig = null; lastName = null; lastAnon = null; },
  };
}

/**
 * 让模型读一眼区域名 —— **兜底**（2026-09-26 起不再是唯一来源，见文件头分工②③）。
 *
 * 只在 `readZoneName`（专用识别器）读不出时才调。失败/读不出只是这帧没名字，
 * 绝不影响主流程（调用方拿 null 走匿名兜底）。
 *
 * ⚠️ 本函数**故意原样保留**，一个字都没改：它是"退化等价"的那一半 ——
 *   识别器没编/被删时，这条链的行为必须与本改动前**逐字相同**。
 *   它答 null 的 82% 里有多少是"裁剪没给好"、有多少是"3B 模型读不了 13px 中文字",
 *   至今没有证据；在拿到证据之前改它只会把兜底也弄坏。
 *   （反过来说：`readZoneName` 不走这个裁剪，它有实测支撑，见那边的注释。）
 *
 * ⚠️ 裁给模型的不是"名字行本身"那么窄的一条：左右各放宽 35%、上方多带 12px，
 *   让模型能看见"这一条紧贴在小地图底边下面"这个上下文（提示词就是这么说的）。
 *
 * @param {object} vlm      `ego-vlm-decide/scripts/decide.mjs` 的模块
 * @param {any}    provider 路由出来的 provider
 * @param {object} img      解码后的整帧
 * @param {object} o
 * @param {number} o.scale  放大倍数（原始字高只有 13~14px，放大到 6 倍才好认中文）
 * @param {number[]|null} o.panelBox 区域层给的 `minimap` 归一化框（`readZoneName` 传下来的那个）
 */
export async function nameZone(vlm, provider, img, { scale = 6, hint = "", panelBox = null } = {}) {
  const p = zoneProbe(img, { panelBox });
  if (!p) return { ok: false, name: null, error: "no_name_row" };
  const [nx0, ny0, nx1, ny1] = p.box;
  const pad = Math.round((nx1 - nx0) * 0.35);
  const crop = [Math.max(0, nx0 - pad), Math.max(0, ny0 - 12), Math.min(img.width, nx1 + pad), Math.min(img.height, ny1 + 4)];
  const b64 = pixels.cropToBase64(img, crop, scale);
  const prompt = [
    "这是游戏**右上角小地图的正下方**裁下来的一条：上面那条黑/白的就是小地图的底边，",
    "底边下面那一行中文（白字带深描边）是当前所在的**区域名**。",
    "请只把那一行文字原样读出来，不要读小地图里的东西、不要读黄色圆点、不要读花瓣、不要描述地图、不要翻译。",
    hint ? `参考：最近出现过这些区域名 —— ${hint}。` : "",
    '只输出 JSON，不要任何其它文字：{"name":"训练场"}',
    "⚠️ 看不清、被遮挡、或图上根本没有文字时，**必须**填 null。宁可填 null 也绝对不要猜：{\"name\":null}",
  ].filter(Boolean).join("\n");
  try {
    const raw = await vlm.call(provider, b64, prompt);
    const obj = JSON.parse(vlm.extractJson(String(raw)));
    const n = typeof obj.name === "string" ? obj.name.trim() : null;
    // 太长的多半是把整句话抄下来了，当没读到
    return { ok: !!n, name: n && n.length > 0 && n.length <= 12 ? n : null, raw: String(raw).slice(0, 200) };
  } catch (e) {
    return { ok: false, name: null, error: String(e.message || e) };
  }
}

/**
 * 区域账本：按**区域名**累计去过几趟、待了多久、升了几级、死了几次。
 * 模型读不出名字时按匿名 id（`区域#N`）记账，账照样分得开。
 */
export function zoneLedger() {
  /** @type {Map<string,{visits:number,ms:number,levelUps:number,deaths:number,first:number,last:number,enter:number|null}>} */
  const m = new Map();
  let cur = null;
  let curSince = null;

  const slot = (k) => {
    let s = m.get(k);
    if (!s) { s = { visits: 0, ms: 0, levelUps: 0, deaths: 0, first: Date.now(), last: Date.now(), enter: null }; m.set(k, s); }
    return s;
  };

  /** 每帧告诉账本"现在在哪个区域"；换了区域就切账（返回 {from,to} 供发事件）。 */
  const tick = (key, now = Date.now()) => {
    if (!key) { if (cur) { const s = slot(cur); s.ms += now - (curSince || now); s.last = now; cur = null; curSince = null; } return null; }
    if (cur === key) { slot(key).last = now; return null; }
    const from = cur;
    if (from) { const s = slot(from); s.ms += now - (curSince || now); s.last = now; }
    cur = key; curSince = now;
    const s = slot(key);
    s.visits += 1; s.last = now; s.enter = now;
    return from === key ? null : { from, to: key };
  };

  const bump = (what, key = cur) => { if (!key) return; const s = slot(key); s[what] = (s[what] || 0) + 1; };

  return {
    tick, bump,
    get current() { return cur; },
    get currentMs() { return cur ? Date.now() - (curSince || Date.now()) : 0; },
    /** 导出（轮末写事件 / 跨轮落盘）。按停留时长降序。 */
    export(now = Date.now()) {
      if (cur) { const s = slot(cur); s.ms += now - (curSince || now); s.last = now; }
      return [...m.entries()]
        .map(([name, s]) => ({ name, ...s, ms: Math.round(s.ms) }))
        .sort((a, b) => b.ms - a.ms);
    },
    /** 从上一轮的记录恢复（跨轮累计）。 */
    load(rows = []) {
      for (const r of rows || []) {
        if (!r || !r.name) continue;
        const s = slot(r.name);
        s.visits += Number(r.visits) || 0;
        s.ms += Number(r.ms) || 0;
        s.levelUps += Number(r.levelUps) || 0;
        s.deaths += Number(r.deaths) || 0;
        if (r.first) s.first = Math.min(s.first, Number(r.first));
      }
    },
  };
}
