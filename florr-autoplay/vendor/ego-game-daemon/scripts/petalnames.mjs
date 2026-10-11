// ego-game-daemon / petalnames.mjs —— **认名稳定性**。
//
// 要解决的问题（2026-09-24 线上实测）：
//   同一副卡组、同一帧，`nameDeck` 一次调用里就出现了**同一个图标两种名字**：
//     row1.i1 图标 2h1s2 → 「玫瑰」
//     row1.i4 图标 2h1s2 → 「花粉」
//   再加上 14 格里 3 个 null，以及"同一格一会儿『花粉』一会儿『基本』"。
//   名字抖动的代价是**静默**的：它污染 `petals.json`（键是 `名|稀有度`，抖一下就是两条记录），
//   于是同稀有度内的强度排序、保命卡判定全跟着抖 —— 不报错、不告警，只是配装越来越糊。
//
// 病根不是模型笨，是**拿单次印象当结论**。florr 里其实有一个现成的确定性身份：
//   `deck.slots[i].hash`（=pixels 的 iconSig）—— 它只由图标像素算出来，
//   不受冷却暗罩影响（乘性压暗不改色相/饱和度），跨帧跨分辨率都稳定。
//   同一张卡在卡组里出现两次（真机上很常见），两格的 hash **完全一样**。
//
// 所以这里用「**像素稀有度 | 图标指纹**」当主键，做一张**多帧投票表**：
//   · 同一主键多次认名 → 得票最多的名字胜出（赢者通吃）；
//   · 同一次认名里，若同一个主键被给了**两个不同名字** → 说明模型自己也不确定，
//     **两边都不计票**（宁可留 null，也不能把错的锁死）；
//   · 名字先过 `cleanPetalName` + `canonName` 归一（「大米」=「米」、「尖刺」=「刺」），
//     否则同一张卡会因为"说法不同"被当成两种卡；
//   · **票数 ≥2 才算 stable** 才允许进 `petals.json` / 参与配装排序；只有 1 票的当
//     provisional，只用来显示，不用来做决策。
//
// 这条思路和 `deckTracker`（卡组变化多帧投票）是同一个套路：**单次观察永远只是线索，不是结论。**

import { cleanPetalName, nameDeck } from "./monitor.mjs";

// ---------------------------------------------------------------- 名字归一

/**
 * 花瓣名的常见说法 → 规范名。
 *
 * 为什么必须有这一层：模型每次用词都可能不同（真机实测「米/大米」「刺/尖刺」混着来），
 * 不归一的话投票表会被同一张卡的几种说法**互相稀释**，永远攒不到 2 票 → 永远不 stable。
 * 表只收 florr 里真出现过的名字 + 攻略别名；**稀有度词刻意不收**
 * （收了就会把「史诗」当成一种花瓣，见 monitor.cleanPetalName 的注释）。
 */
const CANON = {
  基本: "基本", 基础: "基本", basics: "基本", basic: "基本",
  玫瑰: "玫瑰", rose: "玫瑰",
  叶子: "叶子", 叶: "叶子", leaf: "叶子", 叶片: "叶子",
  刺: "刺", 尖刺: "刺", stinger: "刺",
  米: "米", 大米: "米", rice: "米",
  轻: "轻", light: "轻",
  石头: "石头", 岩石: "石头", rock: "石头",
  豌豆: "豌豆", peas: "豌豆",
  玉米: "玉米", corn: "玉米",
  花粉: "花粉", pollen: "花粉",
  蜜蜂: "蜜蜂", 蜂: "蜜蜂", bee: "蜜蜂",
  仙人掌: "仙人掌", cactus: "仙人掌",
  丝兰: "丝兰", yucca: "丝兰",
  海星: "海星", starfish: "海星",
  大丽花: "大丽花", dahlia: "大丽花",
  罗勒: "罗勒", basil: "罗勒",
  珊瑚: "珊瑚", coral: "珊瑚",
  棉花: "棉花", cotton: "棉花",
  海绵: "海绵", sponge: "海绵",
  泡泡: "泡泡", bubble: "泡泡",
  盐: "盐", salt: "盐",
  幸运草: "幸运草", clover: "幸运草",
  空气: "空气", air: "空气",
  触角: "触角", antennae: "触角",
  磁铁: "磁铁", magnet: "磁铁",
  更快: "更快", faster: "更快",
  蛛网: "蛛网", web: "蛛网",
  重: "重", heavy: "重",
  土: "土", soil: "土",
  贝壳: "贝壳", shell: "贝壳",
  木板: "木板", plank: "木板",
  沙: "沙", 沙子: "沙", sand: "沙",
  爪: "爪", 爪子: "爪", claw: "爪",
  蒲公英: "蒲公英", dandelion: "蒲公英",
  指南针: "指南针", compass: "指南针",
  粉末: "粉末", powder: "粉末",
  果冻: "果冻", jelly: "果冻",
  蜂蜜: "蜂蜜", honey: "蜂蜜",
  阴阳: "阴阳", yin: "阴阳",
  减速: "减速",
  拾取: "拾取",
};

/**
 * 备选分隔符：模型偶尔把**两个读法**塞进一个 name 字段。
 * 线上票里真的出现过一条 `普通|0-` → `叶片/叶子`（2026-09-24 的 `petal-names.json`）。
 *
 * 不处理的代价是**静默的**：这种"组合串"当名字，每次说的组合还不一定一样
 * （这次 `叶片/叶子`、下次 `叶/叶子`），于是这一格**永远攒不到 2 票** → 永远不 stable
 * → 白扔掉一格。而归一层的职责就是"同一张卡的几种说法要收敛成同一个键"。
 *
 * 归因（次要但值得记）：下发候选串时用的是 `" / "` 拼的（`candArr.join(" / ")`），
 * 模型很可能照着那个格式回了"二选一"。所以 `monitor.mjs` 那边同时把分隔符换成了顿号。
 */
const ALT_SEP = /[/|｜、,，;；]+/;

