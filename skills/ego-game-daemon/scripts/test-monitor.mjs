// test-monitor.mjs —— HUD 进度读取（等级经验条 / 花瓣卡组）的回归测试。
//
// 全合成：自己画 HUD 帧，不依赖任何截图文件，所以能进 CI。
// 覆盖两类最容易退化的性质：
//   ① 经验条**比例**读得准（0% / 50% / 100%），且不会把"名字条"误认成经验条；
//   ② 卡组**只在真的换了卡**时才报变化 —— 抖动、文字抗锯齿、冷却暗罩都不能触发。
//
// 用法： node test-monitor.mjs
const S = "/Users/claw/.workbuddy/skills";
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
const ROWS = [
  { y: 723.5 / 842, x0: 795.5 / 1910, pitch: 79.55 / 1910, size: 59 / 1910 },
  { y: 795.5 / 842, x0: 841 / 1910, pitch: 56.75 / 1910, size: 42 / 1910 },
];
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

/** 画一排 10 个槽位。classes 是长度 10 的数组（行优先：上排 5 + 下排 5）。 */
function drawDeck(img, classes, opts = {}) {
  const { width: W, height: H } = img;
  const boxes = [];
  let k = 0;
  for (let r = 0; r < ROWS.length; r++) {
    const g = ROWS[r];
    const size = Math.max(8, Math.round(g.size * W));
    const cy = Math.round(g.y * H);
    for (let i = 0; i < 5; i++) {
      const cx = Math.round(g.x0 * W + i * g.pitch * W);
      const hx = Math.floor(size / 2) + 2;                 // 底色画大一点，保证取样框整个落在底色里
      const x0 = cx - hx, x1 = cx + hx, y0 = cy - hx, y1 = cy + hx;
      const cls = classes[k++] || "w";
      const jit = opts.jitter ? Math.round((Math.random() - 0.5) * 2) : 0;
      rect(img, x0, y0, x1, y1, BG_GREEN);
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

const DECK_A = ["w", "w", "w", "w", "h7s1", "h2s2", "h1s3", "h2s2", "h2s2", "w"];

function scene(W, H, { ratio = 0.5, deck = DECK_A, jitter = false } = {}) {
  const img = makeImg(W, H);
  drawNamePlate(img);
  drawXp(img, ratio);
  drawDeck(img, deck, { jitter });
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
  ok(deck.ok, `${W}x${H} 10 格全部读到（valid=${deck.valid}）`);
  const bad = deck.slots.filter((s) => s.rarity !== "普通");
  ok(bad.length === 0, `${W}x${H} 底色稀有度都是普通`, JSON.stringify(bad.map((s) => [s.i, s.rarity])));
  // 不写死具体编码（覆盖度那一位本来就随图标大小变），只断言**等价关系**：
  // 画得一样的卡 → 编码一样；画得不一样的卡 → 编码不一样。这才是"能区分花瓣"这条性质。
  const byDrawn = new Map();
  let same = true, distinct = true;
  for (let i = 0; i < 10; i++) {
    const drawn = DECK_A[i], code = deck.slots[i].hash;
    if (!byDrawn.has(drawn)) byDrawn.set(drawn, code);
    else if (byDrawn.get(drawn) !== code) same = false;
  }
  const codes = [...byDrawn.values()];
  distinct = new Set(codes).size === codes.length;
  ok(same, `${W}x${H} 同一种卡编码一致`, JSON.stringify([...byDrawn.entries()]));
  ok(distinct, `${W}x${H} 四种卡彼此可区分`, JSON.stringify([...byDrawn.entries()]));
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
      rect(img, cx - size / 2, cy - size / 2, cx + size / 2, cy + size / 2, [180, 60, 220]);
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

console.log("== 认卡标注：算出来的 10 个框位置必须对得上 ==");
{
  const img = scene(1910, 842);
  const boxes = mon.slotBoxes(img);
  ok(boxes.length === 10, `刚好 10 个框（实际 ${boxes.length}）`);
  ok(boxes.every((b, k) => b.row === Math.floor(k / 5) && b.i === k % 5), "顺序是 row0 i0..4 → row1 i0..4");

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
  ok(worst <= 1, `10 个框的中心都和槽位中心对齐（最大偏差 ${worst}px）`);
  ok(sizeBad === 0, `10 个框的边长都和槽位等大（不符 ${sizeBad} 个）`);
}

console.log("== 认卡外接框：10 个格子必须一个都不被切掉 ==");
{
  // 真机踩过：外接框左边界只按下排算，把一个上排格子切掉大半个，
  // 模型看到"半格 + 4 个整格"就把整排读错一位（玫瑰报到隔壁格）。
  for (const [W, H] of [[1910, 842], [1280, 720]]) {
    const img = scene(W, H);
    const [bx0, by0, bx1, by1] = mon.deckBox(img);
    const out = mon.slotBoxes(img).filter((b) => b.x0 < bx0 || b.y0 < by0 || b.x1 > bx1 - 1 || b.y1 > by1 - 1);
    ok(out.length === 0, `${W}×${H}：10 格全在框内（越界 ${out.length} 格）`,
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
  ok(drawnMagenta === 5 && drawnCyan === 5,
    `上排 5 个品红框、下排 5 个青框都画到了（品红 ${drawnMagenta} / 青 ${drawnCyan}，没画上 ${missed}）`);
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

  // 学习表不能被色号污染
  const learned = {};
  mon.mergeColors(learned, [
    { hex: "#80d060", rarity: "普通" },
    { hex: "#c8b0e0", rarity: "#c8b0e0" },
    { hex: "#123456", rarity: "?" },
    { hex: "#abcdef", rarity: null },
  ]);
  ok(Object.keys(learned).length === 1 && learned["#80d060"] === "普通",
    `只学到一条合法映射（实际 ${JSON.stringify(learned)}）`);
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
  const RR = "/Users/claw/.workbuddy/ego-game-runs/florr.io/";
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
    const RR2 = "/Users/claw/.workbuddy/ego-game-runs/florr.io/";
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

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
