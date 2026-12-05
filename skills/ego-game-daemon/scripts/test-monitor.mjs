// test-monitor.mjs —— HUD 进度读取（等级经验条 / 花瓣卡组）的回归测试。
//
// 全合成：自己画 HUD 帧，不依赖任何截图文件，所以能进 CI。
// 覆盖两类最容易退化的性质：
//   ① 经验条**比例**读得准（0% / 50% / 100%），且不会把"名字条"误认成经验条；
//   ② 卡组**只在真的换了卡**时才报变化 —— 抖动、文字抗锯齿、冷却暗罩都不能触发。
//
// 用法： node test-monitor.mjs
import { readFileSync } from "node:fs";
const __SKILLS_SELF = decodeURIComponent(new URL("../..", import.meta.url).pathname.replace(/\/$/, ""));   // 技能目录：相对自身定位，不再拼 ~/.workbuddy/skills
const S = __SKILLS_SELF;
const pixels = await import(S + "/ego-browser-core/scripts/pixels.mjs");
const mon = await import(`${S}/ego-game-daemon/scripts/monitor.mjs`);

let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}  ${extra}`); }
};
const near = (a, b, tol) => Math.abs(a - b) <= tol;

// ---------------------------------------------------------------- 画布

function makeImg(W, H, bg = [128, 128, 128]) {
  const data = Buffer.alloc(W * H * 3);
  for (let i = 0; i < W * H; i++) {
    data[i * 3] = bg[0]; data[i * 3 + 1] = bg[1]; data[i * 3 + 2] = bg[2];
  }
  // ⚠️ 必须给 bpp —— pixels.rgbAt 是按 `(y*width+x)*bpp` 取字节的，缺了它会取到 undefined，
  //    整个画面在读取器眼里全是"无色"，症状是"什么都读不到"。
  return { width: W, height: H, bpp: 3, data };
}
const px = (img, x, y, c) => {
  if (x < 0 || y < 0 || x >= img.width || y >= img.height) return;
  const o = (y * img.width + x) * 3;
  img.data[o] = c[0]; img.data[o + 1] = c[1]; img.data[o + 2] = c[2];
};
const rect = (img, x0, y0, x1, y1, c) => {
  for (let y = Math.round(y0); y <= Math.round(y1); y++) {
    for (let x = Math.round(x0); x <= Math.round(x1); x++) px(img, x, y, c);
  }
};
const disc = (img, cx, cy, r, c) => {
  for (let y = Math.round(cy - r); y <= Math.round(cy + r); y++) {
    for (let x = Math.round(cx - r); x <= Math.round(cx + r); x++) {
      if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) px(img, x, y, c);
    }
  }
};
/** 缩放整个矩形区域（模拟冷却暗罩：整格 RGB 乘一个系数）。 */
const dim = (img, x0, y0, x1, y1, k) => {
  for (let y = Math.round(y0); y <= Math.round(y1); y++) {
    for (let x = Math.round(x0); x <= Math.round(x1); x++) {
      const o = (y * img.width + x) * 3;
      if (o < 0 || o + 2 >= img.data.length) continue;
      img.data[o] = Math.min(255, Math.round(img.data[o] * k));
      img.data[o + 1] = Math.min(255, Math.round(img.data[o + 1] * k));
      img.data[o + 2] = Math.min(255, Math.round(img.data[o + 2] * k));
    }
  }
};

// 和 monitor.mjs 里同一套比例（真机 1910×842 实测）
const XP = { x0: 114 / 1910, x1: 278 / 1910, y0: 130 / 842, y1: 148 / 842 };
const PLATE = { x0: 40 / 1910, x1: 295 / 1910, y0: 78 / 842, y1: 127 / 842 };
// ⚠️⚠️ 这里**不许抄一份几何常数**（真机踩过：抄出来的那份和 monitor 里的错开一格，
//     于是"测试全绿、线上整排读错"）。现算：拿一张空帧问 monitor 要它当前用的那套几何
//     （默认就是兜底那套），画场景和断言都用**同一份**，两者就不可能对不上。
//     monitor 的几何将来改成 8+8 / 12+12，这里自动跟着走，测试不会静默过期。
const ROWS = mon.deckGeometry(makeImg(8, 8), { staticOnly: true }).rows;
const N_SLOTS = ROWS.reduce((s, r) => s + r.count, 0);   // 随解锁变（现在 7+7=14）
const PER_ROW = ROWS[0].count;                            // 7
const BG_GREEN = [128, 208, 96];

function drawNamePlate(img) {
  const { width: W, height: H } = img;
  const x0 = PLATE.x0 * W, x1 = PLATE.x1 * W, y0 = PLATE.y0 * H, y1 = PLATE.y1 * H;
  rect(img, x0, y0, x1, y1, [16, 16, 16]);                 // 黑描边
  rect(img, x0 + 4, y0 + 4, x1 - 4, y1 - 4, [128, 192, 64]); // 亮绿底
  rect(img, x0 + 20, y0 + 10, x1 - 60, y0 + 26, [224, 224, 224]); // 白名字
}

function drawXp(img, ratio) {
  const { width: W, height: H } = img;
  const x0 = XP.x0 * W, x1 = XP.x1 * W, y0 = XP.y0 * H, y1 = XP.y1 * H;
  rect(img, x0, y0, x1, y1, [16, 16, 16]);
  const ix0 = x0 + 3, ix1 = x1 - 3, iy0 = y0 + 3, iy1 = y1 - 3;
  rect(img, ix0, iy0, ix1, iy1, [16, 16, 16]);             // 空槽
  rect(img, ix0, iy0, ix0 + (ix1 - ix0) * ratio, iy1, [224, 208, 96]); // 黄填充
  // 等级文字：只占条高的一小部分（真机也是这样），否则整列都不算填充，比例会系统偏小
  const mid = (ix0 + ix1) / 2;
  rect(img, mid - 15, iy0 + (iy1 - iy0) * 0.2, mid + 15, iy0 + (iy1 - iy0) * 0.8, [224, 224, 224]);
}

const ICONS = {
  w: [238, 238, 238],      // 基本：白圆
  h7s1: [226, 150, 190],   // 玫瑰：粉／洋红
  h1s3: [247, 215, 70],    // 玉米：黄
  h2s2: [175, 220, 150],   // 豌豆：浅绿（比底色更浅、更不饱和）
};

/** 画两排共 N_SLOTS 个槽位。classes 是长度 N_SLOTS 的数组（行优先：上排 6 + 下排 6）。 */
function drawDeck(img, classes, opts = {}) {
  const { width: W, height: H } = img;
  const BG = opts.bg || BG_GREEN;      // 底色可换：稀有度不同，底色就不同（见"暗彩底色"一节）
  const boxes = [];
  let k = 0;
  for (let r = 0; r < ROWS.length; r++) {
    const g = ROWS[r];
    const size = Math.max(8, Math.round(g.size * W));
    const cy = Math.round(g.y * H);
    for (let i = 0; i < g.count; i++) {
      const cx = Math.round(g.x0 * W + i * g.pitch * W);
      const hx = Math.floor(size / 2) + 2;                 // 底色画大一点，保证取样框整个落在底色里
      const x0 = cx - hx, x1 = cx + hx, y0 = cy - hx, y1 = cy + hx;
      const cls = classes[k++] || "w";
      const jit = opts.jitter ? Math.round((Math.random() - 0.5) * 2) : 0;
      rect(img, x0, y0, x1, y1, BG);
      // 图标画在"图标带"里（上 10%~62%），下面再画一条白色卡片名字，
      // 用来验证"名字文字不会把图标类别冲掉"
      const iy = y0 + (y1 - y0) * 0.36 + jit;
      if (cls === "w") disc(img, cx, iy, size * 0.28, ICONS.w);
      else if (cls === "h7s1") disc(img, cx, iy, size * 0.3, ICONS.h7s1);
      else if (cls === "h1s3") disc(img, cx, iy, size * 0.3, ICONS.h1s3);
      else if (cls === "h2s2") disc(img, cx, iy, size * 0.32, ICONS.h2s2);
      rect(img, cx - size * 0.3, y0 + (y1 - y0) * 0.72, cx + size * 0.3, y0 + (y1 - y0) * 0.88, [238, 238, 238]);
      boxes.push([x0, y0, x1, y1]);
    }
  }
  return boxes;
}

// 格数跟着 ROWS 现算（行优先），别在这里写死 —— 见上面 ROWS 的那条注释。
const DECK_A = Array.from({ length: N_SLOTS }, (_, i) =>
  ["w", "w", "w", "w", "h7s1", "h2s2", "h2s2", "h1s3", "h2s2", "h2s2", "w", "w"][i % 12]);

function scene(W, H, { ratio = 0.5, deck = DECK_A, jitter = false, bg = null } = {}) {
  const img = makeImg(W, H);
  drawNamePlate(img);
  drawXp(img, ratio);
  drawDeck(img, deck, { jitter, bg });
  return img;
}

console.log("== 经验条：比例读数 ==");
for (const [W, H] of [[1910, 842], [1280, 720]]) {
  for (const want of [0, 0.25, 0.5, 0.75, 1]) {
    const r = mon.readXp(scene(W, H, { ratio: want }));
    ok(r.ok && near(r.ratio, want, 0.06), `${W}x${H} 填充 ${want} → ${r.ok ? r.ratio.toFixed(3) : r.why}`, JSON.stringify(r.barBox));
  }
}

console.log("== 经验条：不该误认名字条 ==");
{
  const img = makeImg(1910, 842);
  drawNamePlate(img);                     // 只有名字条，没有经验条
  const r = mon.readXp(img);
  ok(!r.ok, `只有名字条时应当读不到经验条（实际 ${r.ok ? r.barBox : r.why}）`);
}

console.log("== 卡组：槽位识别 ==");
for (const [W, H] of [[1910, 842], [1280, 720]]) {
  const deck = mon.readDeck(scene(W, H));
  ok(deck.ok, `${W}x${H} ${N_SLOTS} 格全部读到（valid=${deck.valid}）`);
  const bad = deck.slots.filter((s) => s.rarity !== "普通");
  ok(bad.length === 0, `${W}x${H} 底色稀有度都是普通`, JSON.stringify(bad.map((s) => [s.i, s.rarity])));
  // 不写死具体编码（覆盖度那一位本来就随图标大小变），只断言**等价关系**：
  // 画得一样的卡 → 编码一样；画得不一样的卡 → 编码不一样。这才是"能区分花瓣"这条性质。
  const byDrawn = new Map();
  let same = true, distinct = true;
  for (let i = 0; i < N_SLOTS; i++) {
    const drawn = DECK_A[i], code = deck.slots[i].hash;
    if (!byDrawn.has(drawn)) byDrawn.set(drawn, code);
    else if (byDrawn.get(drawn) !== code) same = false;
  }
  const codes = [...byDrawn.values()];
  distinct = new Set(codes).size === codes.length;
  if (!same) console.log("   [DBG]", W + "x" + H, deck.slots.map((s, i) => [i, DECK_A[i], s.hash, s.box].join("/")).join("  "));
  ok(same, `${W}x${H} 同一种卡编码一致`, JSON.stringify([...byDrawn.entries()]));
  ok(distinct, `${W}x${H} 四种卡彼此可区分`, JSON.stringify([...byDrawn.entries()]));
}

// ---------------------------------------------------------------- 暗彩底色（2026-09-22 真 bug 回归）
//
// 事故：线上连续 **6 轮** `hud_deck` / `petal_names` **一次都没触发**，面板上的卡槽卡片停在
// 几小时前的死数据。根因是 `slotBg` 原来用"**够亮**"当底色判据（`lum >= 120`），而
// florr 的**紫/蓝系稀有度底色本来就暗**（史诗紫 #6020b0 lum 68、稀有蓝 #4050c0 lum 88）
// → 整类被滤掉 → 真帧上 `valid` 只有 3/10 → `deckTracker` 的 `ready`（要求 `unstable === 0`）
// 永远不成立 → `first` 永不触发 → 整套卡槽监控**压根不启动**。
//
// 这一节把三件事钉死：① 暗彩底色必须读到；② 近黑/灰/白仍然不许当底色；③ 立基线的路径真的走得通。
console.log("== 卡组：暗彩底色必须读到（2026-09-22 回归）==");
{
  // ⚠️ 改版后全是**名字**而非色号：RARITY_TABLE 现 8 档全覆盖，旧代码"整类读不到"的紫/蓝
  // 现在能正确读出名字；黄/黄绿读成「罕见」（用户 2026-09-22 纠正："黄色的是罕见"）。
  const RARITY_BGS = [
    { name: "史诗紫", bg: [96, 32, 176], lum: 68, want: "史诗" },
    { name: "稀有蓝", bg: [64, 80, 192], lum: 88, want: "稀有" },
    { name: "罕见黄", bg: [208, 208, 96], lum: 197, want: "罕见" },   // 旧代码会把黄学成"普通"
    { name: "普通绿", bg: [128, 208, 96], lum: 163, want: "普通" },
  ];
  for (const { name, bg, lum, want } of RARITY_BGS) {
    const hex = `#${bg.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
    const deck = mon.readDeck(scene(1910, 842, { bg }));
    ok(deck.valid === N_SLOTS, `${name} ${hex}（lum ${lum}）→ ${N_SLOTS} 格全读到（valid=${deck.valid}）`);
    const wrong = deck.slots.filter((s) => s.rarity !== want).map((s) => [s.i, s.rarity]);
    ok(wrong.length === 0, `${name} 底色稀有度都读成 ${want}`, JSON.stringify(wrong));
  }

  // 反向：这些东西**不是**底色，读到它们当底色就会把缝隙/图标/名字误当稀有度
  for (const { name, bg, why } of [
    { name: "近黑缝隙", bg: [32, 48, 48], why: "lum 43 < 45" },
    { name: "中性灰", bg: [108, 108, 108], why: "饱和度 0" },
    { name: "近白图标", bg: [238, 238, 238], why: "近白且饱和度 0" },
  ]) {
    const deck = mon.readDeck(scene(1910, 842, { bg }));
    ok(!deck.ok, `${name}（${why}）不该被当底色（valid=${deck.valid}）`);
  }

  // 端到端：真机帧上"基线能立起来"。这是事故的直接症状 —— 旧判据下 first 永远是 false。
  const fsa = await import("node:fs");
  const real = `${S}/ego-game-daemon/fixtures/pages/ingame-mislabel-menu-real.png`;
  if (fsa.existsSync(real)) {
    const img = pixels.decodePng(fsa.readFileSync(real));
    const deck = mon.readDeck(img);
    ok(deck.valid >= 9, `真机帧（紫/蓝卡占多数）valid ≥ 9（实际 ${deck.valid}；修复前是 3）`);
    const readable = deck.slots.filter((s) => s.ok).length;
    ok(readable >= 9, `真机帧可读格子 ≥ 9（实际 ${readable}）`);
    // 同一帧连推 5 次 → 必须恰好立起一次基线（不再"永远不启动"）
    const trk = mon.deckTracker();
    let firsts = 0, changes = 0;
    for (let f = 0; f < 5; f++) {
      const st = trk.push(mon.readDeck(img));
      if (st.first) firsts++;
      if (st.changed) changes++;
    }
    ok(firsts === 1, `真机帧连推 5 次 → 恰好立 1 次基线（实际 ${firsts}；修复前是 0）`);
    ok(changes === 0, `真机帧同一卡组 → 0 次假换卡（实际 ${changes}）`);
  } else console.log("  - 跳过：真机局内夹具不存在");
}