/**
 * 取"主选"：把 `A/B`、`A、B` 这类多选答案切成段，返回**第一个能过 `cleanPetalName` 的段**
 * （模型把主选写在最前面）。单段（绝大多数情况）原样返回，绝不打散正常名字。
 *
 * ⚠️ 每段都要**重新过一遍 `cleanPetalName`**：不能只看第一段。真出现过 `普通/叶子` 这种
 *    "稀有度词 + 真名"的写法 —— 直接取首段会把「普通」当成一种花瓣名计票。
 *    全是垃圾（`普通/罕见`）→ 返回 null，宁可不要这个名字。
 */
function primaryAlt(v) {
  if (!ALT_SEP.test(v)) return v;
  for (const seg of v.split(ALT_SEP)) {
    const s = cleanPetalName(seg);
    if (s) return s;
  }
  return null;
}

/** 归一一个花瓣名；认不出就原样返回（上级再决定是否丢弃）。 */
export function canonName(raw) {
  const base = cleanPetalName(raw);
  if (!base) return null;
  const v = primaryAlt(base);
  if (!v) return null;
  const k = v.toLowerCase();
  if (CANON[k]) return CANON[k];
  if (CANON[v]) return CANON[v];
  return v;
}

/**
 * CANON 里**产出过**的单字规范名 —— 这些是 florr 里真实存在的花瓣名，认了。
 * 用来区分「真单字」和「被截断的单字」：
 *   · 「米」「刺」「沙」「盐」「土」「重」「轻」「爪」→ 表内单字，放行；
 *   · 「基」→ CANON 里只有「基本」，这个单字是模型输出被砍掉的头一个字，**不放行**。
 */
export const SHORT_OK = new Set(Object.values(CANON).filter((v) => [...v].length === 1));

/**
 * 界面文案黑名单：**这些词永远不是花瓣名**，认出来也必须丢掉。
 *
 * 为什么需要（2026-10-01 真帧实测，24 张 talent 帧逐格取证）：
 *   卡组格栅下面那一排（row1）根本不是花瓣行，而是**快捷键提示条**：
 *   `[R]`、`[Q] 转`、`[E]`，最左边 i=0 那格压在 **「重置」按钮**上。它们的字被识别器读出来后，
 *   会顺着"OCR 读到就采信"的路径走进 `petals.json` 的候选里：
 *     · `转` / `R` / `Q` / `E` → 一个字，被 truncatedName 拦下（现有护栏，侥幸挡住）；
 *     · **`重置`（2 字）→ 现有护栏完全拦不住**，实测 `usableName("重置") === "重置"`。
 *   同理可穿的还有「继续」「天赋」「背包」这类同样长度的界面词。
 *   一份被污染的 petals.json 会把 `重置|<稀有度>` 当成一张真卡参与排序和配卡 —— 静默、且难查。
 *
 * 判据只能是"**确切是界面文案**"，不能写成"像 UI 就丢"：真正的花瓣名有单字也有两字，
 * 用长度/词形去猜会把真名一起误杀。所以这里只列**在真帧里实际取证过**的界面词。
 */
export const UI_LABEL_STOPLIST = new Set([
  "重置",        // 卡组面板左下角的按钮（真帧取证：row1.i0 压在它上面）
  "转",          // 旋转快捷键提示 `[Q] 转`
  "继续",        // 死亡结算页按钮
  "开始", "确定", "取消", "关闭", "返回", "设置",
  "天赋", "背包", "卡组", "图鉴", "商店", "排行榜",
]);

/** 认出来的文案是不是界面词（→ 必须丢弃）。 */
export const isUiLabel = (name) => !!name && UI_LABEL_STOPLIST.has(name);

/**
 * 这个名字是不是**疑似被截断**（单字、且不在表内单字名单里）。
 *
 * 为什么必须拦：真机实测 row0.i1 连续 4 次被念成「基」（＝「基本」被砍掉一个字），
 * 攒到 4 票就 `stable` —— 一个残缺名会带着"看起来很确信"的姿态进 `petals.json`，
 * 键变成 `基|史诗`，同稀有度排序里凭空多出一个不存在的花瓣。
 * 只信"stable 门槛"护不住它：票数攒到 2 是迟早的事，2 票不代表对，只代表**重复过**。
 */
export const truncatedName = (name) =>
  !!name && [...name].length === 1 && !SHORT_OK.has(name);

/**
 * 一个槽位认出来的名字**能不能当真名用**（不计票、不入 petals.json、不占决策位）。
 *
 * 归一和截断判定要**只在一处做**：`digest` 和 `resolveNames` 都得用，两边口径一旦不一致
 * （digest 丢掉的「基」又被 resolveNames 当"单次猜测"显示回来），后面就会有人在
 * `slots[].name` 上直接拿它写 `petals.json` —— 又是一条只在真机才会咬人的缝。
 *
 * 界面词（`重置` / `转` …）与截断名一样，在**这一处**拦死：见 UI_LABEL_STOPLIST。
 */
export const usableName = (raw) => {
  const n = canonName(raw);
  if (!n || truncatedName(n) || isUiLabel(n)) return null;
  return n;
};

