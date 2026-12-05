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

console.log(`== 卡组：解锁到 ${N_SLOTS} 格时，新增的格必须被读到（2026-09-22 回归）==`);
{
  const fsa = await import("node:fs");
  // ⚠️ 别放进 fixtures/hud/ —— 那个目录被 test-daemon 的"HUD 条占比"一节**按目录**扫，
  //    一张局内帧混进去就会把"无 HUD 帧"的簇顶高、把阈值那条断言打红（刚踩过）。
  const real = `${S}/ego-game-daemon/fixtures/deck/deck-12slot-2026-09-22.png`;
  if (fsa.existsSync(real)) {
    const img = pixels.decodePng(fsa.readFileSync(real));
    const deck = mon.readDeck(img);
    ok(deck.slots.length === N_SLOTS, `真机帧读出 ${N_SLOTS} 格（实际 ${deck.slots.length}；修复前是 10）`);
    ok(deck.valid === N_SLOTS, `真机帧 ${N_SLOTS} 格全部读到底色（valid=${deck.valid}）`);
    // ⚠️ 这份夹具其实是 **7+7=14 格**（文件名里的 "12slot" 是旧名，当时账号是 6+6=12）。
    //    帧里的内容（2026-09-24 肉眼核对 + 逐格像素对账）：
    //      上排：石头(黄框) 花粉 石头 豌豆 导弹(黄框) 刺 玫瑰(绿框)
    //      下排：叶子 花粉 叶子 米 橙子 蒲公英 石头
    //    **最新解锁的两格 = 每排第 7 格（下标 6 / 13）**，都是「普通」绿底 128,208,96。
    //    老代码写的是下标 5 / 11 —— 那是因为**几何整排右移一格**，下标 5 的框正好落在
    //    第 7 格（玫瑰）上，于是"读到普通绿"这个断言**是靠错位碰对的**。
    //    几何改回 716 之后下标才是真的，断言里的下标也必须跟着改成 6 / 13。
    const s6 = deck.slots[PER_ROW - 1], sLast = deck.slots[N_SLOTS - 1];
    ok(!!s6?.ok && s6.rarity === "普通", `上排最新解锁那格读到了（i${PER_ROW - 1} = ${s6?.rarity}）`);
    ok(!!sLast?.ok && sLast.rarity === "普通", `下排最新解锁那格读到了（i${N_SLOTS - 1} = ${sLast?.rarity}）`);
    // ★ 用户 2026-09-24 点名的那张卡：**上排最左（下标 0）= 黄框石头**。
    //   几何右移一格时它**根本不在任何框里**（框从 760.5 才开始），所以这一条就是"读得到"的总闸。
    const s0 = deck.slots[0];
    ok(!!s0?.ok && s0.rarity === "罕见", `上排最左那格（黄框石头）读到了（i0 = ${s0?.rarity}）`,
      "读不到先查 DECK_ROWS[0].x0 是不是又变回 795.5（第二格中心）");
    // 认卡标注图必须把 14 个格子**都**框进去（少一个框 → 模型看到"半格"，整排读错一位）
    const boxes = mon.slotBoxes(img);
    ok(boxes.length === N_SLOTS, `slotBoxes 给出 ${N_SLOTS} 个框（实际 ${boxes.length}）`);
    const db = mon.deckBox(img);
    const lastBox = boxes[N_SLOTS - 1];
    ok(lastBox.x1 <= db[2] && lastBox.x0 >= db[0],
      `最右那一格没被外接框切掉（格 ${lastBox.x0}-${lastBox.x1} vs 框 ${db[0]}-${db[2]}）`);
  } else console.log("  - 跳过：真机卡组夹具不存在");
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

  // 每个框的中心必须等于 readDeck 用的那个槽位中心（同一套 DECK_ROWS 推出来的）
  let worst = 0, sizeBad = 0;
  boxes.forEach((b, k) => {
    const g = ROWS[b.row];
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
  const RR = (process.env.HOME || "") + "/.workbuddy/ego-game-runs/florr.io/";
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
    const RR2 = (process.env.HOME || "") + "/.workbuddy/ego-game-runs/florr.io/";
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
  // ⚠️ 先写对的半句："把左边界当成中心"那次的修正保留；**但那次把 x0 定成了 795.5**，
  //    那是**第二格**的中心 → 整排右移一格 → 最左那张「石头」卡从来没被读过（2026-09-24 修）。
  pin(/x0:\s*716\s*\/\s*BASE_W/, "上排首格中心 x0=716（真帧 1px 级实测；795.5 是第二格、会导致最左「石头」读不到）");
  ok(!/x0:\s*795\.5\s*\/\s*BASE_W/.test(g), "不再把第二格中心 795.5 写成首格 x0");
  pin(/pitch:\s*79\.5\s*\/\s*BASE_W/, "上排中心距 79.5");
  pin(/size:\s*69\s*\/\s*BASE_W/, "上排格宽 69（老值 59 会让采样框跨进格缝）");
  pin(/y:\s*724\s*\/\s*BASE_H/, "上排中心 y=724");
  pin(/x0:\s*784\.5\s*\/\s*BASE_W/, "下排首格中心 x0=784.5（不是 841）");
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

console.log("\n== 卡组几何：上排首格必须是「石头」那一格（x0=716，不是 795.5）==");
{
  // 场景按**真帧 1px 级实测的真值**画（**不抄 monitor 里的常数**，抄了就测不出错常量了）：
  //   上排 7 格：中心 716 + i*79.5，格宽 69，中心 y 724（纵向跨 689~758.5）
  //   下排 7 格：中心 784.75 + i*56.5，格宽 49，中心 y 794（纵向跨 769~818.5）
  // 草色用真帧实测的 rgb(69,154,92)。⚠️ **不能**用本文件别处的 BG_GREEN(128,208,96)：
  // 它的饱和度 112 ≥ 100，会被 `isSlotPixel` 判成"格" → 缝整条消失 → 探测直接失败。
  // （别处的画布用 BG_GREEN 没事，因为那些用例走 staticOnly 几何，根本不跑探测层。）
  const GRASS2 = [69, 154, 92];
  const img = makeImg(1910, 842, GRASS2);
  const drawCell = (cx, cy, size, fill) => {
    rect(img, cx - size / 2, cy - size / 2, cx + size / 2, cy + size / 2, [16, 16, 16]);
    rect(img, cx - size / 2 + 3, cy - size / 2 + 3, cx + size / 2 - 3, cy + size / 2 - 3, fill);
  };
  for (let i = 0; i < 7; i++) drawCell(716 + i * 79.5, 724, 69, i === 0 ? [216, 216, 96] : [102, 47, 189]);
  for (let i = 0; i < 7; i++) drawCell(784.75 + i * 56.5, 794, 49, [102, 47, 189]);

  const g2 = mon.deckGeometry(img);
  ok(g2.probed === true, "探测层认出这是卡组帧（probed=true）", String(g2.why));
  const x0 = g2.rows ? g2.rows[0].x0 * 1910 : NaN;
  // 这一条就是"最左那格能不能读到"的总闸：探测到的首格 714.75 若被"互校"丢掉、改采信错常量，
  // 这里立刻红。真机表现是**最左那张「石头」永远读不到**（用户 2026-09-24 报的现象）。
  ok(near(x0, 716, 8), `上排首格中心 = 实测真值 716（实际 ${x0.toFixed(1)}）`,
    "错常量 795.5 会在这里红：探测值被互校丢掉 → 整排右移一格");
  ok(g2.rows && g2.rows[0].count === 7, `上排 7 格（实际 ${g2.rows && g2.rows[0].count}）`);
  const x1 = g2.rows ? g2.rows[1].x0 * 1910 : NaN;
  ok(near(x1, 784.75, 8), `下排首格中心 = 实测真值 784.75（实际 ${x1.toFixed(1)}）`);
  ok(g2.rows && g2.rows[1].count === 7, `下排 7 格（实际 ${g2.rows && g2.rows[1].count}）`);

  // 最左那格必须**真的落在 #0 框里**（实测该格跨 681.5~750.5）—— 这是用户报的问题的直接判据。
  const bx = mon.slotBoxes(img, { rows: g2.rows })[0];
  ok(bx.x0 <= 690 && bx.x1 >= 750, "上排 #0 框覆盖最左那格（实测跨 681.5~750.5）",
    `框 ${bx.x0.toFixed(1)}~${bx.x1.toFixed(1)}`);
  // 而且不该框到第二格上去（第二格跨 761~830.5）
  ok(bx.x1 < 761, "上排 #0 框没有越界压到第二格（761 起）", `框右沿 ${bx.x1.toFixed(1)}`);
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

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