// ---------------------------------------------------------------- 12 格卡组（2026-09-22 真 bug 回归）
//
// 事故：玩家反馈「AI 明显没有注意到多出来的一个槽」。查下来是真的 ——
// florr **会随等级解锁加槽**（16 级时两排各 +1，10 → 12），而 `DECK_ROWS` 写死每排 5 格，
// 于是新解锁的第 6 格（上下排各一）**从来没被读过**：不进 readDeck、不进卡组签名、
// 不进 nameDeck 给模型画的框、也不在 loadout 的优化范围里 —— 那两张卡等于白带。
// 历史帧能佐证"是新解锁的"：老帧上第 6 格位置读到的是草地（64,144,80），只有最近这批读到 128,208,96。
// ---------------------------------------------------------------- 稀有度色表（2026-09-22 修正：用户"黄色的是罕见"）
//
// 事故：曾经 RARITY_TABLE 只写了「普通=绿」一组，其余全靠模型顺手回报的
// 底色→稀有度映射落进 hud-colors.json。结果模型把黄/蓝/紫**全部学成了"普通"**
// （实测 16 条学习记录里只有绿色对），整个稀有度识别瘫痪。
// 修法：① 补全 8 档权威配色（florr.io 官方：普通绿/罕见黄/稀有蓝/史诗紫/传说红/
//   神话青/究极粉/超极荧光绿，中英文 wiki 一致）；② rarityOf 先查权威表、命中即返，
//   learned 表只补充未覆盖色，即使被污染也污染不到权威结论。
console.log("== 卡组：稀有度色表 8 档权威映射（2026-09-22 修正）==");
{
  // [稀有度名, 一个代表底色] —— 覆盖 8 档，每档挑 RARITY_TABLE 里的一个参考点
  const TABLE = [
    ["普通", [128, 208, 96]], ["罕见", [208, 208, 96]], ["稀有", [64, 80, 192]],
    ["史诗", [96, 32, 176]], ["传说", [224, 32, 32]], ["神话", [32, 192, 192]],
    ["究极", [224, 96, 160]], ["超极", [64, 224, 64]],
  ];
  for (const [name, bg] of TABLE) {
    const deck = mon.readDeck(scene(1910, 842, { bg }));
    ok(deck.slots.length === N_SLOTS && deck.slots.every((s) => s.rarity === name),
      `${name} 色 ${JSON.stringify(bg)} → 全部读成「${name}」`);
  }

  // ⚠️ 用户原话："黄色的是罕见"。黄/黄绿/暗黄绿系列都必须是「罕见」，绝不能读成「普通」。
  for (const y of [[208, 208, 96], [224, 208, 96], [160, 160, 80], [208, 208, 112]]) {
    const deck = mon.readDeck(scene(1910, 842, { bg: y }));
    ok(deck.slots.every((s) => s.rarity === "罕见"),
      `黄色系 ${JSON.stringify(y)} → 「罕见」（用户纠正：黄≠普通）`);
  }

  // 蓝/紫同理必须读成稀有/史诗，不能因为"暗"就被滤成普通或读不出
  for (const [name, bg] of [["稀有", [64, 80, 192]], ["稀有", [80, 80, 192]], ["稀有", [48, 64, 144]], ["稀有", [64, 64, 160]], ["史诗", [96, 32, 176]], ["史诗", [112, 32, 192]]]) {
    const deck = mon.readDeck(scene(1910, 842, { bg }));
    ok(deck.slots.every((s) => s.rarity === name), `${name} 暗彩 ${JSON.stringify(bg)} → 「${name}」（不被亮度误杀）`);
  }

  // learned 表被污染（黄/蓝/紫全学成"普通"）也**不能**覆盖权威结论 —— 这是上次瘫痪的根因
  const poisoned = { "#d0d060": "普通", "#4050c0": "普通", "#6020b0": "普通" };
  for (const [name, bg] of [["罕见", [208, 208, 96]], ["稀有", [64, 80, 192]], ["史诗", [96, 32, 176]]]) {
    const deck = mon.readDeck(scene(1910, 842, { bg }));
    ok(deck.slots.every((s) => s.rarity === name),
      `污染进不来 → 仍读「${name}」（「色号→稀有度」字典已删；想污染只能走锚点，而锚点有闸）`);
  }
  // 权威表没列的颜色：**宁可读不到，也不让 learned 猜**。
  // ⚠️ 这条断在 2026-09-25 被**反过来**过：原来测的是"权威表没覆盖但 learned 有正确名
  //    → 采信 learned"，当时用的是 [171,205,239]→#a0c0e0。杂色过滤上线后这条路走不通了
  //    —— slotBg 只挑权威表认得的簇，rarityOf 拿到的必然是表内色，learned 兜底自然不触发。
  //    这不是退化而是**有意的取舍**：learned 表自己就是污染源（实测把同一个 #409050
  //    先后学成普通/罕见/神话三档），而稀有度是 florr 固定配色的**枚举量**，靠"猜"补不出来。
  //    所以这里改成钉住新行为：不猜，如实报"读不到"。
  const unk = mon.readDeck(scene(1910, 842, { bg: [171, 100, 60] }));
  ok(unk.slots.every((s) => s.rarity === "?" && !s.ok),
    `权威表没覆盖的颜色 → 如实报「读不到」，不让 learned 猜`);

  // ---- 杂色过滤（2026-09-25）----
  // `slotBg` 挑的是"占比最大的有颜色的簇"，但**不一定是稀有度底色**。真机踩到两类冒牌货：
  //   草地背景 #409050=(64,144,80) sat=80（卡片没画出来时它占主导）
  //   卡片图标色 #503020=(80,48,32) sat=48（图标比底色面积大时它占主导）
  // 它们谁也不认得 → 落到被模型污染的 learned 表 → 同一个 #409050 被学成普通/罕见/神话三档。
  for (const [label, bg] of [["草地背景", [64, 144, 80]], ["图标棕", [80, 48, 32]]]) {
    const d = mon.readDeck(scene(1910, 842, { bg }));
    const got = d.slots.map((s) => `${s.row}:${s.i} ok=${s.ok} bg=${s.bg} junk=${s.junk} rar=${s.rarity}`);
    const bad = got.filter((g) => !/ok=false bg=null junk=true/.test(g));
    ok(bad.length === 0,
      `杂色「${label}」不再当底色用（bg=null，且 junk 标出来供排查）`,
      bad.length ? `异常格: ${bad.slice(0, 3).join(" | ")}` : `${d.slots.length} 格全对`);
    // 🔴 顺带钉住：杂色必须如实报「?」。以前这里钉的是"learned 表不能给它翻案"，
  //    2026-09-27 那条字典整个删掉了 —— 现在压根没有能翻案的地方。
    const wrong = d.slots.filter((s) => s.rarity !== "?").map((s) => `${s.row}:${s.i}=${s.rarity}`);
    ok(wrong.length === 0,
      `杂色「${label}」如实报「?」，没有任何字典能给它翻案`,
      wrong.length ? `被翻案: ${wrong.slice(0, 3).join(" ")}` : "全部保持 ?");
  }
  // 🔴🔴 反向钉住"两条缺一不可"：深紫 (64,32,112) 是**合法的史诗暗变体**，sat 只有 80
  //     —— 低于 JUNK_SAT_MIN(90)，但它在权威表里，所以必须保留。
  //     这条防的是后人"顺手把杂色过滤简化成 sat >= 90 就行"，那会静默干掉一批暗色卡。
  const darkEpic = mon.readDeck(scene(1910, 842, { bg: [64, 32, 112] }));
  ok(darkEpic.slots.every((s) => s.ok && s.rarity === "史诗"),
    "深紫 (64,32,112) sat=80 但**在权威表里** → 仍是史诗（不被杂色过滤误杀）");
  ok(mon.isJunkBg([64, 32, 112]) === false && mon.isJunkBg([64, 144, 80]) === true,
    "isJunkBg：权威表认得的一律不算杂色（与 sat 无关）");
}