/**
 * 这个指纹是不是**零信息**的：一个墨点都没有 ⇒ 形状位和颜色位全是缺省值。
 *
 * ⚠️ 2026-10-01 真机实测（8 个日志 / 54 帧 `petal_names` / 530 个带名槽位）抓到的头号问题：
 *    `0--0000` 是**全场出现次数最多的单一指纹**（103/530 ≈ 19%），而且 66 个退化槽里
 *    已经有一半攒到 `stable`。这个码的含义是"图标那一条里一个墨点都没读到"（`iconSig`
 *    里 mask 的每一位都要"过半像素是墨"才置位，全零 ⇒ 那一带根本没内容），
 *    它和"没有指纹"是**同一件事**：既不能证明 A=B，也不能把两格归成一张卡。
 *    拿它当主键，`普通|0--0000` 就成了一个**杂物桶** —— 那一格换了卡、旧票还压在
 *    旧名下，`resolveNames` 的护栏 B（表 ≥2 票压过文字）会拿一堆过期票把新卡的名字盖掉。
 *
 * 判据**只认形状位全零**，而且要求这串**确实是 iconSig 那格格式**（`覆盖度+颜色类-形状位`）：
 *    · `0--0000`（`0-` 那两位是"覆盖度 + 颜色类"，缺省字面就是 `-`）：退化 ← 真机主体；
 *    · `0h3s1-0c00`（形状位有 bit）：**不算退化** —— 它至少说明那儿有个偏左下角的东西，
 *      虽然覆盖度被舍成 0（iconSig 里 cov=Math.round(icon/tot*3)，一两个墨像素就舍 0），
 *      但形状位是真的在描述图样。真机见过：`刺` 那格就是 `0h3s1-0c00`；
 *    · `0-`（iconSig 里 `tot===0` 的早退哨兵，一格像素都没取到）：退化；
 *    · 压根不是那格式的码（2026-10-01 之前那种 `1h2s2`，或单测里的假件 `A1`）：**不判退化**。
 *      新代码产出的码一律带 `-`，所以走不到这条；让它"原样当身份证"只是保守 —— 来源不明
 *      的码一旦被当成退化，反而会把真能用的身份键（不透明串也可能是别的来源算出来的）
 *      一起废掉，那是把自己绕进去。宁可漏判，别误杀。
 */
export function isDegenerateHash(hash) {
  if (!hash || typeof hash !== "string") return true;
  if (hash === "0-" || hash === "0--" || hash === "0--0000") return true;
  const m = /-([0-9a-f]{1,8})$/i.exec(hash);
  if (!m) return false;                // 不透明码：来源不明，按老行为原样用
  return m[1].toLowerCase() === "0000";
}

/**
 * 一个槽位的**投票主键**。
 *
 * ⚠️ 三重兜底，一律**不参与跨槽聚合** —— 没有证据就别假装"这是同一张卡"：
 *    ① 底色读不到（`hash == null`）；
 *    ② 指纹是零信息的（见 `isDegenerateHash`，真机 19% 的槽位落在这一类）；
 *    ③ 整帧退化（`collapse`，见 `fingerprintCollapses`）。
 *    三者出口都是 `slot:r:i`：**只有格位**这一个共同点，绝不带指纹，所以不同格不会
 *    被并成一条主键、也就不存在"互抵"。
 */
export function keyOf(slot) {
  const rar = slot.rarity || "?";
  if (slot.hash && !isDegenerateHash(slot.hash)) return `${rar}|${slot.hash}`;
  return `slot:${slot.row}:${slot.i}`;
}

/**
 * 槽位的**认证据主键**（`digest` 计票用的就是这个）。
 *
 * ⚠️ 2026-09-25 之前 `digest` 和 `resolveNames` 各自算了一遍键，而且**在退化帧上算得不一样**：
 *    digest 遇到退化帧会退回 `slot:row:i`，resolveNames 却照旧用 `rar|hash`。
 *    于是"记票用的键"和"查票用的键"分了家 —— 退化帧里查到的全是跨帧积累的旧结论，
 *    而这一帧刚记下的东西一个都查不到。两处必须共用同一个函数。
 */
export const slotKey = (slot, rar, collapse = false) =>
  (collapse || !slot.hash) ? keyOf({ ...slot, rarity: rar, hash: null }) : keyOf({ ...slot, rarity: rar });

/**
 * 这一帧的指纹是不是**退化**的：绝大多数格子共用一个指纹。
 *
 * 为什么必须判：指纹是"同一张卡"的唯一证据，但它只有 72 个桶（覆盖度 4 × 色相档 8 ×
 * 饱和度档 3）。一旦某帧卡组栏没露出真卡（绿底平铺、share≈1.0、指纹全是 `0-`），
 * 十几张不同的卡就**共用一条主键**，认名时必然互撞，`applyVotes` 的抵消逻辑会把
 * 两边的票都抹平 —— 结果是这条主键永远形不成胜出者，却还因为 `seen` 很大而显得"很稳"。
 *
 * 判据用**占比**而不是"有几个退化指纹"：正常帧也可能有一两格读不出指纹，那没事；
 * 只有**大多数格子都撞在一个指纹上**才说明这张图根本不是一个可辨识的卡组。
 */
export function fingerprintCollapses(deck, percent = 0.6) {
  const hashes = (deck?.slots || []).map((s) => (s && typeof s.hash === "string" ? s.hash : "")).filter(Boolean);
  if (hashes.length < 4) return false;               // 样本太少，谈"撞"没意义
  const counts = new Map();
  for (const h of hashes) counts.set(h, (counts.get(h) || 0) + 1);
  const top = Math.max(...counts.values());
  return top / hashes.length >= percent;
}

// ---------------------------------------------------------------- 投票表

/** 空表。写盘时会被带上 v/updatedAt 字段。 */
export const emptyReg = () => ({ names: {} });

/**
 * 统一的 fs 适配层。
 *
 * ⚠️ daemon 传进来的是 **`node:fs/promises`**（`daemon.mjs` 里 `await import("node:fs/promises")`），
 *    它**没有 `readFileSync`/`writeFileSync`**，只有 `readFile`/`writeFile`。
 *    老写法 `fsLike.readFileSync(...)` 会直接抛异常、被 `catch {}` 兜成"空表" ——
 *    于是"跨 run 复用"**从来没生效过**：每轮启动都从零投票，永远攒不到 2 票。
 *    线上实锤（2026-09-24）：日志里 `petal_names` 正常触发、投票也正常计，
 *    但 `petal-names.json` 从头到尾没被创建过。
 */
const FsLike = (fsLike) => (fsLike && fsLike.promises ? fsLike.promises : fsLike);

// ⚠️ **async**：daemon 传的是 `node:fs/promises`，只能异步读；调用方**必须 await**。
//    （写漏 await 会拿到 Promise，`petalNames.names.length` 恒 undefined → 又是一次静默失效。）
export async function loadReg(p, fsLike) {
  const F = FsLike(fsLike);
  const read = typeof F?.readFileSync === "function"
    ? () => F.readFileSync(p, "utf8")
    : typeof F?.readFile === "function" ? () => F.readFile(p, "utf8") : null;
  if (!read) return emptyReg();          // 这个 fs 连读都读不了 → 当作空表，绝不硬撑
  try {
    const o = JSON.parse(String(await read()));
    return o && o.names && typeof o.names === "object" ? o : emptyReg();
  } catch { return emptyReg(); }
}

/**
 * 落盘，并**带出失败原因**。
 *
 * ⚠️ 为什么返回值要这么绕：`ok` 一个布尔根本没法排查。线上 2026-09-24 那次
 *    `namesSaved=false` 挂了很久，就是因为只能看到一个 False —— 到底是没传 fs、
 *    目录不可写、还是回读不等，全靠猜。所以这里把原因分门别类报出来。
 *
 * @returns { ok:boolean, why:string }
 *   · `ok` 给老调用方当布尔用；想看原因调 `saveReg`。
 *   · why: `ok` / `no-fs`（压根没传 fs）/ `write-threw:EACCES` /
 *     `write-nop`（写调用返回了但盘上没变）/ `readback-mismatch`（写了但读回来不是）/
 *     `read-unreadable`（写了却读不回，连验证都做不到）
 */
export async function saveRegDetailed(p, reg, fsLike) {
  const F = FsLike(fsLike);
  if (!F || (typeof F.writeFile !== "function" && typeof F.writeFileSync !== "function")) {
    return { ok: false, why: "no-fs" };
  }
  const text = JSON.stringify(reg);
  // 回读必须**容错**：文件压根不存在（首次 / 写失败了）时 `readFile` 会抛 ENOENT，
  // 抛到调用方就等于把"落盘失败"升级成"整轮认名崩掉"。
  const readBack = async () => {
    try {
      if (typeof F?.readFileSync === "function") return F.readFileSync(p, "utf8");
      if (typeof F?.readFile === "function") return String(await F.readFile(p, "utf8"));
    } catch { /* 读不到 = 没落盘，交给下面的判定 */ }
    return null;
  };
  let threw = null;
  try {
    if (typeof F.writeFileSync === "function") F.writeFileSync(p, text);
    else await F.writeFile(p, text);
  } catch (e) { threw = e; }
  // ⚠️ **回读自证**（项目通用纪律：写了 ≠ 落盘了）。
  //    有些 fs 包装的 `writeFile` 是回调式（不是 Promise），`await` 立刻返回 undefined、
  //    文件其实没动，而 try/catch 也吞不到任何异常 —— 典型的静默失败。
  const wrote = await readBack();
  if (threw) return { ok: false, why: `write-threw:${threw.code || threw.message || "err"}` };
  if (wrote === text) return { ok: true, why: "ok" };
  if (typeof F.writeFileSync === "function") {
    try { F.writeFileSync(p, text); } catch (e2) {
      return { ok: false, why: `write-threw:${e2.code || e2.message || "err"}` };
    }
    const again = await readBack();
    if (again === text) return { ok: true, why: "ok" };
    return { ok: false, why: "readback-mismatch" };
  }
  return { ok: false, why: wrote === null ? "read-unreadable" : "readback-mismatch" };
}

export async function saveReg(p, reg, fsLike) {
  return (await saveRegDetailed(p, reg, fsLike)).ok;
}

/**
 * 把一次认名的结果整理成待计票的条目。
 *
 * @returns { hits:[{key,name}], conflicts:[key], alts:Map<key,string[]>, suspects:[{row,i,name}] }
 *   · conflicts = 同一主键在一次认名里被给了**两个以上不同名字** → 双方都不计票。
 *   · suspects  = 名字正常但**疑似被截断**（「基」这种单字）→ 也不计票，上看板让人知道。
 */
export function digest(deck, named) {
  const hits = [];
  const alts = new Map();
  const suspects = [];
  // 🔴 退化帧守卫：这一帧的指纹几乎全撞在一起（percent>=0.6 的格子共用一个指纹）时，
  //    **整帧不许走指纹主键**，一律退回 `slot:row:i`。
  //    真机案例（2026-09-25）：卡组栏没露出真卡的那一帧，14 格底色全是同一个
  //    `#409050`、share≈1.0、指纹全是 `0-` —— 于是 14 张不同的卡共用一条主键，
  //    每次认名都撞出 conflicts，`applyVotes` 把双方票抵消，`槽位#3` 永远形不成胜出者：
  //    注册表里 `史诗|1w` 见过 200 次、互抵 146 次，`槽位#3` 还铛铛报"已 stable"。
  //    反过来，正常局内帧的指纹是好的（实测 14 格里退化 0 个、不同指纹 10 种），
  //    所以这个守卫只拦住垃圾帧，不会误伤正常帧。
  const collapse = fingerprintCollapses(deck);
  for (const slot of deck.slots) {
    const raw = (named?.slots || []).find((n) => n.row === slot.row && n.i === slot.i);
    if (!raw) continue;
    // 稀有度优先听像素的（见 monitor.slotNames 的同一条理由）：像素见过这个底色就别用模型的
    const rar = slot.rarity && slot.rarity !== "?" && !String(slot.rarity).startsWith("#") ? slot.rarity : raw.rarity || "?";
    const seen = canonName(raw.name);
    if (!seen) continue;                    // 认不出 / 是稀有度词 → 这一格没得认
    // 截断的名（「基」＝「基本」掉了一个字）不算票：它看着很确信（会攒到 4 票 stable），
    // 进了表就是一个不存在的花瓣。宁可留 null 让补扫重问，也别把它锁成结论。
    if (truncatedName(seen)) {
      suspects.push({ row: slot.row, i: slot.i, name: seen });
      continue;
    }
    const name = seen;
    // hash 传 null ⇒ slotKey 走 `slot:row:i` 兜底（见 keyOf 的注释：没有指纹就没有证据
    // 声称"这是同一张卡"，硬按"同一张卡"聚合就是瞎猜）。
    const k = slotKey(slot, rar, collapse);
    if (!alts.has(k)) alts.set(k, []);
    const list = alts.get(k);
    if (!list.includes(name)) list.push(name);
    hits.push({ key: k, name, rarity: rar, row: slot.row, i: slot.i });
  }
  const conflicts = [...alts.entries()].filter(([, v]) => v.length > 1).map(([k]) => k);
  return {
    hits: hits.filter((h) => !conflicts.includes(h.key)),
    conflicts,
    alts,
    suspects,
  };
}