//
// 🔴🔴 2026-10-01 天赋刷新改版后，这一节的**主角换了**：
//    `deck-12slot-2026-09-22.png` 是**天赋刷新前的 7+7 帧**（老位置 716/784.5），
//    用新几何（795.5/841.5）读它必然整排左偏一格 → "哪格是什么稀有度"这类**位置敏感断言
//    在旧帧上永远读不出新 UI 的答案**（正是 2026-09-24 那次"靠错位碰对"的老路）。
//    所以：位置敏感的三条护移送交给下面「当前 UI 真机帧」那一节（用今日的新帧），
//    这里只留"旧帧仍能读出东西"这条下限。谁拿旧夹具反推新 UI，谁就是在重犯那次错。
console.log(`== 卡组：旧夹具（7+7，2026-09-22）仍能读出东西（下限，别再按旧位置断言）==`);
{
  const fsa = await import("node:fs");
  // ⚠️ 别放进 fixtures/hud/ —— 那个目录被 test-daemon 的"HUD 条占比"一节**按目录**扫，
  //    一张局内帧混进去就会把"无 HUD 帧"的簇顶高、把阈值那条断言打红（刚踩过）。
  const real = `${S}/ego-game-daemon/fixtures/deck/deck-12slot-2026-09-22.png`;
  if (fsa.existsSync(real)) {
    const img = pixels.decodePng(fsa.readFileSync(real));
    const deck = mon.readDeck(img);
    ok(deck.slots.length > 0, `旧夹具（老布局）仍能读出 ${deck.slots.length} 格（不是 0，几何没炸）`);
    ok(deck.valid >= deck.slots.length, `旧夹具读到的 ${deck.slots.length} 格都有底色（valid=${deck.valid}）`);
  } else console.log("  - 跳过：真机卡组夹具不存在");
}

// ★★★ 当前 UI（2×5，2026-10-01 天赋刷新后）的位置敏感护移 —— 位置断言必须长在**新帧**上 ★★★
//
// 为什么必须换帧：卡组整排的位置会随 UI 改版整体平移（2026-09-24 平移过一次，2026-10-01 又
// 平移了一个 pitch）。位置敏感断言写在旧帧上 = 写的是"旧 UI 的答案"，新 UI 一改它照样绿
// （或反过来因为错位而永久红）。断言必须落在"这张帧就是当前 UI"上，才拦得住 x0 漂移。
console.log("== 卡组：当前 UI（2×5）真机帧，整排 10 格必须全读到 ==");
{
  const fsa = await import("node:fs");
  const lives = [0, 1, 2]
    .map((k) => `${S}/ego-game-daemon/fixtures/deck/deck-live-${k}.png`)
    .filter((p) => fsa.existsSync(p));
  if (lives.length < 2) console.log("  - 跳过：当前 UI 的真机夹具不足 2 张");
  else {
    ok(lives.length >= 2, `当前 UI 的真机夹具齐了 ${lives.length} 张（位置断言只认新帧）`);
    const seen = [];
    for (const p of lives) {
      const img = pixels.decodePng(fsa.readFileSync(p));
      const deck = mon.readDeck(img);
      const name = p.split("/").pop();
      seen.push(`${name}:${deck.valid}/${deck.slots.length}`);
      ok(deck.slots.length === N_SLOTS, `${name} 读出 ${N_SLOTS} 格（实际 ${deck.slots.length}）`);
      ok(deck.valid === N_SLOTS, `${name} ${N_SLOTS} 格全读到底色（valid=${deck.valid}，geoWhy=${deck.geoWhy}）`,
        "valid 掉到 8/10 就是 x0 又漂了（首格压草地、其余读到左邻格）");
      // ★ 用户 2026-09-24 / 2026-10-01 两次点名的那一条：**最左那格必须真的在 #0 框里**。
      //   几何错一位时它压根不在任何框里（症状是 valid 掉、i0 读到隔壁格的颜色）。
      const bad = deck.slots.filter((s) => !s.ok || s.rarity === "?");
      ok(bad.length === 0, `${name} 每一格都认得出稀有度（读不出的：${bad.map((s) => `r${s.row}i${s.i}`).join(",") || "无"}）`);
      // 认卡标注图必须把 10 个格子**都**框进去（少一个框 → 模型看到"半格"，整排读错一位）
      const boxes = mon.slotBoxes(img);
      ok(boxes.length === N_SLOTS, `${name} slotBoxes 给出 ${N_SLOTS} 个框（实际 ${boxes.length}）`);
    }
    // 跨帧一致：同一套几何在三张真帧上给出同样的格数（否则是"探测在抖"）
    ok(new Set(seen.map((s) => s.split("/")[1])).size === 1,
      `三张帧格数一致（${seen.join(" ")}）`);
  }
}

console.log("== 卡组：多帧投票应当零误报 ==");
{
  const trk = mon.deckTracker();
  let changes = 0;
  for (let f = 0; f < 14; f++) {
    const st = trk.push(mon.readDeck(scene(1910, 842, { jitter: f > 3 })));
    if (st.changed) changes++;
  }
  ok(changes === 0, `同卡组 + 抖动 14 帧 → 0 次变化（实际 ${changes}）`);
}
{
  // 冷却暗罩：第 5 格（下排第 1 格）连续 3 帧被压暗
  const trk = mon.deckTracker();
  let changes = 0;
  for (let f = 0; f < 14; f++) {
    const img = scene(1910, 842, { jitter: true });
    if (f >= 6 && f <= 8) {
      const g = ROWS[1];
      const size = Math.round(g.size * 1910);
      const cx = Math.round(g.x0 * 1910), cy = Math.round(g.y * 842);
      dim(img, cx - size / 2 - 1, cy - size / 2 - 1, cx + size / 2 + 1, cy + size / 2 + 1, 0.63);
    }
    const st = trk.push(mon.readDeck(img));
    if (st.changed) changes++;
  }
  ok(changes === 0, `中间 3 帧叠冷却暗罩 → 0 次变化（实际 ${changes}）`);
}

console.log("== 卡组：真换卡必须报出来（且只报一次）==");
{
  const trk = mon.deckTracker();
  const hits = [];
  for (let f = 0; f < 20; f++) {
    const deck = f < 8 ? DECK_A : DECK_A.map((c, i) => (i === 3 ? "h7s1" : c));
    const st = trk.push(mon.readDeck(scene(1910, 842, { deck })));
    if (st.changed) hits.push({ f, diff: st.from.split("|").map((x, i) => (x === st.to.split("|")[i] ? null : i)).filter((x) => x !== null) });
  }
  ok(hits.length === 1, `换掉第 4 格 → 恰好 1 次变化（实际 ${hits.length}）`, JSON.stringify(hits));
  ok(hits[0]?.diff?.join(",") === "3", `变化的正是第 3 格（实际 ${JSON.stringify(hits[0]?.diff)}）`);
}