/** 把 digest 的票投进注册表（**只增不减**：同一主键只累计该名字的票数）。 */
export function applyVotes(reg, d) {
  let changed = 0;
  for (const h of d.hits) {
    const e = (reg.names[h.key] = reg.names[h.key] || { votes: {}, seen: 0, rarity: h.rarity, first: Date.now() });
    if (e.rarity && e.rarity !== h.rarity) e.rarity = h.rarity;
    if (e.votes[h.name]) e.votes[h.name] += 1; else e.votes[h.name] = 1;
    e.seen = (e.seen || 0) + 1;
    changed++;
  }
  // 冲突的主键：把双方票数**抵消**（各记一次 `mismatch`），避免上下两次抖动互相加固。
  for (const k of d.conflicts) {
    const e = (reg.names[k] = reg.names[k] || { votes: {}, seen: 0, first: Date.now() });
    e.mismatch = (e.mismatch || 0) + 1;
    e.seen = (e.seen || 0) + 1;
    // 已有的领先者被削弱到 1 票以下 → 退回"未确认"，系统会去重新认
    for (const n of Object.keys(e.votes)) e.votes[n] = Math.max(0, e.votes[n] - 1);
    changed++;
  }
  return changed;
}

/** 当前胜出者。**平票时取字典序最小的** —— 必须确定性，否则重启一次结论就变。 */
export function winnerOf(entry) {
  if (!entry || !entry.votes) return null;
  let best = null, bestN = 0;
  for (const [name, n] of Object.entries(entry.votes)) {
    if (n <= 0) continue;
    if (n > bestN || (n === bestN && (best === null || name < best))) { best = name; bestN = n; }
  }
  return best ? { name: best, votes: bestN } : null;
}

/**
 * 把「这一帧读到的字」+「表里存的记录」合成每个槽位的最终结论。
 *
 * 🔴 证据顺序（2026-09-25 按用户指令重构，旧的"表优先"已推翻）：
 *    ① **先认文字** —— `text = usableName(这一格印的字)`，这是本帧最直接、不可证伪的证据；
 *    ② **确定文字无误** —— 认得出、不是稀有度词、不是被砍掉的单字（「基」）才算数；
 *    ③ **再查存储记录** —— `w = winnerOf(reg.names[key])`，它只回答"以前见过没、叫什么"；
 *    ④ **查不到 = 获得了新卡片** —— 直接采纳这一帧读到的字，登记为新卡（`isNew`）。
 *
 * 旧实现是反的（先查表、查不到就只显示一次猜测、攒不到 2 票就是 null），代价有两笔，
 * 都是真机实锤的静默退化：
 *   · 线上 `史诗|1w` 这枚指纹见过 250 次、互抵 188 次、票数永远是 0 —— 因为同一帧里
 *     四个"双胞胎"格子被念成 轻/米/石头，两两抵消，谁也攒不到票，于是**永远不 stable**；
 *   · 更糟的是这些格子还会被 `refineNames` 以"反复冲突"为名**永久排除出补扫名单**，
 *     从此再也没被问过 —— 于是模型后来干脆不答字时，这一格就永远是 `name:null`。
 *
 * ⚠️ 三条不许越过的护栏（越了就会把"宁可留 null"变成"把错的锁死"，见文件头的立论）：
 *    A. **同帧同主键出现多个不同读法 ⇒ 本帧不作数**（轻/米/石头 互证不了，谁也不算确凿），
 *       只把名字显示出来（stable=false，不占决策位），等下一帧再判；
 *    B. **≥2 票的表才能压过文字** —— 单帧的眼见为实 > 一票，但跨帧攒够的表 > 单帧；
 *       这条挡住 2026-09-24「整块读成『基本』然后被固化」那类事故；
 *    C. 文字本身不成立（没读到 / 是稀有度词 / 疑似截断）⇒ 退回只认表，表里也没有就 null。
 *
 * @returns [{ row,i,name,rarity,icon,votes,stable,why,isNew }]
 *   · `name` 非空 ⇒ 已经是个能用的名字（新卡也照样占决策位）；`stable` 才决定是否优先于
 *     换装侧的单次识别（`loadout.fillFromHudNames` 把它当优先级用，不是开关）；
 *   · `why` 取值：`votes`（表与字一致且攒够票）/ `single` / `new-petal`（查无记录＝新卡）/
 *     `text-over-single` / `text-over-mismatch`（字比弱表更可信）/ `table-wins`（护栏 B）/
 *     `ambiguous`（护栏 A）/ `truncated` / `mismatch` / `unvoted` / `unread`。
 */