console.log("== 卡组：稀有度升级必须报出来 ==");
{
  // 把第 1 格的底色从"普通绿"换成紫色（同样的图标、同样的位置）
  const trk = mon.deckTracker();
  let changes = 0, rarity = null;
  for (let f = 0; f < 20; f++) {
    const img = scene(1910, 842);
    if (f >= 8) {
      const g = ROWS[0];
      const size = Math.round(g.size * 1910), cx = Math.round(g.x0 * 1910), cy = Math.round(g.y * 842);
      // ⚠️ 这里原本用的是 [180,60,220]（亮紫），2026-09-25 改成权威表里的史诗紫 [96,32,176]：
      //    杂色过滤上线后，不在权威配色表里的颜色一律不当底色（详见 isJunkBg 的注释），
      //    于是那格会被判"读不到"、变化也就报不出来了 —— 但那不是回归，是夹具用了
      //    **真机上不存在的颜色**（实测 455 个真底色全部能命中权威表，不存在"表里没有的真紫"）。
      rect(img, cx - size / 2, cy - size / 2, cx + size / 2, cy + size / 2, [96, 32, 176]);
      disc(img, cx, cy - size * 0.14, size * 0.28, ICONS.w);
    }
    const st = trk.push(mon.readDeck(img));
    if (st.changed) { changes++; rarity = st.to.split("|")[0].split(":")[0]; }
  }
  // 底色一变，"哪些像素算图标"也跟着变，所以可能同时报"稀有度变"和"图标编码变"两条。
  // 这里只要求：确实报了，而且新的稀有度不再是原来的绿色色号。
  ok(changes >= 1, `底色改变被报出来（实际 ${changes} 次）`);
  ok(rarity && rarity !== "普通", `稀有度变成新色号（实际 ${rarity}）`);
}

console.log(`== 认卡标注：算出来的 ${N_SLOTS} 个框位置必须对得上 ==`);
{
  const img = scene(1910, 842);
  const boxes = mon.slotBoxes(img);
  ok(boxes.length === N_SLOTS, `刚好 ${N_SLOTS} 个框（实际 ${boxes.length}）`);
  ok(boxes.every((b, k) => b.row === Math.floor(k / PER_ROW) && b.i === k % PER_ROW), `顺序是 row0 i0..${PER_ROW - 1} → row1 i0..${PER_ROW - 1}`);

  // 每个框的中心必须等于 readDeck 用的那个槽位中心（**同一套几何**推出来的）。
  // ⚠️ 2026-10-01：这里原来用的是本文件开头那份 `ROWS`（静态常量），而 `slotBoxes` 走的是
  //    `deckGeometry` —— 探测层的几何（x0/size 由像素现算）和静态常量不是一回事
  //    （实测偏差 7px、边长差 1px → 10 个框全部判红，其实是测试自己比错了对象）。
  //    改成拿**这一帧真正生效的那套几何**（readDeck / slotBoxes 用的就是它）。
  const ROWS_USED = mon.deckGeometry(img).rows;
  let worst = 0, sizeBad = 0;
  boxes.forEach((b, k) => {
    const g = ROWS_USED[b.row];
    const cx = Math.round(g.x0 * 1910 + b.i * g.pitch * 1910);
    const cy = Math.round(g.y * 842);
    worst = Math.max(worst, Math.abs((b.x0 + b.x1) / 2 - cx), Math.abs((b.y0 + b.y1) / 2 - cy));
    // readDeck 的取法是 hx = floor(size/2)，所以跨度是 2*floor(size/2)+1（偶数尺寸时会比 size 大一格）
    const want = 2 * Math.floor(Math.max(8, Math.round(g.size * 1910)) / 2) + 1;
    if (b.x1 - b.x0 + 1 !== want || b.y1 - b.y0 + 1 !== want) sizeBad++;
  });
  ok(worst <= 1, `${N_SLOTS} 个框的中心都和槽位中心对齐（最大偏差 ${worst}px）`);
  ok(sizeBad === 0, `${N_SLOTS} 个框的边长都和槽位等大（不符 ${sizeBad} 个）`);
}

console.log(`== 认卡外接框：${N_SLOTS} 个格子必须一个都不被切掉 ==`);
{
  // 真机踩过：外接框左边界只按下排算，把一个上排格子切掉大半个，
  // 模型看到"半格 + 4 个整格"就把整排读错一位（玫瑰报到隔壁格）。
  for (const [W, H] of [[1910, 842], [1280, 720]]) {
    const img = scene(W, H);
    const [bx0, by0, bx1, by1] = mon.deckBox(img);
    const out = mon.slotBoxes(img).filter((b) => b.x0 < bx0 || b.y0 < by0 || b.x1 > bx1 - 1 || b.y1 > by1 - 1);
    ok(out.length === 0, `${W}×${H}：${N_SLOTS} 格全在框内（越界 ${out.length} 格）`,
      out.map((b) => `r${b.row}i${b.i}[${b.x0},${b.y0},${b.x1},${b.y1}]`).join(" "));
  }
}

console.log("== 认卡标注：框真的画上去了，而且两排颜色不同 ==");
{
  const img = scene(1910, 842);
  const box = mon.deckBox(img);
  const ann = mon.annotateDeck(img, box, 2);
  ok(ann.width === (box[2] - box[0]) * 2 && ann.height === (box[3] - box[1]) * 2,
    `标注图尺寸 = 裁剪区 ×2（${ann.width}×${ann.height}）`);

  const [bx, by] = box;
  const at = (x, y) => { const o = (y * ann.width + x) * 3; return [ann.data[o], ann.data[o + 1], ann.data[o + 2]]; };
  const same = (c, w) => c[0] === w[0] && c[1] === w[1] && c[2] === w[2];
  const boxes = mon.slotBoxes(img);
  let drawnMagenta = 0, drawnCyan = 0, missed = 0;
  for (const b of boxes) {
    // 取框的上边中点，应该在标注图里落成该排的颜色
    const x = Math.round((b.x0 + b.x1) / 2 - bx) * 2;
    const y = Math.round(b.y0 - by) * 2;
    const c = at(Math.min(ann.width - 1, Math.max(0, x)), Math.min(ann.height - 1, Math.max(0, y)));
    const want = mon.DECK_ROW_COLORS[b.row];
    if (same(c, want)) (b.row === 0 ? drawnMagenta++ : drawnCyan++);
    else missed++;
  }
  ok(drawnMagenta === PER_ROW && drawnCyan === PER_ROW,
    `上排 ${PER_ROW} 个品红框、下排 ${PER_ROW} 个青框都画到了（品红 ${drawnMagenta} / 青 ${drawnCyan}，没画上 ${missed}）`);
  // 框内不该被涂改：拿一个槽位中心的颜色跟原图比
  const mid = boxes[0];
  const cx = Math.round((mid.x0 + mid.x1) / 2 - bx) * 2, cy = Math.round((mid.y0 + mid.y1) / 2 - by) * 2;
  const orig = pixels.rgbAt(img, Math.round((mid.x0 + mid.x1) / 2), Math.round((mid.y0 + mid.y1) / 2));
  ok(same(at(Math.min(ann.width - 1, Math.max(0, cx - 40)), Math.min(ann.height - 1, Math.max(0, cy))), orig) ||
     !same(at(cx, cy), mon.DECK_ROW_COLORS[0]),
    "框只描边、没糊掉格子内容");
}