export function resolveNames(deck, named, reg) {
  const collapse = fingerprintCollapses(deck);
  const of = (s) => (named?.slots || []).find((n) => n.row === s.row && n.i === s.i);
  const rarOf = (s, raw) =>
    (s.rarity && s.rarity !== "?" && !String(s.rarity).startsWith("#") ? s.rarity : raw?.rarity) || "?";

  // ① 先把这一帧**同主键**的读字收齐：同一张卡在卡组里会出现多次（指纹完全相同），
  //    一格读漏了不该连累它的"双胞胎兄弟"。只有**读法唯一**才互相救 —— 读出两种以上
  //    说明模型自己也没底，那是护栏 A 的地盘，不许在这里互相填空。
  const textsByKey = new Map();
  for (const s of deck.slots) {
    const raw = of(s);
    const t = raw?.name ? usableName(raw.name) : null;
    if (!t) continue;
    const k = slotKey(s, rarOf(s, raw), collapse);
    if (!textsByKey.has(k)) textsByKey.set(k, new Set());
    textsByKey.get(k).add(t);
  }

  return deck.slots.map((s) => {
    const raw = of(s);
    const rar = rarOf(s, raw);
    const k = slotKey(s, rar, collapse);
    const entry = reg.names[k];
    const w = winnerOf(entry);

    // ③ 先认文字：自己的字优先，读不出来就问"同指纹的兄弟"借一个
    const own = raw?.name ? usableName(raw.name) : null;
    const mates = textsByKey.get(k);
    const onlyMate = mates && mates.size === 1 ? [...mates][0] : null;
    const text = own || onlyMate;
    // 这一格自己没读字、却靠兄弟才拿到名字 → 它是"借来的"，宁可如实报 `borrowed`
    const borrowed = !own && !!onlyMate;

    /** 按表下结论（只认表的场合）。 */
    const fromTable = () => ({
      row: s.row, i: s.i,
      name: w ? w.name : null,
      rarity: s.rarity && s.rarity !== "?" ? s.rarity : raw?.rarity || null,
      icon: s.hash, key: k,
      votes: w ? w.votes : 0,
      stable: !!w && w.votes >= 2,
      isNew: false,
      why: w ? (w.votes >= 2 ? "votes" : "single")
        : entry?.mismatch ? "mismatch" : "unvoted",
    });

    // ④ 文字这一关就没过（没读到 / 是稀有度词 / 疑似被截断）→ 表里还有就认表，没有就 null
    if (!text) {
      // 「基」这种被砍掉的单字：不是名字，但值得在日志里留个记号（表也不该拿它当结论）
      if (raw?.name && canonName(raw.name) && !usableName(raw.name)) {
        return { ...fromTable(), name: null, why: "truncated", stable: false };
      }
      return fromTable();
    }

    // 护栏 A：同帧同主键给了好几个不同名字 → 这一帧的读字不作数，不拿它定案
    if (mates && mates.size > 1) {
      return {
        ...fromTable(),
        name: text,                 // 名字照样显示（排查要看得见），但不 stable
        votes: 0, stable: false, isNew: false, why: "ambiguous",
      };
    }

    // ③ 文字可信 → 拿它跟存储记录对一下
    if (w && w.name === text) {
      // 表里存的**就是**这个字 → 表证与字证一致，可以定案
      return {
        row: s.row, i: s.i,
        name: text, rarity: s.rarity && s.rarity !== "?" ? s.rarity : raw?.rarity || null,
        icon: s.hash, key: k,
        votes: w.votes, stable: w.votes >= 2, isNew: false,
        why: w.votes >= 2 ? "votes" : "single",
      };
    }
    if (w && w.votes >= 2) {
      // 护栏 B：表攒够 2 票却和这一帧的字不一致 → 信表（单帧读错是常态，跨帧才是证据）
      //
      // ⚠️ **唯一例外：这格的指纹是零信息的**（`isDegenerateHash`）。
      //    护栏 B 的立论是"上次见过的那张卡＝这帧这一格"，它成立的前提是**指纹能证明是同一张卡**。
      //    退化指纹（`0--0000`，真机 19% 的槽位）什么都没证明，它的表项是"这一格以前被念成 X"，
      //    而这一格**随时可能换了卡**（换卡组、死亡重生、洗牌）—— 换卡之后旧票就成了纯噪声，
      //    还照样 ≥2 票、照样 table-wins，把新卡的名字永久盖死（真机 `普通|0--0000` 攒到 20 票）。
      //    所以退化格**不许用表压字**：这一帧的字是不可证伪的最直接证据，永远压得住过期票。
      const degraded = !s.hash || isDegenerateHash(s.hash);
      if (degraded) {
        return {
          row: s.row, i: s.i,
          name: text, rarity: s.rarity && s.rarity !== "?" ? s.rarity : raw?.rarity || null,
          icon: s.hash, key: k,
          // 票只作**参考**报出去（排查要看得见"这条旧票还在"），不参与结论
          votes: w.votes, stable: true, isNew: false,
          why: "degraded-fp",
        };
      }
      return {
        ...fromTable(),
        name: w.name, votes: w.votes, stable: true, isNew: false, why: "table-wins",
      };
    }
    // 表里查不到（或只有 0~1 票、含被互抵压平的）→ **这就是一张新拿到的卡**
    return {
      row: s.row, i: s.i,
      name: text, rarity: s.rarity && s.rarity !== "?" ? s.rarity : raw?.rarity || null,
      icon: s.hash, key: k,
      votes: 1, stable: true,
      isNew: !w,                   // 表压根没胜出者 = 第一次见这张卡
      borrowed,
      why: borrowed ? "borrowed" : (entry?.mismatch ? "text-over-mismatch" : "new-petal"),
    };
  });
}

/**
 * 给模型挑候选词。
 *
 * 思路：**让模型"选"而不是"猜"**（项目通用纪律：纯代码先过滤成安全集，模型只在里面挑）。
 * 真机上"整块 12 格全被读成『基本』"那次事故，就是它看到一片糊之后 selected 最常见那个名字。
 * 所以候选**按这一格的像素稀有度筛**（黄底不可能是「石头」），并且**只给 6 个以内**，
 * 免得候选串比图还长反而喧宾夺主。
 *
 * ⚠️ 候选只是**提示，不是牢笼**：模型填了候选外的名字，只要之前投过票，照样计票。
 *    否则词表一旦有错就会被永久固化，比抖动更难发现。
 */