console.log("== 稀有度归属：像素学到过就听像素的，没学过才采信模型 ==");
{
  // 复现真机那次不一致：一套全普通的卡，模型偏偏把「玫瑰」那格说成「罕见」。
  // 底色（像素侧、多帧多数票）才是可信的，模型的单帧稀有度只能用来"第一次学"。
  const mk = (rarity, hash = "1w") => ({ row: 0, i: 0, bg: [128, 208, 96], rarity, hash, ok: true });
  const named = { ok: true, slots: [{ row: 0, i: 0, name: "玫瑰", rarity: "罕见" }] };

  const a = mon.slotNames({ slots: [mk("普通")] }, named)[0];
  ok(a.rarity === "普通", `底色学过 → 用像素的「普通」，不采信模型的「罕见」（实际 ${a.rarity}）`);
  ok(a.name === "玫瑰", `名字仍然来自模型（实际 ${a.name}）`);

  const b = mon.slotNames({ slots: [mk("?")] }, named)[0];
  ok(b.rarity === "罕见", `底色没学过（"?"）→ 采信模型的（实际 ${b.rarity}）`);

  // ⚠️ 关键边界：底色没见过时 rarityOf 返回的是**色号**，不能当稀有度写进面板
  const c = mon.slotNames({ slots: [mk("#c8b0e0")] }, named)[0];
  ok(c.rarity === "罕见", `底色没学过（回的是色号）→ 也不能把色号当稀有度（实际 ${c.rarity}）`);
  const d = mon.slotNames({ slots: [mk("#c8b0e0")] }, { ok: true, slots: [] })[0];
  ok(d.rarity === null, `底色没学过、模型也没给 → 记 null，不是色号（实际 ${d.rarity}）`);

  const e = mon.slotNames({ slots: [mk("普通")] }, { ok: true, slots: [] })[0];
  ok(e.name === null && e.rarity === "普通", "模型没给名字 → name=null，但稀有度仍由像素给出");

  ok(mon.isRarityName("普通") && !mon.isRarityName("#80d060") && !mon.isRarityName("?") && !mon.isRarityName(null),
    "isRarityName 认名字、不认色号/\"?\"/null");

  // ── 🔴 「色号 → 稀有度名」的字典已删除（2026-09-27）──
  //   它没有任何反对意见的来源：模型把黄/蓝/紫全学成"普通"、同一个 #409050 被学成三档，
  //   都是它干的。替代它的是 `colorvec` 的锚点（见 test-colorvec）。
  //   ⚠️ 这条断言是**防回潮**的：删掉的东西最容易被"顺手加回来"，而加回来就是静默污染。
  {
    const src = readFileSync(`${S}/ego-game-daemon/scripts/monitor.mjs`, "utf8");
    const dsrc = readFileSync(`${S}/ego-game-daemon/scripts/daemon.mjs`, "utf8");
    const hasNot = (re, m, s = src) => ok(!re.test(s), m);
    ok(mon.mergeColors === undefined && mon.loadColors === undefined && mon.colorPairs === undefined,
      "★ mergeColors / loadColors / colorPairs 三个导出**已不存在**");
    hasNot(/function mergeColors/, "monitor 里没有 mergeColors 了");
    hasNot(/function colorPairs/, "monitor 里没有 colorPairs 了");
    // ⚠️ 注释里**可以**再提 hud-colors.json（那是"为什么删掉"的历史，要留着），
    //    所以这里查的是**活的使用**：路径常量 + 三个函数调用，一个都不许还在。
    hasNot(/hudColorsPath/, "monitor 里没有 hud-colors.json 的路径常量了");
    hasNot(/hudColorsPath/, "daemon 里没有 hud-colors.json 的路径常量了（不再读写）", dsrc);
    hasNot(/loadColors\(|mergeColors\(|colorPairs\(/, "不再有任何一处调用那套字典函数");
    hasNot(/learned: hudColors/, "daemon 不再把 learned 传进 readDeck", dsrc);
    hasNot(/opts\.learned/, "readDeck 不再接受 learned 选项");
    // 判据必须还在：**删的是字典，不是稀有度判定**
    ok(mon.isJunkBg([64, 32, 112]) === false && mon.isJunkBg([64, 144, 80]) === true,
      "删的是字典不是判据：杂色过滤照旧有效");
  }
}

console.log("== 卡组：开机图标晚一步收敛，不能算成换卡 ==");
{
  // 复现真机现象（第 1 轮 / 第 3 轮各中一次）：
  //   稀有度 3 帧就全票 → ready，但图标要连续 2 帧一致才"粘住"，
  //   所以立基线这一帧向量里还挂着 `-`；过几帧图标补全，旧代码就白报一次换卡。
  // 这里直接喂手搓的 frame 给 tracker（不走像素），把时序精确摆出来。
  const ICON0 = ["1w", "1w", "1w", "1w", "1h7s1", "0w", "2h1s3", "0w", "0w", "1w"];
  const mkFrame = (iconsAllKnown) => ({
    slots: ICON0.map((h, k) => ({
      row: (k / 5) | 0, i: k % 5, ok: true, rarity: "普通",
      hash: (!iconsAllKnown && k < 3) ? null : h,     // 前几帧有 3 格图标读不到
    })),
  });
  const trk = mon.deckTracker();
  let changes = 0, firstVec = null, changeAt = -1, firstFrom = null;
  for (let f = 0; f < 26; f++) {
    const img = mkFrame(f >= 3);                       // 第 3 帧起图标才全读得到
    if (f >= 12) img.slots[3].hash = "h2s2";           // 第 12 帧起真的换掉第 4 格
    const st = trk.push(img);
    if (st.first) firstVec = st.vector;
    if (st.changed) { changes++; if (changeAt < 0) { changeAt = f; firstFrom = st.from; } }
  }
  ok(!!firstVec && firstVec.includes("-"),
    `确实复现了"基线带未知位"这个前提（${firstVec}）`);
  ok(changes === 1, `图标补全 + 真换卡一次 → 只报 1 次（实际 ${changes}）`);
  ok(changeAt >= 12, `报出来的是真换卡那一次（第 ${changeAt} 帧）`);
  ok(!!firstFrom && !firstFrom.includes("-"),
    `那一次的基线已经不含未知位（${firstFrom}）`);
}

// ---------------------------------------------------------------- 死亡结算页检测（detectDeathRespawn）
{
  console.log("\n=== 死亡结算页检测（detectDeathRespawn）===");
  const W = 1910, H = 842;
  const green = [70, 210, 90];                    // 亮饱和绿「继续」
  const gray = [125, 125, 125];                   // 中性灰「关闭」
  const buttonRow = (gx, gy, withGray) => {
    const img = makeImg(W, H, [50, 50, 60]);       // 暗色死亡遮罩背景
    const w = Math.round(0.16 * W), h = Math.round(0.04 * H);
    rect(img, gx - w / 2, gy - h / 2, gx + w / 2, gy + h / 2, green);   // 绿「继续」
    if (withGray) rect(img, gx - w / 2, gy + Math.round(0.045 * H), gx + w / 2, gy + Math.round(0.085 * H), gray);
    return img;
  };
  const posX = Math.round(0.5 * W), posY = Math.round(0.61 * H);
  const r1 = mon.detectDeathRespawn(buttonRow(posX, posY, true));
  ok(r1.found && near(r1.at[0], 0.5, 0.02) && near(r1.at[1], 0.61, 0.02),
    `绿「继续」+ 灰「关闭」配对 → 命中死亡页 (at=${JSON.stringify(r1.at)})`);
  ok(!mon.detectDeathRespawn(buttonRow(posX, posY, false)).found,
    "只有绿按钮、没有灰色「关闭」→ 不误判（避免游戏内绿色花瓣/怪物误触发）");
  ok(!mon.detectDeathRespawn(buttonRow(posX, Math.round(0.30 * H), true)).found,
    "按钮在错误高度（0.30 而非 0.61）→ 不命中");
  // 游戏内：一颗绿色花瓣（实心圆）在中下区，但没灰色「关闭」→ 不命中
  const ingame = makeImg(W, H, [95, 150, 70]);     // 草地背景
  disc(ingame, posX, posY, 40, green);
  ok(!mon.detectDeathRespawn(ingame).found, "游戏内绿色花瓣（无灰按钮）→ 不命中");
  // 真实截图（若存在）：死亡页命中、进行中页不命中 —— 锁定真机行为
  const fsa = await import("node:fs");
  const RR = (process.env.EGO_RUNS_DIR || (process.env.HOME || "") + "/.ego-game/runs") + "/florr.io/";
  const realD = `${RR}1789407872986-d7.png`, realI = `${RR}1789407974279-d8.png`;
  if (fsa.existsSync(realD)) {
    const rd = mon.detectDeathRespawn(pixels.decodePng(fsa.readFileSync(realD)));
    ok(rd.found && near(rd.at[1], 0.61, 0.02), `真实死亡截图 → 命中且按钮在 y≈0.61 (at=${JSON.stringify(rd.at)})`);
  } else console.log("  - 跳过：真实死亡截图不存在");
  if (fsa.existsSync(realI)) {
    const ri = mon.detectDeathRespawn(pixels.decodePng(fsa.readFileSync(realI)));
    ok(!ri.found, "真实进行中截图 → 不命中");
  } else console.log("  - 跳过：真实进行中截图不存在");
}

// ---------------------------------------------------------------- 标题页「开始」按钮检测（detectMenuStart）
//
// 为什么值得测：这一个是"整轮 0% 在局内"的直接元凶 —— 模型给的 startAt 会漂到 [0.6,0.4]，
// 而 correctPoint 的 90px 搜索窗够不着真按钮，于是连点空草地、反复整页 reload。
// 修法是"位置交给像素，不让模型猜"，所以这里要把**像素判据的边界**钉死：
//   正例：标题页「开始」必须命中，且中心落在按钮框内；
//   反例：死亡页那颗**同色**的绿「继续」必须不命中（实测 28/60 会被"只按颜色"的判据误命中）；
//         花瓣（圆/方）、稀疏点、位置出界、尺寸过小 —— 全都要挡住。
{
  console.log("\n=== 标题页「开始」按钮检测（detectMenuStart）===");
  const W = 1910, H = 842;
  const GRASS = [69, 154, 92];        // 草绿（真机实测）
  const BTN = [67, 156, 49];          // 标题页「开始」按钮绿（真机实测）—— 与草绿只在蓝通道分开
  const CONTINUE = [70, 210, 90];     // 死亡页「继续」亮绿
  // 真机实测的按钮几何（1910×842）：bbox [1004,429,1126,484] → 122×55，中心 (0.5576,0.5422)
  const MB = { x0: 1004, y0: 429, x1: 1126, y1: 484 };
  const menuFrame = (withBtn = true, box = MB, color = BTN) => {
    const img = makeImg(W, H, GRASS);
    if (withBtn) {
      rect(img, box.x0, box.y0, box.x1, box.y1, color);
      // 按钮里的白字「开始」+ 白色 ▶ —— 真机会把实心度从 1.0 挖到 ~0.82
      rect(img, box.x0 + 30, box.y0 + 20, box.x1 - 14, box.y1 - 20, [248, 248, 248]);
    }
    return img;
  };
  const r1 = mon.detectMenuStart(menuFrame());
  ok(r1.found, "合成标题页 → 命中");
  ok(r1.found && r1.at[0] > MB.x0 / W && r1.at[0] < MB.x1 / W
    && r1.at[1] > MB.y0 / H && r1.at[1] < MB.y1 / H,
    `命中点落在按钮框内 (at=${JSON.stringify(r1.at)}, 框 X[${(MB.x0 / W).toFixed(4)},${(MB.x1 / W).toFixed(4)}] Y[${(MB.y0 / H).toFixed(4)},${(MB.y1 / H).toFixed(4)}])`);
  ok(r1.found && r1.box.join(",") === [MB.x0, MB.y0, MB.x1, MB.y1].join(","),
    `bbox 与真机一致 (box=${JSON.stringify(r1.box)})`);
  ok(r1.source === "pixel-menu", `source 标成 pixel-menu（好让日志能区分是谁给的坐标）`);

  ok(!mon.detectMenuStart(menuFrame(false)).found, "标题页还没渲染出按钮（纯草地）→ 不命中");

  // ⚠️ 最重要的一条：死亡页那颗**同色**绿「继续」（bbox 913,492,996,537 → 84×46）必须挡住。
  //    唯一可靠的区分是**宽度**：它 84px < 105px(0.055W)，而「开始」122px > 105px。
  ok(!mon.detectMenuStart(menuFrame(true, { x0: 913, y0: 492, x1: 996, y1: 537 }, CONTINUE)).found,
    "死亡页绿「继续」（同色但更窄 84px）→ 不命中（靠 0.055W 宽度下限挡住）");
  // 反过来：把「开始」缩到死亡按钮的宽度，也应当被挡住 —— 证明这条判据真的在起作用
  ok(!mon.detectMenuStart(menuFrame(true, { x0: 1004, y0: 429, x1: 1088, y1: 475 }, BTN)).found,
    "把「开始」缩窄到 84px → 同样不命中（尺寸判据真的在起作用，不是碰巧）");

  // 形状：圆形花瓣（即使够宽）→ 长宽比 1 左右，过不了 1.6 的下限
  const petal = makeImg(W, H, GRASS);
  disc(petal, 1065, 456, 61, BTN);
  ok(!mon.detectMenuStart(petal).found, "游戏内圆形绿花瓣（宽但非宽矩形）→ 不命中");

  // 实心度：稀疏绿点（有噪声/粒子）→ bbox 够大但 fill 低
  const speckle = makeImg(W, H, GRASS);
  for (let y = MB.y0; y <= MB.y1; y += 6) for (let x = MB.x0; x <= MB.x1; x += 6) px(speckle, x, y, BTN);
  ok(!mon.detectMenuStart(speckle).found, "稀疏绿点（bbox 够大但实心度低）→ 不命中");

  // 位置：同样大小的按钮，挪到左上角（顶栏/HUD 区）→ 出界不命中
  ok(!mon.detectMenuStart(menuFrame(true, { x0: 130, y0: 430, x1: 252, y1: 485 }, BTN)).found,
    "同尺寸按钮挪到左上角（出位置带）→ 不命中");

  // 真实截图（若存在）：标题页命中、死亡页不命中 —— 锁定真机行为
  {
    const fsa2 = await import("node:fs");
    const RR2 = (process.env.EGO_RUNS_DIR || (process.env.HOME || "") + "/.ego-game/runs") + "/florr.io/";
    const realT = `${RR2}1789909176960-d54.png`;      // 2026-09-20 实测标题页（就是卡住那一轮）
    const realD2 = `${RR2}1789407872986-d7.png`;      // 2026-09-15 实测死亡结算页
    if (fsa2.existsSync(realT)) {
      const rt = mon.detectMenuStart(pixels.decodePng(fsa2.readFileSync(realT)));
      ok(rt.found && near(rt.at[0], 0.5592, 0.01) && near(rt.at[1], 0.5416, 0.01),
        `真实标题页截图 → 命中且中心 ≈[0.5592,0.5416] (at=${JSON.stringify(rt.at)})`);
      ok(rt.found && rt.at[1] > 0.51,
        `真实标题页 → 命中点 y=${rt.found ? rt.at[1] : "?"} 在按钮上（旧缓存 0.4691 是在草地上方，正是点空的原因）`);
    } else console.log("  - 跳过：真实标题页截图不存在");
    if (fsa2.existsSync(realD2)) {
      const rd2 = mon.detectMenuStart(pixels.decodePng(fsa2.readFileSync(realD2)));
      ok(!rd2.found, "真实死亡结算页截图 → 不命中（与 detectDeathRespawn 互不串台）");
    } else console.log("  - 跳过：真实死亡截图不存在");
  }
}

// ---------------------------------------------------------------- 卡组认名（nameDeck）
//
// ⚠️ 这一段是 2026-09-24 事故的钉子：几何层早就按 **每排 6 格 / 共 12 格** 算了
//    （DECK_ROWS.count=6，槽位解锁从 10 变 12），唯独 nameDeck 的提示词还写着
//    "每排各 5 格 / 共 10 格 / i=0..4"。模型看着图上 12 个框却被要求报 10 格 →
//    31 次调用里 **11 次 JSON 直接解析失败**，剩下能解析的 **12 个槽位全部**名字抖动。
console.log("\n== 花瓣名字清洗 cleanPetalName ==");
{
  const c = mon.cleanPetalName;
  ok(c("基本") === "基本", "真名保留（基本）");
  ok(c("玫瑰") === "玫瑰" && c(" 叶子 ") === "叶子", "真名保留（玫瑰/叶子，去空格）");
  // 模型把"稀有度用中文：普通/罕见/…"这句指令反过来填进了 name —— 实测每格都出现过
  for (const w of ["普通", "罕见", "稀有", "史诗", "传说", "神话", "究极", "超极", "rare", "epic"]) {
    ok(c(w) === null, `稀有度词「${w}」不是卡名 → null`);
  }
  ok(c("[1]") === null && c("3") === null, "键位角标 [1] / 3 → null");
  ok(c("#6020b0") === null, "色号 → null");
  for (const j of ["花瓣", "无", "未知", "null", "", null, undefined, 42]) {
    ok(c(j) === null, `噪声 ${JSON.stringify(j)} → null`);
  }
}

console.log("\n== nameDeck 提示词：格数不许写死 ==");
{
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(`${S}/ego-game-daemon/scripts/monitor.mjs`, "utf8");
  // ⚠️ 只检查**提示词那一段**：上面那条注释为了交代事故，本身就写着"每排各 5 格"这几个字，
  //   全文匹配恒为真 → 断言等于没写（和 petal-census 里那条"裸 node"是同一个坑）。
  const p0 = src.indexOf("const prompt = [");
  // ⚠️ 结尾形式会变（现在有 `.filter(Boolean)` 才允许插入行），别只认一种写法
  const p1 = src.indexOf('].join("\\n")', p0);
  const p1b = src.indexOf('.filter(Boolean).join("\\n")', p0);
  const pEnd = Math.max(p1, p1b);
  ok(p0 > 0 && pEnd > p0, "定位到 nameDeck 的提示词块");
  const prompt = src.slice(p0, pEnd);
  ok(!/每排各\s*5\s*格/.test(prompt), "提示词不再写死「每排各 5 格」");
  ok(!/i=0,1,2,3,4/.test(prompt), "提示词不再写死「i=0,1,2,3,4」");
  ok(!/10 格/.test(prompt), "提示词不再写死「10 格」");
  ok(/const boxes = slotBoxes\(img, opts\);/.test(src), "格数从 slotBoxes 现算（跟着几何层走）");
  ok(/const total = boxes\.length;/.test(src), "总数 = 实际画出来的框数");
  ok(/共 \$\{total\} 格/.test(src) && /这 \$\{total\} 格每一格/.test(src), "提示词里的格数是模板变量，不是常数");
  ok(/不是花瓣名字/.test(src), "提示词点明键位角标不是名字");
  ok(/绝对不能填进 name/.test(src), "提示词点明稀有度词不能填进 name");
  // ⚠️ 这里**不钉格数**（格数会随解锁涨，钉了就是"每解锁一次改一次测试"）。
  //    钉的是**真帧逐格量出来的几何本身**（2026-09-24）：探测层 `probeDeck` 的 pitch 校正、
  //    x0 归位、y 校验全靠这组常数，量歪一格就会把"探测成功"这整条路带偏。
  const geo = src.match(/const DECK_ROWS = \[[\s\S]*?\];/);
  ok(!!geo, "定位到 DECK_ROWS");
  const g = geo ? geo[0] : "";
  const pin = (re, label) => ok(re.test(g), `兜底几何：${label}`);
  // ⚠️⚠️ x0 的值是**随 UI 改版变的**，2026-10-01 天赋刷新后整排右移了一个 pitch：
  //    · 老 UI（7+7）：上排首格 716、下排首格 784.5；
  //    · **新 UI（2×5，2026-10-01 天赋刷新）**：上排首格 **795.5**（= 716+79.5）、
  //      下排首格 **841.5**（= 784.5+56.5）。三张今日真机帧 deck-live-0/1/2 实测：
  //      这套常量下 `readDeck` 三帧都是 valid=10/10，而旧常量下是 valid=8/10（首格压草地）。
  //    历史教训（2026-09-24）：**曾经把 795.5 当成首格常量**，可那是**第二格**的中心
  //    → 整排右移一格 → 最左那张「石头」卡从来没被读过，这次修正后又跟着 UI 一起挪回来了。
  //    ⚠️ 所以这里同时钉住两个数：① 当前必须是新值；② 不许把**旧值 716/784.5** 写回来
  //    （旧值会让整排左移一格，症状同样是"最左那格读不到"，只是这次反方向）。
  pin(/x0:\s*795\.5\s*\/\s*BASE_W/, "上排首格中心 x0=795.5（2026-10-01 新 UI 真值；716 是旧 UI，会整排左移一格）");
  pin(/x0:\s*841\.5\s*\/\s*BASE_W/, "下排首格中心 x0=841.5（2026-10-01 新 UI 真值；784.5 是旧 UI）");
  ok(!/x0:\s*716\s*\/\s*BASE_W/.test(g), "不再把旧 UI 的 716 写回上排首格 x0");
  ok(!/x0:\s*784\.5\s*\/\s*BASE_W/.test(g), "不再把旧 UI 的 784.5 写回下排首格 x0");
  pin(/pitch:\s*79\.5\s*\/\s*BASE_W/, "上排中心距 79.5");
  pin(/size:\s*69\s*\/\s*BASE_W/, "上排格宽 69（老值 59 会让采样框跨进格缝）");
  pin(/y:\s*724\s*\/\s*BASE_H/, "上排中心 y=724");
  pin(/pitch:\s*56\.5\s*\/\s*BASE_W/, "下排中心距 56.5");
  pin(/size:\s*49\s*\/\s*BASE_W/, "下排格宽 49");
  pin(/y:\s*794\s*\/\s*BASE_H/, "下排中心 y=794");
  // 兜底只算兜底：`count` 允许写（探测失败时要用），但**提示词不许跟着写死** —— 上面几条
  // 已经断言过了。这里只补一条「探测层存在且是动态的」，防止被误删。
  // ⚠️ 用整份 src 匹配：DECK_ROWS 那一段里没有 probeDeck（它定义在后面），用 g 会恒假。
  ok(/export function probeDeck\(/.test(src), "像素探测层存在（几何不写死，运行时现数）");
  ok(/export function deckGeometry\(/.test(src) && /opts\.staticOnly/.test(src),
    "几何有统一入口 deckGeometry（静态/探测/兜底三选一）");
}

console.log("\n== 卡组几何：上排首格必须落在真值那一格（x0=795.5，不是旧的 716）==");
{
  // 场景按**真帧 1px 级实测的真值**画（**不抄 monitor 里的常数**，抄了就测不出错常量了）：
  //   ⚠️ 格数是 **5**（2026-10-01 天赋改版后实测：装备排 玻璃/豌豆/豌豆/豌豆/刺、
  //      卡组排 豌豆/玫瑰/轻/花粉/蜂蜡，两排各 5 格，是新 UI 的真值，别再按 7 格画）。
  //   ⚠️ 首格中心是 **795.5 / 841.5**（2026-10-01 新 UI；旧的 716 / 784.5 是天赋刷新前的位置，
  //      整排右移了一个 pitch）。这条要红两次，两个方向都要拦住：
  //      常量写错 = 整排错位一格（最左那格压在草地上）；常量写回旧值 = 同样错位，只是反方向。
  //   上排 5 格：中心 795.5 + i*79.5，格宽 69，中心 y 724（纵向跨 689~758.5）
  //   下排 5 格：中心 841.5 + i*56.5，格宽 49，中心 y 794（纵向跨 769~818.5）
  // 草色用真帧实测的 rgb(69,154,92)。⚠️ **不能**用本文件别处的 BG_GREEN(128,208,96)：
  // 它的饱和度 112 ≥ 100，会被 `isSlotPixel` 判成"格" → 缝整条消失 → 探测直接失败。
  // （别处的画布用 BG_GREEN 没事，因为那些用例走 staticOnly 几何，根本不跑探测层。）
  const GRASS2 = [69, 154, 92];
  const img = makeImg(1910, 842, GRASS2);
  const drawCell = (cx, cy, size, fill) => {
    rect(img, cx - size / 2, cy - size / 2, cx + size / 2, cy + size / 2, [16, 16, 16]);
    rect(img, cx - size / 2 + 3, cy - size / 2 + 3, cx + size / 2 - 3, cy + size / 2 - 3, fill);
  };
  for (let i = 0; i < 5; i++) drawCell(795.5 + i * 79.5, 724, 69, i === 0 ? [216, 216, 96] : [102, 47, 189]);
  for (let i = 0; i < 5; i++) drawCell(841.5 + i * 56.5, 794, 49, [102, 47, 189]);

  const g2 = mon.deckGeometry(img);
  ok(g2.probed === true, "探测层认出这是卡组帧（probed=true）", String(g2.why));
  const x0 = g2.rows ? g2.rows[0].x0 * 1910 : NaN;
  // 这一条就是"最左那格能不能读到"的总闸：探测到的首格若被"互校"丢掉、改采信过期常量，
  // 这里立刻红。真机表现是**最左那张「石头」永远读不到**（2026-09-24 / 2026-10-01 各栽一次）。
  ok(near(x0, 795.5, 8), `上排首格中心 = 新 UI 真值 795.5（实际 ${x0.toFixed(1)}）`,
    "错常量 716 会在这里红：探测值被互校丢掉 → 整排左移一格");
  ok(g2.rows && g2.rows[0].count === 5, `上排 5 格（实际 ${g2.rows && g2.rows[0].count}；2026-10-01 天赋改版后的新 UI）`);
  const x1 = g2.rows ? g2.rows[1].x0 * 1910 : NaN;
  ok(near(x1, 841.5, 8), `下排首格中心 = 新 UI 真值 841.5（实际 ${x1.toFixed(1)}）`,
    "错常量 784.5 会在这里红：整排左移一格");
  ok(g2.rows && g2.rows[1].count === 5, `下排 5 格（实际 ${g2.rows && g2.rows[1].count}）`);

  // 最左那格必须**真的落在 #0 框里**（该格跨 761~830.5）—— 这是用户报的问题的直接判据。
  const bx = mon.slotBoxes(img, { rows: g2.rows })[0];
  ok(bx.x0 <= 765 && bx.x1 >= 826, "上排 #0 框覆盖最左那格（该格跨 761~830.5）",
    `框 ${bx.x0.toFixed(1)}~${bx.x1.toFixed(1)}`);
  // 而且不该框到第二格上去（第二格跨 840.5~909.5）
  ok(bx.x1 < 840, "上排 #0 框没有越界压到第二格（840.5 起）", `框右沿 ${bx.x1.toFixed(1)}`);
}

console.log("\n== nameDeck：模型输出畸形时的兜底 ==");
{
  const { extractJson } = await import(`${S}/ego-vlm-decide/scripts/decide.mjs`);
  const img = makeImg(1910, 842);
  const fakeVlm = (raw) => ({ call: async () => raw, extractJson });
  const rowsOf = (r) => (r.slots || []).map((s) => `${s.row}:${s.i}:${s.name}`).join(",");

  // ① 正常输出 → 照常解析，且名字被清洗
  {
    const raw = '{"slots":[{"row":0,"i":0,"name":"基本","rarity":"史诗"},'
      + '{"row":0,"i":1,"name":"史诗","rarity":"史诗"},{"row":1,"i":0,"name":"[1]","rarity":"稀有"}]}';
    const r = await mon.nameDeck(fakeVlm(raw), {}, img, {});
    ok(r.ok && r.slots.length === 3, "正常 JSON → 3 格", rowsOf(r));
    ok(r.slots[0].name === "基本" && r.slots[1].name === null && r.slots[2].name === null,
      "稀有度词/角标被洗掉（只留真名）", rowsOf(r));
  }
  // ② 畸形：一格一个对象（实测出现过的形态）→ 抢救出来
  {
    const raw = '[{"slots":[{"row":0,"i":0,"name":"玫瑰","rarity":"史诗"}]},'
      + '{"slots":[{"row":0,"i":1,"name":"叶子","rarity":"稀有"}]}]';
    const r = await mon.nameDeck(fakeVlm(raw), {}, img, {});
    ok(r.ok && r.slots.length === 2, "畸形数组 → 兜底抢救出 2 格", rowsOf(r));
    ok(r.slots[0].name === "玫瑰" && r.slots[1].name === "叶子", "抢救出来的坐标没错位", rowsOf(r));
  }
  // ③ JSON 被截断 → 能救几格救几格，而不是整次作废
  {
    const raw = '```json\n{"slots":[{"row":0,"i":0,"name":"花粉","rarity":"史诗"},'
      + '{"row":0,"i":1,"name":"玻璃","rar';
    const r = await mon.nameDeck(fakeVlm(raw), {}, img, {});
    ok(r.ok && r.slots.length >= 1 && r.slots[0].name === "花粉",
      "截断的 JSON → 至少救回完整那一格", rowsOf(r));
  }
}

// ---------------------------------------------------------------- 图标指纹（2026-10-01）
//
// 🔴 这套指纹是认名投票表的主键（petalnames.mjs::keyOf 拼的是 `稀有度|指纹`）。
//    旧版只记"图标主要是什么颜色"，形状一点没记 —— florr 有一批图标就是近白色的一坨，
//    颜色向量几乎一样，于是全挤成一桶。真机实证（2045 个日志 / 2456 帧 petal_names /
//    27984 个带名槽位）：光 `史诗|1w` 一个键就吸了 **98 个不同名字**（米 820 / 轻 697 /
//    花粉 500 / 石头 459 / 玫瑰 317 …）。它不是"这张卡的身份证"，是"这类图标都是白的"的集体照。
//
// 新版补上 4×4 形状掩膜。抗抖动靠**逐格过半投票**（单像素边界翻不掉一格），
// 这正是 6×6 亮度/色相栅格当年翻位时缺的那一环。
console.log("== 图标指纹：形状必须参与，且必须扛住抖动 ==");
{
  const fsa = await import("node:fs");
  const DIR = S + "/ego-game-daemon/fixtures/deck/";
  const live = [0, 1, 2].map((i) => DIR + "deck-live-" + i + ".png").filter((p) => fsa.existsSync(p));
  ok(live.length >= 2, `真机卡组夹具齐了 ${live.length} 张（需要 ≥2 才能测跨帧）`);

  const colorOnly = (sig) => sig.slice(0, sig.indexOf("-") >= 0 ? sig.indexOf("-") : sig.length);
  const maskOf = (sig) => { const i = sig.indexOf("-"); return i >= 0 ? sig.slice(i + 1) : "0000"; };

  const decks = live.map((p) => {
    const img = pixels.decodePng(fsa.readFileSync(p));
    return { p, img, deck: mon.readDeck(img) };
  });
  const readable = decks.map((d) => d.deck.slots.filter((s) => s.ok && s.hash && s.rarity !== "?"));
  ok(readable.every((r) => r.length >= 6), "三张真机帧都读到了 ≥6 个可辨格",
    JSON.stringify(readable.map((r) => r.length)));

  // ① 形状必须**不帮倒忙**：加了形状之后，撞号数不能比"只比颜色"更多。
  //    ⚠️ 2026-10-01 真实数据（3 张真机帧）：撞号全是 **完全同指纹** 的两两成对 ——
  //       即"同一张卡在上排和下排各放一份"（两个「豌豆」都是 `2h3s3-00ff`）。
  //       颜色前缀一样、形状也一样，形状再准也分不开**一张卡自己**，
  //       所以这里**不可能**要求 `worstFull < worstColor`（UI 7+7 时代那条断言能过，
  //       是因为当时几何错位采出了 14 个带噪声的假格，样本里混进了伪区分度）。
  //       "不同的卡能不能分开"由上面合成帧那两条（同一种卡编码一致 / 四种卡彼此可区分）
  //       和下面"掩膜随卡变化"守着；这里只守住"形状不许把唯一性搞坏"这一条。
  {
    let worstFull = 0, worstColor = 0;
    for (const r of readable) {
      const full = new Set(r.map((s) => s.hash));
      const col = new Set(r.map((s) => colorOnly(s.hash)));
      worstFull = Math.max(worstFull, r.length - full.size);
      worstColor = Math.max(worstColor, r.length - col.size);
    }
    ok(worstFull <= worstColor,
      `形状不增加撞号（只比颜色最多撞 ${worstColor} 格，全指纹最多撞 ${worstFull} 格；撞的都是同一张卡的重复份）`);
  }

  // ② 跨帧稳定性：锁死盒子（用第 1 张帧的盒子喂给其余帧）后，形状掩膜必须逐帧一致。
  //    ⚠️ 实测盒子在真机帧之间会平移 10~23px（不是 1px），所以这里必须锁盒 —— 否则测的是
  //       盒检测而不是指纹。锁盒后实测 10 格里 ≥9 格完全一致，阈值取 8/9 留余量。
  {
    let same = 0, all = 0;
    for (let k = 0; k < readable[0].length; k++) {
      const ref = readable[0][k];
      const masks = new Set();
      for (let f = 1; f < live.length; f++) {
        const s = (readable[f] || []).find((x) => x.row === ref.row && x.i === ref.i);
        if (!s) continue;
        masks.add(maskOf(mon.iconSig(decks[f].img, ref.box, ref.bg) || "x-0000"));
      }
      all++;
      if (masks.size === 1) same++;
    }
    ok(same >= Math.max(1, Math.ceil(all * 0.8)),
      `锁盒后形状掩膜跨帧一致 ${same}/${all} 格`, JSON.stringify([same, all]));
  }

  // ③ 冷却暗罩免疫：整格乘性压暗（真机实测约 0.63 倍）不许改指纹。
  //    这是整套方案的立论 —— 冷却暗罩每几秒扫过一格，指纹一变就会被当成"换了卡"。
  {
    const src = pixels.decodePng(fsa.readFileSync(live[0]));
    let checked = 0, stable = 0;
    for (const s of readable[0]) {
      const dim = { width: src.width, height: src.height, bpp: src.bpp, data: Buffer.alloc(src.width * src.height * src.bpp) };
      for (let i = 0; i < src.data.length; i++) dim.data[i] = Math.round(src.data[i] * 0.63);
      const a = maskOf(mon.iconSig(src, s.box, s.bg));
      const b = maskOf(mon.iconSig(dim, s.box, s.bg));
      checked++; if (a === b) stable++;
    }
    ok(checked > 0 && stable === checked,
      `乘性压暗 0.63× 后形状掩膜不变 ${stable}/${checked} 格（冷却暗罩免疫）`);
  }

  // ④ 形状必须真的在指纹里（不是常量），否则等于没修
  {
    const masks = new Set();
    for (const r of readable) for (const s of r) masks.add(maskOf(s.hash));
    ok(masks.size >= 2, `形状段确实随卡变化（出现 ${masks.size} 种不同掩膜）`, JSON.stringify([...masks]));
  }
}

// ── 卡组几何：122B 每格中心点主路（2026-10-01 用户定调「不要根据像素识别」）────────
//
// 为什么这条要单独一套断言：模型给的几何**错了不会报错，只会按错位置采出一堆假槽位**
// （比"读不到"更坑 —— 日志上看是 valid 掉了，排查方向全被带偏）。
// 所以这里钉的不是"模型答得准不准"（那要真机），而是三件事：
//   ① **过闸才用**：符合先验就 `geoWhy:"model-cells"`，不符合就**拒收**掉回像素/常量；
//   ② **不许半途采信**：少一排、多一格、飞到天上、间距变脸 —— 一个都不能过闸；
//   ③ **退化等价**：没有 cells 时行为与"没这一层"逐字相同。
console.log("== 卡组几何：模型给的每格中心（模型 > 像素 > 记忆 > 常量）==");
{
  const BASE_W = 1910, BASE_H = 842;
  const [R0, R1] = mon.DECK_ROWS;
  const img = makeImg(BASE_W, BASE_H);
  /** 按常量造一票"模型答对了"的点列：x0 + i*pitch。 */
  const mkCells = (r, n = r.count, shift = 0, squash = 1) => {
    const cells = [];
    for (let i = 0; i < n; i++) cells.push(r.x0 + shift + i * (r.pitch * squash));
    return [{ y: r.y, cells }];
  };
  // ⚠️ 这里**不四舍五入**：模型报的是 4 位小数，而 `near(..., 1e-9)` 要验的是"几何原样透传"，
  //    先 toFixed(4) 截断就等于自己造了一个 5e-5 的偏差，测的是截断不是代码。
  const cellsGood = [
    { y: R0.y, cells: Array.from({ length: 5 }, (_, i) => R0.x0 + i * R0.pitch) },
    { y: R1.y, cells: Array.from({ length: 5 }, (_, i) => R1.x0 + i * R1.pitch) },
  ];

  // ① 正常过闸：几何采用、格数跟着模型走、geoWhy 报出来（日志上必须看得见用的哪条路）
  {
    const g = mon.deckGeometry(img, { cells: cellsGood });
    ok(g.geoWhy === "model-cells", "模型给对 → geoWhy=model-cells（日志上要能看见主路生效）", g.geoWhy);
    ok(g.rows.length === 2, "两排几何都用了");
    ok(g.rows[0].count === 5 && near(g.rows[0].x0, R0.x0, 1e-9),
      "上排首格 = 模型给的 x0（不是兜底常量）", String(g.rows[0].x0));
    ok(near(g.rows[0].pitch, R0.pitch, 1e-9) && near(g.rows[1].pitch, R1.pitch, 1e-9), "两排 pitch 取自模型");
    ok(g.rows[0].y === R0.y && g.rows[1].y === R1.y, "y 用常量那排的先验（模型 y 只用来配排）");
  }

  // ② 配排容错：两排**反着给**（模型先报下排）也要配对 —— 顺序是它自己定的，不能硬要它按索引
  {
    const rev = [cellsGood[1], cellsGood[0]];
    const g = mon.deckGeometry(img, { cells: rev });
    // ⚠️ `rows[]` 的下标是 **DECK_ROWS 的排序**（0=上排 1=下排），不是模型给的顺序：
    //    配排靠 y 就近，配完再按本排先验归位 —— 所以反着给也该得到 rows[0]=上排、rows[1]=下排。
    ok(g.geoWhy === "model-cells" && near(g.rows[0].x0, R0.x0, 1e-9) && near(g.rows[1].x0, R1.x0, 1e-9),
      "两排反着给也能靠 y 配回本排（别硬按索引）",
      `${g.geoWhy} rows0=${g.rows[0].x0} rows1=${g.rows[1].x0}`);
  }

  // ③ 格数跟着模型走：模型报 3 格就用 3 格（`count` 是上限不是硬顶）
  {
    const g = mon.deckGeometry(img, { cells: [mkCells(R0, 3)[0], mkCells(R1, 3)[0]] });
    ok(g.geoWhy === "model-cells" && g.rows[0].count === 3, "模型报 3 格就采 3 格", String(g.rows[0].count));
  }

  // ④ 四道闸各拒一次：拒了就**不许**出现 model-cells，必须掉回别的路（宁可兜底也不硬用假几何）
  const rejected = (name, cells, why) => {
    const g = mon.deckGeometry(img, { cells });
    ok(g.geoWhy !== "model-cells" && g.geoWhy !== why,
      `${name} → 拒收（geoWhy=${g.geoWhy}，不是 ${why}）`);
  };
  rejected("格数上溢：模型报 6 格（常量上限 5）",
    [mkCells(R0, 6)[0], mkCells(R1, 6)[0]], "model-cells");
  rejected("点飞到天上：某格 x=0.1",
    [{ y: R0.y, cells: [0.1, 0.5, 0.6, 0.7, 0.8] }, cellsGood[1]], "model-cells");
  rejected("y 对不上：模型把上排报去 0.5",
    [{ y: 0.5, cells: cellsGood[0].cells }, cellsGood[1]], "model-cells");
  rejected("间距变脸：pitch 压到 1/3",
    [mkCells(R0, 5, 0, 1 / 3)[0], mkCells(R1, 5, 0, 1 / 3)[0]], "model-cells");
  rejected("只给一排（少一整排）", [cellsGood[0]], "model-cells");
  rejected("给的是空数组", [], "model-cells");

  // ⑤ 退化等价：不给 cells 时行为与"没有模型"逐字相同（geoWhy 不能是 model-cells）
  {
    const g = mon.deckGeometry(img, {});
    ok(g.geoWhy !== "model-cells", `不给 cells 时不走模型路（geoWhy=${g.geoWhy}）`);
    ok(!!g.geoWhy, "每条分支都带 geoWhy（否则日志看不出用哪条路）");
    ok(mon.deckGeometry(img, { cells: cellsGood, staticOnly: true }).geoWhy === "static",
      "staticOnly 优先级高于模型（测试/面板专用通道）");
    ok(mon.deckGeometry(img, { cells: cellsGood, rows: [{ y: R0.y, x0: 0.1, pitch: 0.05, size: 0.03, count: 2 }] }).geoWhy === "opts",
      "opts.rows 优先级最高（调用方显式指定）");
  }

  // ⑥ 端到端：`cells` 一路传到 `readDeck`，且几何真的落到采样中心上
  {
    const g = mon.deckGeometry(img, { cells: cellsGood });
    ok(!!g.geoWhy, "deckGeometry 返回 geoWhy");
    const d = mon.readDeck(img, { cells: cellsGood });
    ok(d.slots.length === 10, `模型几何下读到 10 个槽位（实际 ${d.slots.length}）`);
    const s0 = d.slots.find((s) => s.row === 0 && s.i === 0);
    ok(!!s0 && near(s0.cx, Math.round(R0.x0 * BASE_W), 1),
      "首格采样中心 = 模型给的格心（旧的常量 x0 会把整排钉错位一格）",
      s0 ? String(s0.cx) : "missing");
  }
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