export function candidatesFor(rarity, reg, n = 6) {
  const out = [];
  const seen = new Set();
  const push = (v) => {
    const c = canonName(v);
    if (c && !seen.has(c)) { seen.add(c); out.push(c); }
  };
  // ① 这张稀有度下**已经投过票**的名字（越常出现越靠前）
  //
  // ⚠️ 稀有度要从 `e.rarity` 取，**不能取主键前缀** —— 没有指纹的格子主键是 `slot:r:i`，
  //    里面根本没有稀有度（2026-09-24 实测：这样筛会让「石头」永远进不了任何候选串，
  //    提示词里没有词、模型只能自由发挥 → 又是一次抖动）。e.rarity 是落票时记下的。
  const scored = [];
  for (const [k, e] of Object.entries(reg.names || {})) {
    const rar = e.rarity || (k.includes("|") ? k.split("|")[0] : null);
    if (rar !== rarity) continue;
    const w = winnerOf(e);
    if (w) scored.push([w.votes, w.name]);
  }
  scored.sort((a, b) => b[0] - a[0] || a[1].localeCompare(b[1]));
  for (const [, name] of scored) push(name);
  //
  // ⚠️ **这里曾经还有"② 再补内置词表"**（表空的时候拿 CANON 前 6 个顶上），已删。
  //    2026-09-24 真帧实锤它是**有害**的：那一帧卡组上明明印着「叶子/玫瑰/玻璃/刺/轻/花粉/
  //    豌豆/米/石头」这套字，模型却把 **7 格全填成候选表的第一项「基本」**、另外 7 格全填第二项
  //    「玫瑰」—— 候选串变成了"调色板"，模型不再去看格子上的字，只在 6 个词里挑一个最近的。
  //    更糟的是它会**被投票表固化成 stable**：错误从"抖动的噪声"升级成"稳定的结论"，
  //    而 stable 的格子不再补扫 → 再也纠不回来（这一轮真就写进 `petal-names.json` 了）。
  //    词汇表漂移（「大米/米」）本来就靠 `canonName` 归一 + 投票收敛解决，不需要预置词表。
  //    所以：**候选只报"有证据的名字"**（这张稀有度下真投过票的），没证据就一个字都不给，
  //    让模型回去读格子上印的字。
  return out.slice(0, n);
}

/** 注册表里出现过的全部名字（给词表扩充用 / 排查用）。 */
export function knownNames(reg) {
  const out = [];
  for (const e of Object.values(reg?.names || {})) {
    for (const n of Object.keys(e.votes || {})) if (!out.includes(n)) out.push(n);
  }
  return out.sort();
}

/**
 * 按稀有度分组的候选（喂给 nameDeck 的 `candidates` 映射）。
 * 只收**真在这一副卡组的稀有度档位上**的名字，免得候选串里出现一堆永远不可能的项。
 */
export function candidatesByRarity(deck, reg, perRarity = 5) {
  const out = {};
  const buckets = new Map();
  for (const s of deck.slots) {
    const rar = String(s.rarity || "?");
    if (rar === "?" || rar.startsWith("#")) continue;
    if (!buckets.has(rar)) buckets.set(rar, new Set());
    const w = winnerOf(reg.names[keyOf({ ...s, rarity: rar })]);
    if (w) buckets.get(rar).add(w.name);
  }
  for (const [rar, set] of buckets) {
    const c = candidatesFor(rar, reg, perRarity);
    if (c.length) out[rar] = c;             // 空档**不建键** —— 建了就会下发一句空的"可选名字："
  }
  // ⚠️ 这里原来还有一条"一个候选都没有 → 退回整张词表"的兜底，已删（理由见 `candidatesFor`）：
  //    给一个没有证据的词表出来，换来的不是"别乱填"，而是"从一个 6 词的调色板里挑"。
  return out;
}

/**
 * 补扫：**只把还没拿到名字（或还没稳）的几格再问一次**。
 *
 * 为什么要单独问而不重问整排：整排重问一次 = 14 个框的信息量，而缺的可能只有 3 个
 * 提示词里已经点明了"本次只需回答第 x 这几格"，图还是那张图，模型读起来更聚焦，
 * JSON 也更不容易崩（上次 31 次调用崩 11 次，就是格数要求和实际框数对不上造成的）。
 *
 * ⚠️ 只在**指纹读到了**的格子上补 —— 指纹都没有的格子问回来也是盲猜，
 *    猜回来的名字照样会被投票表采信，等于把噪声洗成了结论。
 */
export async function refineNames(vlm, provider, img, deck, reg, opts = {}) {
  const maxRefine = opts.maxRefine ?? 4;
  // 已经有字的格子不补：`opts.have` 是这一轮的主扫结果（含 OCR 读数）。
  // OCR 读到的格子再让模型读一遍，就是用弱来源覆盖强来源 —— 只会把对的改错。
  const named = new Set((opts.have?.slots || []).filter((n) => n.name).map((n) => `${n.row}:${n.i}`));
  const pri = [];
  for (const s of deck.slots) {
    if (!s.hash) continue;                       // 指纹都没有 → 不值得补
    if (named.has(`${s.row}:${s.i}`)) continue;  // 已经有字（OCR 或主扫）→ 不用补
    const e = reg.names[keyOf(s)];
    const w = winnerOf(e);
    if (w && w.votes >= 2) continue;             // 已 stable → 不用补
    // ⚠️ 这里原来还有一句 `if (e?.mismatch >= 2) continue; // 已经反复冲突 → 再问只会继续抖`。
    //    它在旧判定链下"看着合理"，实际是**把格子判了死刑**，静默失效了很久：
    //    线上 `史诗|1w` 互抵 188 次 ⇒ 这枚指纹的 4 个格子全部永久出局 ⇒ 再也没被问过
    //    ⇒ 模型后来答不出字时那一格永远是 `name:null`，配装那边就一直"槽位认不出来，不动"。
    //    新判定链下"反复冲突"只是**本帧互证失败**，正确的应对是**再问一次**（带候选词重读），
    //    不是永久拉黑。所以这里改成**降级：排到名单最后，但照样问**。
    //    司法类比：一次证词互相矛盾 ≠ 这个人以后不许开口。
    pri.push({ row: s.row, i: s.i, rarity: s.rarity, hash: s.hash, rank: e?.mismatch >= 2 ? 1 : 0 });
  }
  if (!pri.length) return { named: null, filled: 0, why: "none" };
  // ⚠️ 预算的切法是**"紧急的撑爆了才整体放弃"，而不是"总数撑爆就放弃"**：
  //    直接拿 `pri.length > maxRefine` 判断，等于"缺几格"这个最轻的病会触发最重的治 ——
  //    放开 permanent-exclude 之后缺格数立刻从 3 涨到 6 > 4 → 补扫整个作废，一点没改善。
  const urgent = pri.filter((x) => x.rank === 0);
  if (urgent.length > maxRefine) return { named: null, filled: 0, why: `too_many(${urgent.length})` };
  const need = pri.slice().sort((a, b) => a.rank - b.rank).slice(0, maxRefine);
  const deferred = pri.length - need.length;     // 因为预算被压后的格子（下一轮还会再排进来）
  const r = await nameDeck(vlm, provider, img, {
    only: need.map((n) => ({ row: n.row, i: n.i })),
    candidates: candidatesByRarity({ slots: need }, reg),
  });
  if (!r.ok) return { named: null, filled: 0, why: "parse_fail" };
  return { named: r, filled: r.slots.length, why: "ok", deferred };
}

/**
 * 一整轮认名：**主扫 → 投票 → 补扫 → 再投票 → 出结论**。
 *
 * 之所以要包一层：上面几步是有**顺序**的，主扫的票决定了补扫问哪几格，
 * 而补扫的票要和主扫的票**合起来**才算这一帧的一次观察 —— 拆开在调用方写很容易漏。
 *
 * 每次调用**只代表一帧的观察**：想让一个名字变 stable，下一轮卡组再被读一次就会自然累加。
 */
export function mergeOcrNamed(model, ocrSlots) {
  const by = new Map();
  for (const s of ocrSlots || []) if (s.name) by.set(`${s.row}:${s.i}`, s);
  const slots = [];
  const ocrConflicts = [];
  const used = new Set();
  for (const s of (model?.slots || [])) {
    const k = `${s.row}:${s.i}`;
    used.add(k);
    const o = by.get(k);
    const oc = o ? canonName(o.name) : null;
    const mc = canonName(s.name);
    if (oc && mc && oc !== mc) ocrConflicts.push({ row: s.row, i: s.i, ocr: o.name, model: s.name });
    slots.push({ row: s.row, i: s.i, rarity: s.rarity, name: o?.name || s.name, source: o ? "ocr" : "model" });
  }
  for (const [k, o] of by) {
    if (used.has(k)) continue;
    const [row, i] = k.split(":").map(Number);
    slots.push({ row, i, name: o.name, source: "ocr" });
  }
  return { ok: !!model?.ok || slots.length > 0, slots, raw: model?.raw, ocrConflicts };
}

export async function nameRound(vlm, provider, img, deck, reg, opts = {}) {
  // 专用文字识别先跑（见 ocr.mjs）：它逐字认、跨尺度投票，比 3B 模型"看着像什么"可靠得多。
  // 三条规矩：① 它读到的格子以它为准；② 它读不到的格子才问模型；
  //          ③ 整副卡组它都读到了 → **这一步完全不调模型**（省掉一次 11~31s 的视觉调用）。
  const ocrSlots = (opts.ocr?.slots || []).filter((s) => s.name);
  const keys = deck.slots.map((s) => `${s.row}:${s.i}`);
  const have = new Set(ocrSlots.map((s) => `${s.row}:${s.i}`));
  const ocrCovers = keys.length > 0 && keys.every((k) => have.has(k));
  let first, ocrOnly = false, ocrConflicts = [];
  if (ocrCovers) {
    first = { ok: true, slots: ocrSlots.map((s) => ({ row: s.row, i: s.i, name: s.name, source: "ocr" })), raw: "ocr" };
    ocrOnly = true;
  } else {
    const model = await nameDeck(vlm, provider, img, { candidates: candidatesByRarity(deck, reg) });
    const merged = mergeOcrNamed(model, ocrSlots);
    if (!merged.ok) return { named: model, resolved: null, refined: 0, votes: 0, conflicts: [], suspects: [], why: "parse_fail", ocrOnly: false, ocrRead: ocrSlots.length, ocrConflicts: [] };
    first = merged;
    ocrConflicts = merged.ocrConflicts || [];
  }
  const d1 = digest(deck, first);
  applyVotes(reg, d1);
  let second = null, refined = 0;
  const conflicts = [...d1.conflicts];
  const suspects = [...(d1.suspects || [])];
  // 补扫免了两种情况：① 整帧 OCR 已读全（没格可补）；② 该格 OCR 已经读到了字
  //   —— 再问模型等于用一个更弱的来源去覆盖更强的来源，纯属倒赔。
  if (opts.refine !== false && !ocrOnly) {
    const rx = await refineNames(vlm, provider, img, deck, reg, { ...opts, have: first });
    if (rx.named && rx.named.slots.length) {
      second = rx.named;
      refined = rx.filled;
      const d2 = digest(deck, second);       // 补扫也会自相矛盾（问回来一串噪声），一并记账
      applyVotes(reg, d2);
      for (const c of d2.conflicts) if (!conflicts.includes(c)) conflicts.push(c);
      for (const s of d2.suspects || []) if (!suspects.some((x) => x.row === s.row && x.i === s.i)) suspects.push(s);
    }
  }
  const resolved = resolveNames(deck, second || first, reg);
  return {
    named: first, second, resolved, refined,
    votes: d1.hits.length + (second ? digest(deck, second).hits.length : 0),
    conflicts,
    suspects,                       // 被砍掉的名字（「基」）：不算票，但要让人看见
    ocrOnly,                        // true = 这一轮靠 OCR 就够，一次模型都没调
    ocrRead: ocrSlots.length,
    ocrTotal: keys.length,
    ocrConflicts,                   // OCR 与模型读法不一致的格子（审计用）
    why: "ok",
  };
}
