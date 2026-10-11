// test-layout.mjs —— 「区域分类」层（ego-ui-locate/scripts/layout.mjs）的回归测试。
//
// 为什么要单独一套（2026-09-26 用户点题："为了避免 UI 改变而导致像素错位，加入一个 UI 识别的
// 模型，先用这个模型对图片 UI 进行大块的分类，后续的识别在分类后的区域进行识别"）：
//   这一层夹在**模型**和**像素消费者**之间，它出错的方式全都是**静默**的 ——
//     · 模型框没被采信 → 悄悄退回常量带（功能看着还在跑，只是等于没加这一层）；
//     · 模型框被**错**采信 → 像素在错的位置找东西，找不到只会报 `no_rows` / `no_bar`，
//       没有人会知道"其实是框给错了"；
//     · 框被裁成一条缝 → 缝里"找到了东西" = 假成功（locate.mjs 第 6 条的实测事故）。
//   所以这里要钉死的不是"实现细节"，而是三条**性质**：
//     ① **退化等价**：模型一次都没答对时，行为必须与"没有这一层"**逐字相同**
//        （fallback 就是原来那段写死的常量，`boxOf()` 采信的框 == 常量框）；
//     ② **不许半途采信**：单帧、抽风帧、跨视口的框都不能生效；
//     ③ **闭环**：模型框在框里真的认不出东西 → 撤掉它，回到常量。
//
// 全合成：自己画「卡组挪了家」「经验条挪了家」的帧，不依赖截图；真机夹具存在时会额外跑一遍
// "带 roi 与不带 roi 结果一致"（若夹具不在就跳过，不算失败）。
//
// 用法： node test-layout.mjs
// 技能根（<…>/skills）：相对本文件推导，不绑死 ~/.workbuddy/skills。
const S = process.env.SKILLS_ROOT || new URL("../../", import.meta.url).pathname.replace(/\/$/, "");
const { readFileSync, existsSync, readdirSync, statSync } = await import("node:fs");
const layout = await import(`${S}/ego-ui-locate/scripts/layout.mjs`);
const mon = await import(`${S}/ego-game-daemon/scripts/monitor.mjs`);

let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}  ${extra}`); }
};
const near = (a, b, tol) => Math.abs(a - b) <= tol;
/** 深比较（都是同一串数字，JSON 往返不会失真）。 */
const deq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const boxNear = (a, b, tol = 1e-9) =>
  !!a && !!b && a.length === 4 && b.length === 4 && a.every((v, k) => near(v, b[k], tol));

// ---------------------------------------------------------------- 画布

function makeImg(W, H, bg = [128, 128, 128]) {
  const data = Buffer.alloc(W * H * 3);
  for (let i = 0; i < W * H; i++) {
    data[i * 3] = bg[0]; data[i * 3 + 1] = bg[1]; data[i * 3 + 2] = bg[2];
  }
  // ⚠️ bpp 必须给 —— pixels.rgbAt 是按 (y*width+x)*bpp 取的，缺了整个画面在读取器眼里无色。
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

// ---------------------------------------------------------------- 注册表里的区域规格

const REG = JSON.parse(readFileSync(`${S}/ego-game-registry/games.json`, "utf8")).games?.["florr.io"];
const REGIONS = REG?.ui?.regions || {};
const SPECS = layout.regionSpecsFromDef(REG);
const W0 = 1910, H0 = 842;                      // 视口基准（games.json 的约定）
const IMG0 = makeImg(W0, H0);

console.log("== 注册表：区域规格本身 ==");
{
  ok(SPECS.length >= 2, `从 games.json 读到 ${SPECS.length} 个区域`);
  ok(SPECS.every((s) => s.name && Array.isArray(s.fallback) && s.fallback.length === 4),
    "每个区域都有名字和 4 元组 fallback");
  ok(SPECS.every((s) => typeof s.desc === "string" && s.desc.length > 10),
    "每个区域都有给模型看的 desc（没有 desc 模型只能瞎猜）");
  const names = SPECS.map((s) => s.name);
  ok(names.includes("deck") && names.includes("hudXp"),
    `覆盖了当前两个消费者（实际 ${JSON.stringify(names)}）`);
  // 没有 ui.regions 的老游戏 → 空表 → 这一层整体 no-op（行为与今天一致）
  ok(deq(layout.regionSpecsFromDef({}), []) && deq(layout.regionSpecsFromDef({ ui: {} }), []),
    "没有 ui.regions 的游戏 → 空表（这一层自动 no-op）");
}

console.log("== 提示词：只问「哪一大块」，而且要它宁大勿小 ==");
{
  const p = layout.buildLayoutPrompt(SPECS, { context: "这是对局中的一帧" });
  ok(SPECS.every((s) => p.includes(s.name)), "每个区域名都出现在提示词里");
  ok(SPECS.every((s) => p.includes(s.desc.slice(0, 12))), "desc（区域的自然语言描述）也带上了");
  ok(/0\.\.1/.test(p) && /\[左, 上, 右, 下\]/.test(p), "明确要求 0..1 的相对坐标");
  ok(/搜索范围/.test(p) && /宁可画大一点/.test(p), "点明「这是搜索范围、宁大勿小」");
  ok(/包住整个区域/.test(p), "点明要包住整个区域（不是框其中一格）");
  ok(/填 null/.test(p), "点明没有 / 拿不准就填 null");
  // 🔴 真帧探针实测逼出来的两条（不是修辞，缺一条就白问一轮）
  ok(/紧凑输出/.test(p) && /不要换行/.test(p) && /围栏/.test(p),
    "要求紧凑输出：3b 带缩进/围栏写满 512 token 会被**截断**，整份 JSON 就废了");
  ok(/不要报像素/.test(p), "明确禁止报像素（实测模型一半的回复用像素坐标）");
  ok(/"name"/.test(p) && /regions/.test(p), "输出格式要求按 name 对号入座（不用编号问法）");
  ok(p.includes("这是对局中的一帧"), "额外上下文被带进提示词");

  // 🔴 线上实测（2026-09-26）逼出来的两条，缺一条模型就答不对：
  //    一次 `unknown:["固定不动的 UI 区域"]`（3b 把提示词里那句话当区域名抄回来了）、
  //    一次只答了 deck、hudXp 直接 omitted（`rejected:[{why:"missing"}]`）。
  //    名字对不上 = 整条答案作废，所以这两句是**功能性的**，不是修辞，必须钉住。
  ok(/逐字照抄/.test(p), "必须要求 name 逐字照抄（否则模型会自造区域名 → 整条被拒）");
  ok(/不要改写|不要翻译/.test(p), "把「别改写/别翻译」说死（3b 会顺手把 deck 译成中文）");
  ok(/不要.*本说明.*区域名/.test(p), "明确禁止把说明文字本身当成区域名（实测 token 级踩过）");
  ok(/每个区域都要出现/.test(p) && /别省略/.test(p),
    "要求每个区域都出现（否则模型只答它最有把握的那个，其余全 missing）");
  // 反面：不能出现"逐字照抄"却漏掉真正的名单 —— name 和 desc 都还得在
  ok(namesOf(p).length >= SPECS.length, "逐字照抄那句话没有把真正的名单挤掉");
}

// 提示词里实际列出了几个区域名（用于上面那条反面断言）
function namesOf(p) {
  return SPECS.map((s) => s.name).filter((n) => p.includes(n));
}

console.log("== 框的归一化与几何 ==");
{
  const img = IMG0;
  ok(deq(layout.toNormBox([0.2, 0.3, 0.6, 0.8], img), [0.2, 0.3, 0.6, 0.8]), "四元组原样通过");
  // ⚠️ 用 boxNear 而不是 deq：0.2+0.4 在浮点里是 0.6000000000000001，逐字节比较会假红。
  ok(boxNear(layout.toNormBox({ x: 0.2, y: 0.3, w: 0.4, h: 0.2 }, img), [0.2, 0.3, 0.6, 0.5]),
    "{x,y,w,h} → 转成 x0y0x1y1", JSON.stringify(layout.toNormBox({ x: 0.2, y: 0.3, w: 0.4, h: 0.2 }, img)));
  ok(deq(layout.toNormBox({ left: 0.1, top: 0.2, right: 0.5, bottom: 0.6 }, img), [0.1, 0.2, 0.5, 0.6]),
    "{left,top,right,bottom} 也认");
  ok(deq(layout.toNormBox({ x0: 0.1, y0: 0.2, x1: 0.5, y1: 0.6 }, img), [0.1, 0.2, 0.5, 0.6]),
    "{x0,y0,x1,y1} 也认");
  ok(deq(layout.toNormBox({ box: [0.1, 0.1, 0.3, 0.3] }, img), [0.1, 0.1, 0.3, 0.3]),
    "包一层 {box:[…]} 也要认（模型常这么写）");
  const p2 = layout.toNormBox([600, 300, 1200, 700], img);
  ok(p2 && near(p2[0], 600 / W0, 1e-9) && near(p2[2], 1200 / W0, 1e-9) && near(p2[1], 300 / H0, 1e-9),
    "混着报像素坐标（>1.5）→ 按视口换回比例", JSON.stringify(p2));
  ok(deq(layout.toNormBox([0.6, 0.8, 0.2, 0.3], img), [0.2, 0.3, 0.6, 0.8]), "写反了顺序 → 自动摆正");
  ok(layout.toNormBox("abc", img) === null && layout.toNormBox({ foo: 1 }, img) === null
    && layout.toNormBox([1, 2], img) === null && layout.toNormBox(null, img) === null,
    "不认识的东西 → null（不抛异常）");

  ok(near(layout.boxIoU([0, 0, 1, 1], [0, 0, 1, 1]), 1, 1e-9), "同一个框 IoU=1");
  ok(near(layout.boxIoU([0, 0, 0.5, 1], [0, 0, 1, 1]), 0.5, 1e-9), "重叠一半 → IoU=0.5");
  ok(layout.boxIoU([0, 0, 0.5, 0.5], [0.6, 0.6, 1, 1]) === 0, "不沾边 → IoU=0");
  ok(layout.boxIoU(null, [0, 0, 1, 1]) === 0, "null 框不炸（返回 0）");
  ok(near(layout.boxArea([0.1, 0.2, 0.5, 0.7]), 0.4 * 0.5, 1e-9), "面积 = 宽 × 高");
  ok(boxNear(layout.meanBox([[0, 0, 0.2, 0.2], [0.2, 0.2, 0.4, 0.4]]), [0.1, 0.1, 0.3, 0.3]),
    "meanBox 取平均", JSON.stringify(layout.meanBox([[0, 0, 0.2, 0.2], [0.2, 0.2, 0.4, 0.4]])));
  ok(layout.meanBox([]) === null, "没有框时 meanBox 给 null");

  // ---- 「谁盖住谁」与「外接」：区域框是粗的，这两条才是判同一块区域的正确判据 ----
  ok(near(layout.boxContain([0, 0, 0.5, 1], [0, 0, 1, 1]), 1, 1e-9),
    "小框整个落在大框里 → contain=1（哪怕 IoU 只有 0.5）");
  ok(near(layout.boxContain([0, 0, 0.5, 0.5], [0.5, 0.5, 1, 1]), 0, 1e-9), "只有角上碰到 → contain=0");
  ok(layout.boxContain(null, [0, 0, 1, 1]) === 0, "null 框不炸");
  // 真值 = florr 卡组栏（上排 + 下排）。两种**都对**的模型答案：
  const BOTH = [0.30, 0.76, 0.78, 0.995];   // 框住两排
  const ONE = [0.30, 0.76, 0.78, 0.88];     // 只框住下排
  ok(layout.boxIoU(BOTH, ONE) < 0.75,
    `「一排」vs「两排」IoU 只有 ${layout.boxIoU(BOTH, ONE).toFixed(2)}（<0.75）—— 只卡 IoU 就会把它们判成不一致`);
  ok(layout.boxAgree(BOTH, ONE), "但按 boxAgree 它们是**同一块区域**（一个盖住另一个）");
  ok(!layout.boxAgree(BOTH, [0.02, 0.02, 0.30, 0.20]), "相隔十万八千里的两块 → 不一致");
  // ⚠️ 阈值传 0 = **关掉**这条判据（不是"门槛 0"）。写成 `||` 的旧写法时，contain=0 会让任意两框
  //    都算一致 —— 投票闸静默失效，而且从外面完全看不出来。
  ok(!layout.boxAgree([0, 0, 0.5, 0.5], [0.6, 0.6, 1, 1], { iou: 0, contain: 0 }),
    "两个阈值都传 0 → 两条判据都关掉，不沾边的框仍然不一致（不是「恒一致」）");
  ok(layout.boxAgree([0, 0, 0.5, 1], [0, 0, 1, 1], { iou: 0, contain: 0.8 }),
    "单独用 contain 也成立（iou 关掉时）");

  ok(boxNear(layout.unionBox([[0, 0, 0.2, 0.2], [0.1, 0.5, 0.3, 0.9]]), [0, 0, 0.3, 0.9]),
    "unionBox = 最小外接框", JSON.stringify(layout.unionBox([[0, 0, 0.2, 0.2], [0.1, 0.5, 0.3, 0.9]])));
  ok(boxNear(layout.unionBox([BOTH, ONE]), BOTH), "两排 vs 一排 → 外接回两排（盖住的那个赢）");
  ok(layout.unionBox([]) === null, "空表 → null");
}

console.log("== 越界的框：推回画面内，但**不许裁** ==");
{
  const img = IMG0;
  const b = layout.shiftInside([0.9, 0.9, 1.2, 1.2], img);
  ok(b[0] >= 0 && b[1] >= 0 && b[2] <= 1 && b[3] <= 1, `越界的框被推回画面内 ${JSON.stringify(b)}`);
  // 这条是 locate.mjs 第 6 条实测事故的钉子：裁会把区域压成一条缝，而"缝里找到了东西"= 假成功。
  ok(near(b[2] - b[0], 0.3, 1e-9) && near(b[3] - b[1], 0.3, 1e-9),
    "推回时**大小不变**（裁成一条缝就是假成功）", JSON.stringify(b));
  const b2 = layout.shiftInside([-0.5, -0.5, 0.5, 0.5], img);
  ok(deq(b2, [0, 0, 1, 1]),
    "左上越界 → 也推回来（且保持原大小）", JSON.stringify(b2));
}

console.log("== 区域框校验：拒绝必须给得出理由（why） ==");
{
  const img = IMG0;
  const spec = { minAspect: 1.2, maxAspect: 6, minArea: 0.004, maxArea: 0.75, pad: 0.015 };
  const why = (raw, sp = spec) => layout.sanitizeBox(raw, sp, img).why;
  ok(why(null) === "missing", "压根没答 → missing（与「答错被拒」必须能分开）");
  ok(why(undefined) === "missing" && why("") === "unparsable", "null/未定义 → missing；空串 → unparsable");
  ok(why("garbage") === "unparsable", "答了但看不懂 → unparsable");
  ok(/^too_small/.test(why([0.1, 0.1, 0.11, 0.11])), `太小的框 → too_small（${why([0.1, 0.1, 0.11, 0.11])}）`);
  ok(/^too_big/.test(why([0, 0, 1, 0.9])), "整屏那么大的框 → too_big");
  ok(/^aspect_lo/.test(why([0.4, 0.4, 0.5, 0.9])), "太窄的竖条 → aspect_lo");
  ok(/^aspect_hi/.test(why([0.1, 0.4, 0.9, 0.45])), "太扁的横条 → aspect_hi");
  const rc = layout.sanitizeBox([0.2, 0.1, 0.4, 0.15], { clamp: [0, 0.5, 1, 1] }, img);
  ok(rc.rejected && rc.why === "outside_clamp",
    "整块落在 clamp 之外 → outside_clamp（不许把碎片伪装成合法框）");
  // 面积按**外扩前**判：给一个离谱的小框配个大 pad，不许因此复活
  ok(/^too_small/.test(layout.sanitizeBox([0.5, 0.5, 0.52, 0.52], { pad: 0.2 }, img).why),
    "面积判在**外扩前**（小得离谱的框不能靠 pad 救活）");

  const good = layout.sanitizeBox([0.3, 0.7, 0.8, 1.0], REGIONS.deck, img);
  ok(!good.rejected && good.why === "ok", "合理的框 → 通过");
  ok(good.box[0] < 0.3 && good.box[1] < 0.7 && near(good.box[3], 1, 1e-9),
    "通过时按 pad **外扩**（宁大勿小）且仍在画面内", JSON.stringify(good.box));
}

console.log("== 解析模型输出：名字抖动容忍，答错的分得清 ==");
{
  const t1 = '```json\n{"regions":[{"name":"deck","box":[0.3,0.7,0.8,1.0]},'
    + '{"name":"hudXp","box":[0.0,0.09,0.26,0.26]}]}\n```';
  const r1 = layout.parseLayout(t1, SPECS, IMG0);
  ok(r1.ok && !!r1.regions.deck && !!r1.regions.hudXp, "正常输出 → 两块都解析出来");
  // ⚠️ 别写成 `r1.rejected.length === 0`（2026-09-26 加 `minimap` 时红过）：那句话的真实意图是
  //    "**答上来的那两个**没被误判成 missing"，而不是"注册表里每个区域都答了"。
  //    写死长度 = 每加一个区域这条就假红一次，而它红得毫无信息量。
  ok(!r1.rejected.some((x) => x.name === "deck" || x.name === "hudXp"),
    `答上来的 deck/hudXp 没被误判为 missing（${JSON.stringify(r1.rejected)}）`);
  ok(r1.regions.deck[0] < 0.3 && r1.regions.deck[3] <= 1, "框经过外扩/收拢仍合法");

  // 对象形式（`{"regions":{…}}`）
  const r2 = layout.parseLayout({ regions: { deck: [0.3, 0.7, 0.8, 1.0] } }, SPECS, IMG0);
  ok(r2.ok && !!r2.regions.deck, "regions 写成对象（name→box）也认");
  ok(r2.rejected.some((x) => x.name === "hudXp" && x.why === "missing"),
    "没答的区域记成 missing（不是静默忽略）");

  // 🔴 形状容忍（2026-09-26 真帧探针逼出来的）：**形状不对 ≠ 答案不对**。
  //    实测那次模型答的 `[669,709,1147,806]` 归一后是 [0.350,0.842,0.600,0.957]，
  //    正落在卡组栏上（真值 x0.375~0.666 / y0.859~1.0），却因为外面套着 `[]` 被整条丢掉。
  const shapes = [
    ['裸数组', '[{"name":"deck","box":[0.32,0.70,0.76,0.98]}]'],
    ['只答一个区域（不套 regions）', '{"name":"deck","box":[0.32,0.70,0.76,0.98]}'],
    ['裸数组 + 像素坐标', '[{"name":"deck","box":[669,709,1147,806]}]'],
  ];
  for (const [label, txt] of shapes) {
    const r = layout.parseLayout(txt, SPECS, IMG0);
    ok(!!r.regions.deck, `${label} → 仍能解析出 deck（${JSON.stringify(r.rejected)}）`);
  }
  // 像素坐标那一例要落在正确位置（不是只"没被拒"）。
  // ⚠️ 用**中心**比，不用四边：外扩（pad）只改大小不改中心，所以这条不受卡组那个区域
  //    自己的 pad 取值影响（实测 deck 的 pad 是 0.02，不是默认的 0.015 —— 第一版按四边比，
  //    偏差正好等于 pad，假红）。
  const pxR = layout.parseLayout('[{"name":"deck","box":[669,709,1147,806]}]', SPECS, IMG0);
  const cb = [(pxR.regions.deck[0] + pxR.regions.deck[2]) / 2, (pxR.regions.deck[1] + pxR.regions.deck[3]) / 2];
  ok(near(cb[0], 0.475, 0.003) && near(cb[1], 0.900, 0.003),
    `像素坐标被换算到正确位置（中心 ${cb.map((v) => v.toFixed(3)).join("/")}，期望 0.475/0.900）`);

  // 被 max_tokens **截断**的回复：整份 JSON 是坏的，但已写完整的那一项要救回来
  const trunc = '```json\n{"regions":[{"name":"deck","box":[0,415,1043,535]}';
  const rt = layout.parseLayout(trunc, SPECS, IMG0);
  ok(!!rt.regions.deck, `截断的回复仍救回 deck（${JSON.stringify(rt.rejected)}）`);
  ok(rt.rejected.some((x) => x.name === "hudXp" && x.why === "missing"),
    "截断里没写到的区域照样如实记 missing");
  // 连一项都没写全 → 才认输
  const rt2 = layout.parseLayout('{"regions":[{"name":"deck","box":[0,415,1', SPECS, IMG0);
  ok(!rt2.ok && rt2.rejected.every((x) => x.why === "unparsable"),
    "一项都没写完整 → unparsable（不许假装解析成功）");
  ok(!layout.salvagePairs("没有 JSON").length, "salvagePairs 对纯文本给空表（不炸）");

  // 名字抖动：模型常写成 DECK / hud_xp / "HUD XP"
  // ⚠️ 每个名字配一个**对该区域合法**的框，否则测到的是几何判据、不是名字匹配
  //    （第一版给两者共用一个框，结果被 clamp 拒掉 —— 卡组的物理范围是下半屏、HUD 是上半屏，
  //     根本没有"两者都合法的框"）。
  const DECK_BOX = [0.32, 0.70, 0.76, 0.98];
  const HUD_BOX = [0.0, 0.09, 0.26, 0.26];
  for (const [nm, want, box] of [
    ["DECK", "deck", DECK_BOX], ["deck", "deck", DECK_BOX],
    ["hud_xp", "hudXp", HUD_BOX], ["hud  xp", "hudXp", HUD_BOX], ["HudXp", "hudXp", HUD_BOX],
  ]) {
    const r = layout.parseLayout({ regions: [{ name: nm, box }] }, SPECS, IMG0);
    ok(!!r.regions[want] && r.unknown.length === 0, `名字抖动「${nm}」被认出来`,
      JSON.stringify({ regions: Object.keys(r.regions), unknown: r.unknown, rejected: r.rejected }));
  }

  const r3 = layout.parseLayout({ regions: [{ name: "inventory", box: [0.1, 0.1, 0.2, 0.2] }] }, SPECS, IMG0);
  ok(!r3.ok && r3.unknown.includes("inventory"), "没登记过的名字 → unknown（不硬塞）");
  ok(r3.rejected.length === SPECS.length, "两块都没答 → 都记 missing");

  const r4 = layout.parseLayout({ regions: [{ name: "deck", box: null }] }, SPECS, IMG0);
  ok(!r4.regions.deck && r4.rejected.some((x) => x.name === "deck" && x.why === "missing"),
    "模型明确给 null → 归入 rejected/missing（它说「没看见」）");

  const r5 = layout.parseLayout("模型今天不想输出 JSON", SPECS, IMG0);
  ok(!r5.ok && deq(r5.regions, {}) && r5.rejected.length === SPECS.length
    && r5.rejected.every((x) => x.why === "unparsable"),
    "整段非 JSON → 每个区域都记 unparsable（不是静默给一个空的 rejected）",
    JSON.stringify(r5.rejected));
  // 不变式：每个区域要么在 regions 里、要么在 rejected 里（日志里这两种情况必须分得开）
  const r6 = layout.parseLayout({ regions: [{ name: "deck", box: [0.3, 0.7, 0.8, 1.0] }] }, SPECS, IMG0);
  ok(SPECS.every((s) => !!r6.regions[s.name] || r6.rejected.some((x) => x.name === s.name)),
    "不变式：每个区域都能在 regions/rejected 里找到（不会有第三个下场）");
}

console.log("== 投票：单帧绝不采信 ==");
{
  const t = new layout.LayoutTracker({ need: 2, iou: 0.75 }).register(SPECS);
  ok(t.sourceOf("deck") === "registry" && !t.usedModel("deck"),
    "一次都没答过 → 用注册表兜底（source=registry）");
  ok(deq(t.boxOf("deck"), REGIONS.deck.fallback), "兜底框 == 注册表里的 fallback");
  ok(t.boxOf("nope") === null, "没登记的名字 → null（调用方保持自己的默认）");

  const box = [0.32, 0.70, 0.76, 0.98];
  const o1 = t.observe("deck", box);
  ok(!o1.promoted && o1.votes === 1, "第 1 帧只算 1 票");
  ok(t.sourceOf("deck") === "registry" && !t.usedModel("deck"),
    "**单帧不采信** —— 一帧抽风就会给出偏移的框，只有投票能纠偏");
  ok(deq(t.boxOf("deck"), REGIONS.deck.fallback), "这时给的仍然是兜底框");

  const o2 = t.observe("deck", box);
  ok(o2.promoted && o2.votes >= 2, "第 2 帧 IoU 一致 → 通过");
  ok(t.sourceOf("deck") === "model" && t.usedModel("deck"), "通过之后才采信（source=model）");
  ok(boxNear(t.boxOf("deck"), box, 1e-9), "采信的框 = 投票合成的框（两帧一样 → 就是它）",
    JSON.stringify(t.boxOf("deck")));

  // 稳住的框不许被单帧抽风带跑
  t.observe("deck", [0.02, 0.02, 0.30, 0.20]);
  ok(boxNear(t.boxOf("deck"), box, 1e-9), "已稳的框不会被一帧离谱框带跑");
  ok(t.sourceOf("deck") === "model", "离谱帧也不会把已稳的框打回兜底");
}

// 🔴 这一节对应 2026-09-26 的线上实测事故：deck **连着答对两次**却一直 `votes:0`，
//    整层静默停在注册表兜底（看起来只是"模型不太行"，实际是判据错了）。
console.log("== 粗框投票：卡 IoU 会让「两次都对」永远攒不够票（线上事故复现） ==");
{
  // 线上那两帧的形态：一次框住两排、一次只框住下排 —— 两个答案**都对**
  const BOTH = [0.30, 0.76, 0.78, 0.995];
  const ONE = [0.30, 0.76, 0.78, 0.88];

  // 旧判据（只卡 IoU）下的行为：把两个正确的答案判成不一致
  const old = new layout.LayoutTracker({ need: 2, iou: 0.75, contain: 0 });
  old.register(SPECS);
  old.observe("deck", BOTH);
  const o = old.observe("deck", ONE);
  ok(!o.promoted && o.votes === 1,
    `只卡 IoU → 两次**都答对**却永远只算 1 票（votes=${o.votes}）—— 这就是线上那个 votes:0`);

  // 现在的判据：同一块区域 → 通过，且合成的是**外接框**（盖住真区域）
  const t = new layout.LayoutTracker({ need: 2 }).register(SPECS);
  t.observe("deck", BOTH);
  const p = t.observe("deck", ONE);
  ok(p.promoted && p.votes === 2, "按 boxAgree → 两次答对就通过了");
  ok(t.sourceOf("deck") === "model", "于是真的用上模型框（source=model）");
  ok(boxNear(t.boxOf("deck"), BOTH), `合成的是外接框（两排），不是均值 —— ${JSON.stringify(t.boxOf("deck"))}`);
  // 均值会切掉下半排：真区域下沿 0.995，均值只有 0.9375 → 卡组第二排读不到
  const avg = layout.meanBox([BOTH, ONE]);
  ok(avg[3] < 0.96 && t.boxOf("deck")[3] > 0.99,
    `均值会把框切到 ${avg[3].toFixed(3)}（真区域到 0.995）→ 正是"裁"这个禁止动作；外接框保住了 0.995`);

  // 不沾边的两块 → 构不成一致，不会被外接成一个大饼
  const spec = { name: "fake", fallback: [0, 0, 1, 1], pad: 0, maxArea: 0.06 };
  const t2 = new layout.LayoutTracker({ need: 2 }).register([spec]);
  t2.observe("fake", [0, 0, 0.2, 0.2]);
  const q = t2.observe("fake", [0.5, 0.5, 0.7, 0.7]);
  ok(!q.promoted, "两块不沾边的框不会被外接成一个大饼");
  ok(deq(t2.boxOf("fake"), [0, 0, 1, 1]), "它退回注册表兜底");

  // 外接框的兜底闸：两个各自合法的框，外接起来可能远超该区域的 maxArea
  //（0.6×0.1 与 0.1×0.6 外接成 0.6×0.6 = 0.36，是 maxArea 的 6 倍）→ 必须退回真实答案
  const t3 = new layout.LayoutTracker({ need: 2 }).register([spec]);
  const flat = [0, 0, 0.6, 0.1], tall = [0, 0, 0.1, 0.6];
  const m = t3.mergeBoxes([flat, tall], "fake");
  ok(layout.boxArea(m) <= 0.06 + 1e-9 && (deq(m, flat) || deq(m, tall)),
    `外接大过头 → 退回面积居中的**真实答案**（实际面积 ${layout.boxArea(m).toFixed(3)}），不是合成出来的大饼`);
  // 正常情况（外接仍在 maxArea 内）必须真的取外接 —— 这是"盖住真区域"的保证
  ok(boxNear(t3.mergeBoxes([[0, 0, 0.2, 0.05], [0, 0.04, 0.2, 0.09]], "fake"), [0, 0, 0.2, 0.09]),
    "外接没超标时照常取最小外接框");
}

console.log("== 视口变化：整份作废（不做等比缩放） ==");
{
  const t = new layout.LayoutTracker({ need: 1 }).register(SPECS);
  t.setViewport([W0, H0]);
  t.observe("deck", [0.32, 0.70, 0.76, 0.98]);
  ok(t.sourceOf("deck") === "model", "先让它稳住（need=1）");
  t.setViewport([1280, 720]);
  ok(t.sourceOf("deck") === "registry", "视口一变 → 模型框整份作废，退回兜底");
  ok(deq(t.boxOf("deck"), REGIONS.deck.fallback), "作废之后给的还是那个 fallback 常量");
  ok(t.needsRefresh(), "作废之后会要求重新问一次模型");
  t.setViewport([W0, H0]);
  ok(t.sourceOf("deck") === "registry", "就算视口改回来也不复用（旧框已经丢了）");
}

console.log("== 闭环：模型框在框里认不出东西 → 撤掉重投 ==");
{
  const t = new layout.LayoutTracker({ need: 1, maxFails: 3 }).register(SPECS);
  t.observe("deck", [0.32, 0.70, 0.76, 0.98]);
  ok(t.sourceOf("deck") === "model", "先采信");
  ok(t.reportOutcome("deck", true).stale === false, "闭环成功 → 不动它");
  ok(t.reportOutcome("deck", null).fails === 1, "失败累计到 1");
  ok(t.reportOutcome("deck", undefined).fails === 2, "失败累计到 2（假值一律算失败）");
  const r = t.reportOutcome("deck", false);
  ok(r.stale === true && r.fails >= 3, "连续 3 次失败 → 判 stale");
  ok(t.sourceOf("deck") === "registry" && deq(t.boxOf("deck"), REGIONS.deck.fallback),
    "stale 之后立刻退回兜底框（先保功能，再重投）");
  ok(t.needsRefresh(), "并且要求重新问模型（攒新一轮票）");
  ok(t.observe("deck", [0.32, 0.70, 0.76, 0.98]).promoted === true, "重投后能再次生效");
  ok(t.reportOutcome("deck", false).stale === false,
    "重新生效后 fails 从 0 重新数（不会一上手就 stale）");
  // 兜底/未登记的区域被回报失败 → 必须是无害的 no-op，否则"没有模型"会把自己逼到 stale
  const t2 = new layout.LayoutTracker({ need: 1, maxFails: 2 }).register(SPECS);
  const before = JSON.stringify(t2.boxOf("hudXp"));
  for (let k = 0; k < 5; k++) t2.reportOutcome("hudXp", false);
  ok(JSON.stringify(t2.boxOf("hudXp")) === before && t2.sourceOf("hudXp") === "registry",
    "还没采信过模型框时，回报失败是无害 no-op");
}

console.log("== 记忆体：落盘 / 读回 / 视口不匹配就作废 ==");
{
  const files = {};
  const fakeFs = {
    async readFile(p) { if (!(p in files)) throw new Error("ENOENT"); return files[p]; },
    async writeFile(p, d) { files[p] = d; },
  };
  const P = "/tmp/ui-layout.json";
  const a = new layout.LayoutTracker({ path: P, fs: fakeFs, need: 1, viewport: [W0, H0] }).register(SPECS);
  await a.load();                                     // 第一次没有文件 → 正常
  a.setViewport([W0, H0]);
  a.observe("deck", [0.32, 0.70, 0.76, 0.98]);
  a.noteAttempt();
  ok(await a.save() === true && !!files[P], "有变化才写盘，且写得进去");
  ok(JSON.parse(files[P]).attempts === 1, "问过几次也落盘（配额要靠它）");
  ok(await a.save() === false, "没有新变化 → 不重复写盘（别每帧都写）");

  const b = new layout.LayoutTracker({ path: P, fs: fakeFs, need: 1, viewport: [W0, H0] }).register(SPECS);
  await b.load();
  ok(b.sourceOf("deck") === "model" && b.state.attempts === 1, "重启读回：框和配额都还在");
  ok(boxNear(b.boxOf("deck"), [0.32, 0.70, 0.76, 0.98], 1e-9), "读回的框与写的一致");

  const c = new layout.LayoutTracker({ path: P, fs: fakeFs, need: 1, viewport: [1280, 720] }).register(SPECS);
  await c.load();
  ok(c.sourceOf("deck") === "registry", "落盘的视口与本次不同 → 整份作废（不许信任跨分辨率的框）");

  const d = new layout.LayoutTracker({ path: "/tmp/none.json", fs: fakeFs, need: 1 }).register(SPECS);
  await d.load();
  ok(d.sourceOf("deck") === "registry", "没有落盘文件（首次运行）→ 正常走兜底");
  ok(await d.save() === false, "没有 path/fs 之外的变化 → save 不炸");
  const e = new layout.LayoutTracker({}).register(SPECS);
  ok(e.path === null && (await e.load()) === e && (await e.save()) === false,
    "完全不落盘也能用（测试/旁路场景）");
}

console.log("== 决定性性质：模型一次都没答对时，行为与「没有这一层」**逐字相同** ==");
{
  // ① 采信的框就是原常量（字面钉住，改常量会在这里红）
  const t = new layout.LayoutTracker({ need: 99 }).register(SPECS);
  ok(deq(t.boxOf("deck"), [0.30, 0.76, 0.78, 0.995]),
    `deck 兜底框 == [0.30,0.76,0.78,0.995]（实际 ${JSON.stringify(t.boxOf("deck"))}）`);
  ok(deq(t.boxOf("hudXp"), [0.0, 0.09, 0.26, 0.26]),
    `hudXp 兜底框 == [0.0,0.09,0.26,0.26]（实际 ${JSON.stringify(t.boxOf("hudXp"))}）`);
  ok(deq(t.boxOf("deck"), REGIONS.deck.fallback) && deq(t.boxOf("hudXp"), REGIONS.hudXp.fallback),
    "注册表 fallback 与上面钉住的值一致（两边必须一起改）");
}

console.log("== 分组：面板类区域不许把局内那两组的闸门拖死（2026-09-26） ==");
{
  // 为什么有这一节：区域层要往"写死的面板搜索框"扩（天赋节点 / 背包面板 / 花瓣详情），
  //   而那些区域**只在面板开着的那一帧才可能被模型答对** —— 游戏里绝大多数时间它们不在屏幕上。
  //   而原来的闸门（`needsRefresh` + 提问次数配额）都是**全局量**，于是会这样坏掉：
  //     永远拿不到票 → `needsRefresh()` 永远为真 → 每 regionRetryMs 就问一次 →
  //     两次撞上 `regionMaxAttempts` → **从此再也不问**，连 deck/hudXp 一起停，
  //     日志里只剩一个 `attempts: 2`，看起来像"问过了、没答对"。
  //   → 闸门必须按组分。这一节把那个坑钉死，顺便守住"不传组时的旧语义一个字没改"。
  const PANEL = { name: "talentPanel", group: "panel", fallback: [0.05, 0.2, 0.4, 0.95],
                  minArea: 0.01, maxArea: 0.3 };
  const TWO = [...SPECS, PANEL];

  ok(layout.DEFAULT_GROUP === "ingame", "默认组名 = ingame（不写 group 的区域都落这里）");
  ok(layout.groupOf(PANEL) === "panel" && layout.groupOf(SPECS[0]) === layout.DEFAULT_GROUP,
    "groupOf：带 group 的用它、不带的落到默认组");

  const t = new layout.LayoutTracker({ need: 2, iou: 0.75 }).register(TWO);
  // ⚠️ 别写成 `SPECS.map(s => s.name)`：现在注册表里有**不属于默认组**的区域（minimap），
  //    那样写等于把"分组"这个性质本身取消掉，这条断言就永远绿了。
  const INGAME = SPECS.filter((s) => layout.groupOf(s) === layout.DEFAULT_GROUP).map((s) => s.name);
  ok(deq(t.namesIn(null), t.names), "namesIn() 不传组 = 全部（旧语义逐字不变）");
  ok(deq(t.namesIn(layout.DEFAULT_GROUP), INGAME) && !t.namesIn(layout.DEFAULT_GROUP).includes("talentPanel"),
    "namesIn('ingame') 只有局内那几组，面板区域不在里面");
  // ★ 注册表的 `minimap` 也不许在里面：标题页那块小面板和局内那块大面板是**两套几何**，
  //   混进一个票池 → 它永远攒不到票（IoU 对不上）→ `needsRefresh('ingame')` 永久为真，
  //   两次就把 `regionMaxAttempts` 耗光 → `deck`/`hudXp` 一起停问（见 games.json 的 $groupComment）。
  ok(!t.namesIn(layout.DEFAULT_GROUP).includes("minimap"),
    "★ minimap 不在 ingame 组（两套几何 + 单独配额，把它混进来会拖死局内那两组）");
  ok(deq(t.specsIn(layout.DEFAULT_GROUP).map((s) => s.name), INGAME),
    "specsIn('ingame') 能直接喂 proposeLayout（一次只问这一组）");
  ok(deq(t.specsIn("panel").map((s) => s.name), ["talentPanel"]),
    "specsIn('panel') 能直接喂 proposeLayout（一次只问这一组）");
  // 两条一起：先是**性质**（去重 + 顺序 = 登记顺序，新增区域不该改变已有顺序），
  // 再是**实际清单**（把顺序钉死，加区域时必须在这里露个面、顺手确认一遍）。
  const registered = [...new Set(t.specList.map((s) => layout.groupOf(s)))];
  ok(deq(t.groups(), registered), "groups()：按登记顺序去重");
  // ⚠️ 清单里现在有 `deckcells`（2026-10-01 新增的模型定位通道）。它的位置（ingame 之后、
  //    minimap 之前）就是注册表里 deckCells 的相对次序 —— 加区域时这里会红，逼你确认归到哪一组。
  ok(deq(t.groups(), ["ingame", "deckcells", "minimap", "talent", "petals", "panel"]),
    "groups() 的实际顺序（注册表新增区域会在这里红，逼你确认归到哪一组）",
    `实际 ${JSON.stringify(t.groups())}`);
  ok(deq(t.specsIn(null), t.specList), "specsIn() 不传组 = 全部");

  // ★ 核心：局内那两组喂饱票之后，面板区域没票**不该**再要求提问
  for (let k = 0; k < 2; k++) {
    t.observe("deck", [0.30, 0.76, 0.78, 0.995]);
    t.observe("hudXp", [0.0, 0.09, 0.26, 0.26]);
  }
  ok(t.sourceOf("deck") === "model" && t.sourceOf("hudXp") === "model", "局内两组都已采信");
  t.state.lastAt = Date.now();        // 假装刚问过：不然 TTL 那一条会直接判 true，测不出分组
  ok(t.needsRefresh("ingame") === false,
    "★ 面板区域没票，needsRefresh('ingame') 仍为 false —— 分组存在的**全部**理由");
  ok(t.needsRefresh("panel") === true, "同一时刻 needsRefresh('panel') 为 true（那一组确实欠一次提问）");
  ok(t.needsRefresh() === true, "needsRefresh() 不传组 = 看全部 → true（不传组的语义没被改掉）");

  // 配额分账：面板那组问两次，不该动局内那组的配额
  t.noteAttempt("panel"); t.noteAttempt("panel");
  ok(t.attemptsIn("panel") === 2, "attemptsIn('panel') = 2");
  ok(t.attemptsIn("ingame") === 0, "★ 面板把配额用光，局内那组仍是 0（两边不互相抢）");
  ok(t.state.attempts === 2, "旧字段 state.attempts 仍在累加（别的调用方还读它）");
  ok(t.attemptsIn("nonexistent") === 0, "没记过的组 → 0（不炸）");

  // 落盘往返：配额丢了 = 每次重启都白问两轮
  const P2 = "/tmp/test-layout-groups.json";
  const mem = new Map();
  const memFs = {
    readFile: async (p) => { if (!mem.has(p)) throw new Error("ENOENT"); return mem.get(p); },
    writeFile: async (p, s) => { mem.set(p, s); },
  };
  const a = new layout.LayoutTracker({ path: P2, fs: memFs, need: 2, viewport: [W0, H0] }).register(TWO);
  a.noteAttempt("panel"); a.noteAttempt("panel");
  await a.save();
  const b = new layout.LayoutTracker({ path: P2, fs: memFs, need: 2, viewport: [W0, H0] }).register(TWO);
  await b.load();
  ok(b.attemptsIn("panel") === 2 && b.state.attempts === 2,
    "配额能落盘读回来（丢了 = 每次重启都白问两轮）");
}

console.log("== 端到端：卡组挪了家 ==");
{
  // 真帧 1px 级实测的卡组几何（**独立写一份**，探测层要能自己认出来）。
  // ⚠️⚠️ 首格中心目前是 **795.5 / 841.5**（2026-10-01 天赋刷新后整排右移了一个 pitch）；
  //    旧的 716 / 784.75 是刷新**之前**的位置。这里画哪一处，就必须按哪一处断言 ——
  //    画旧位置还期望读到真值，等价于"用新常量读旧帧"，正是线上 valid=8/10 那个 bug 的样子。
  const REAL_ROWS = [
    { cy: 724, x0: 795.5, pitch: 79.5, size: 69 },
    { cy: 794, x0: 841.5, pitch: 56.5, size: 49 },
  ];
  const GRASS = [69, 154, 92];       // 真帧实测草色：饱和度 85 < 100，不会被当成「格」
  // ⚠️ 每排 **5 格**（2026-10-01 天赋改版后实测：2×5，旧 UI 是 7+7=14）。
  //    这里画几格就必须按几格断言 —— 曾因画 7 格却只认 5 格，
  //    把「探测层认 5、测试期望 14」的矛盾留在红灯里好几天。
  const N_PER_ROW = 5;
  const cells = (dy) => REAL_ROWS.flatMap((g, r) =>
    Array.from({ length: N_PER_ROW }, (_, i) => ({ cx: g.x0 + i * g.pitch, cy: g.cy + dy, size: g.size, r, i })));
  const N_SLOTS = N_PER_ROW * REAL_ROWS.length;               // 10
  const slotsLabel = `${N_PER_ROW}+${N_PER_ROW}=${N_SLOTS}`;
  const drawDeck = (dy) => {
    const img = makeImg(W0, H0, GRASS);
    for (const c of cells(dy)) {
      rect(img, c.cx - c.size / 2, c.cy - c.size / 2, c.cx + c.size / 2, c.cy + c.size / 2, [16, 16, 16]);
      // 底色必须是**权威表认得**的颜色：探测层只认「格」，readDeck 只认表内底色
      const fill = (c.r === 0 && c.i === 0) ? [216, 216, 96] : [102, 47, 189];
      rect(img, c.cx - c.size / 2 + 3, c.cy - c.size / 2 + 3, c.cx + c.size / 2 - 3, c.cy + c.size / 2 - 3, fill);
    }
    return img;
  };
  /** 这一帧的卡组「整块往上挪 dy 像素」之后，模型会给出来的那种粗框（宁大勿小，外扩 10px）。 */
  const roiOf = (dy, pad = 10) => {
    const cs = cells(dy);
    const x0 = Math.min(...cs.map((c) => c.cx - c.size / 2));
    const x1 = Math.max(...cs.map((c) => c.cx + c.size / 2));
    const y0 = Math.min(...cs.map((c) => c.cy - c.size / 2));
    const y1 = Math.max(...cs.map((c) => c.cy + c.size / 2));
    return [(x0 - pad) / W0, (y0 - pad) / H0, (x1 + pad) / W0, (y1 + pad) / H0];
  };

  // ① 原位置：兜底常量带就该读得到（不回归）
  const imgHome = drawDeck(0);
  const homePlain = mon.readDeck(imgHome);
  ok(homePlain.probed === true && homePlain.ok && homePlain.valid === N_SLOTS,
    `原位置的卡组：探测成功且 ${slotsLabel} 格全读到（valid=${homePlain.valid}, why=${homePlain.geoWhy}）`);
  const homeRoi = mon.readDeck(imgHome, { roi: [0.30, 0.76, 0.78, 0.995] });   // 兜底当 roi 传进去
  ok(homeRoi.probed === homePlain.probed && homeRoi.valid === homePlain.valid
    && deq(homeRoi.geoBand, homePlain.geoBand),
    "把兜底框当 roi 传进去 → 与不传**完全一致**（这就是「退化等价」的行为版证明）",
    JSON.stringify([homeRoi.geoBand, homePlain.geoBand]));

  // ② 挪到上面去（UI 改版 / 窗口比例变了都会这样）
  const DY = -168;
  const imgMoved = drawDeck(DY);
  const plain = mon.readDeck(imgMoved);
  ok(plain.probed === false && !plain.ok && plain.valid === 0,
    `挪位后：常量带失手（probed=${plain.probed}, why=${plain.geoWhy}, valid=${plain.valid}）`);
  ok(plain.geoRoi === false, "没给 roi → geoRoi=false（事件里能看出用的是常量带）");

  const ROI = roiOf(DY);
  const fixed = mon.readDeck(imgMoved, { roi: ROI });
  ok(fixed.probed === true, `给上模型框 → 探测成功（why=${fixed.geoWhy}）`);
  ok(fixed.valid === N_SLOTS && fixed.ok, `给上模型框 → ${slotsLabel} 格全部读到（valid=${fixed.valid}）`);
  ok(fixed.geoRoi === true, "geoRoi=true（事件里能看出这次用的是模型框）");
  // 几何细节要看 deckGeometry 的返回值（readDeck 返回的 `rows` 是"每排找到几个"的统计）
  const geo = mon.deckGeometry(imgMoved, { roi: ROI });
  ok(geo.probed === true && geo.roi === true && geo.why === "probe",
    `deckGeometry 也认（why=${geo.why}, roi=${geo.roi}）`);
  const x0px = geo.rows?.[0] ? geo.rows[0].x0 * W0 : NaN;
  ok(near(x0px, 795.5, 8), `首格中心仍归位到真值 795.5（实际 ${x0px.toFixed(1)}）`,
    "归到旧值 716 说明常量过期：整排左移一格、最左那格压在草地上");
  // band 是"四舍五入到整像素"之后再回到比例的，所以容差给到半个像素（1/1910 ≈ 5e-4）
  ok(boxNear(geo.band, ROI, 0.002), "geoBand 就是这次用的那条带（排查靠它）", JSON.stringify(geo.band));
  // 🔴 决定性的一条（2026-09-26 抓到过真 bug）：**采样用的 y 必须是探测到的 556，不能是旧常量 724**。
  //    原来那句 `if (|y-常量y| > 0.4 格高) y = 常量y` 本意只是压掉横幅造成的 ≤6.5px 偏差，
  //    但卡组真搬家时偏移必然远超 0.4 格 → 它把**正确的位置**硬拉回旧常量：band 显示换了新带、
  //    读数却还是在老地方采样的 —— 整层形同虚设**且完全静默**。这条断言就是它的钉子。
  const ypx = geo.rows?.[0] ? geo.rows[0].y * H0 : NaN;
  ok(near(ypx, 556, 12), `采样 y 用的是探测到的位置（实际 ${ypx.toFixed(1)}，旧常量是 724）`,
    "被常量吸回去的话这里会是 724 —— 搜索带换了、采样点没换，等于没生效");
  const y1px = geo.rows?.[1] ? geo.rows[1].y * H0 : NaN;
  ok(near(y1px, 626, 12), `下排采样 y 也跟着走（实际 ${y1px.toFixed(1)}，旧常量是 794）`);

  // ③ 太窄的模型框必须被拒（缝探测装不下两排 → 必然 no_rows，还不如常量带）
  const narrow = mon.readDeck(imgMoved, { roi: [0.30, 0.76, 0.35, 0.80] });
  const nb = narrow.geoBand || [];
  ok(narrow.geoRoi === false && near(nb[0], 0.30, 1e-6) && near(nb[1], 640 / H0, 1e-6),
    `太窄的 roi 被拒 → 回落常量带（band=${JSON.stringify(narrow.geoBand)}）`);
  ok(nb.length === 4 && plain.geoBand && plain.geoBand.length === 4,
    "失败路径也带 band（否则事件里「到底用了哪条带」就成了谜）", JSON.stringify([nb, plain.geoBand]));

  // ④ 走完整链路：没有它 → 读不到；模型答对一次 → 立刻恢复
  const t = new layout.LayoutTracker({ need: 1, iou: 0.75 }).register(SPECS);
  const before = mon.readDeck(imgMoved, { roi: t.boxOf("deck") });
  // ⚠️ 判据从 `!ok` 改成 `!probed`（2026-10-01）：卡组几何现在有**跨帧记忆**（`__lastDeckRows`），
  //    上一帧刚在新位置数出过几何时，这一帧即使探测失败也会用记忆把 10 格读出来（`ok=true`）。
  //    那是**救场不是假成功**（位置是对的），但绝不许假装"这一帧数过" —— 所以"读不到"的
  //    信号点是 `probed=false`，不是 `ok=false`。闭环问询（daemon 的 needsRefresh/配额）
  //    本来就是 daemon 主动发起的，不吃这个信号，这里钉的就是"别把 stale 说成 probe"。
  ok(before.probed === false && t.sourceOf("deck") === "registry",
    "只有兜底框时：本帧没数出来（= 今天线上遇到 UI 改版的样子）");
  ok(before.ok === true ? before.probed === false : true,
    "stale 救场也不许冒称 probe：ok=true 的那几帧必然 probed=false"
    + `（ok=${before.ok} probed=${before.probed} valid=${before.valid}）`);
  t.observe("deck", ROI);
  const after = mon.readDeck(imgMoved, { roi: t.boxOf("deck") });
  ok(after.ok && after.probed && after.valid === N_SLOTS && t.sourceOf("deck") === "model",
    `模型答对一次 → 同一帧立刻 ${slotsLabel} 格**并且真的数过**（valid=${after.valid}, probed=${after.probed}）`);

  // ⑤ 🔴 "假成功"的破绽（2026-09-26 真帧实测）：模型常给一个**只框住半屏、压根没框到卡组**
  //    的粗框（实测 [0.03,0.50,1.0,0.87]，而卡组在 y 0.86~1.0）。当时 readDeck **静默回落
  //    静态常数** → 照样读出 14 格、`ok=true` —— 读数没错（是常数救的），但"这个框成了"
  //    是**假成功**：闭环再也纠不动它，UI 真改版那天它还会假装在工作，唯一破绽是 `probed:false`。
  //
  //    ⚠️ 2026-10-01 这条的性质变了（别照着旧注释去"修回假成功"）：卡组几何现在有跨帧记忆，
  //    而记忆那几排的 y 压根落在这个框外 → 同样的框现在得到的是**显式失败**
  //    （valid=0 / ok=false / probed=false），比当年更诚实。所以这里钉的是
  //    "框没框到 → 不许读出任何看起来像成功的结果"，判定放宽到
  //    `!(ok && probed)`：只要 `ok=true` 就必须是真探测，否则必须 `ok=false`。
  const loose = mon.readDeck(imgHome, { roi: [0.03, 0.50, 1.0, 0.87] });
  ok(!(loose.ok && loose.probed) && loose.valid === 0,
    `没框到卡组的粗框 → 不许读成成功（valid=${loose.valid} ok=${loose.ok} probed=${loose.probed}）`);
  ok(loose.geoWhy === "no_two_aligned_rows", `并如实报出失败原因（geoWhy=${loose.geoWhy} geoRoi=${loose.geoRoi}）`);
}

console.log("== 端到端：经验条挪了家 ==");
{
  const GRASS = [69, 154, 92];
  const drawBar = (img, x0, y0, w = 164, h = 18, ratio = 0.5) => {
    const x1 = x0 + w, y1 = y0 + h;
    rect(img, x0, y0, x1, y1, [16, 16, 16]);
    const ix0 = x0 + 3, ix1 = x1 - 3, iy0 = y0 + 3, iy1 = y1 - 3;
    rect(img, ix0, iy0, ix1, iy1, [16, 16, 16]);                       // 空槽
    rect(img, ix0, iy0, ix0 + (ix1 - ix0) * ratio, iy1, [224, 208, 96]); // 黄填充
    const mid = (ix0 + ix1) / 2;                                       // 等级文字（只占条高一部分）
    rect(img, mid - 15, iy0 + (iy1 - iy0) * 0.2, mid + 15, iy0 + (iy1 - iy0) * 0.8, [224, 224, 224]);
    return [x0, y0, x1, y1];
  };

  // ① 原位置（左上）：不传 roi 也要读得准（不回归）
  const imgHome = makeImg(W0, H0, GRASS);
  drawBar(imgHome, 114, 130, 164, 18, 0.5);
  const h1 = mon.readXp(imgHome);
  ok(h1.ok && near(h1.ratio, 0.5, 0.06), `原位置经验条：ratio=${h1.ok ? h1.ratio.toFixed(3) : h1.why}`);
  const h2 = mon.readXp(imgHome, { roi: [0.0, 0.09, 0.26, 0.26] });
  ok(h2.ok && near(h2.ratio, h1.ratio, 1e-9) && deq(h2.box, h1.box),
    "把兜底框当 roi 传进去 → 读数与框**逐字一致**（退化等价的行为版证明）",
    JSON.stringify([h2.box, h1.box]));

  // ② 挪到右边去（不只是换条带：还越过了「中心必须在左 1/4」这条常量框的兜底判据）
  const imgMoved = makeImg(W0, H0, GRASS);
  drawBar(imgMoved, 1050, 505, 164, 18, 0.5);
  const p1 = mon.readXp(imgMoved);
  ok(!p1.ok && p1.why === "no_bar" && p1.roi === false,
    `挪位后：常量框失手（why=${p1.why}）`);
  const XP_ROI = [1040 / W0, 495 / H0, 1224 / W0, 533 / H0];
  const p2 = mon.readXp(imgMoved, { roi: XP_ROI });
  ok(p2.ok && near(p2.ratio, 0.5, 0.08),
    `给上模型框 → 读到经验条且比例正确（ratio=${p2.ok ? p2.ratio.toFixed(3) : p2.why}）`);
  ok(p2.roi === true && deq(p2.box, [1040, 495, 1224, 533]), "roi 生效时事件里能看到（box/roi 字段）",
    JSON.stringify([p2.box, p2.roi]));
  // 太小的 roi 不采信（经验条本身就要 5.5%~14% 宽，框比它还窄就没戏）
  const p3 = mon.readXp(imgHome, { roi: [0.0, 0.09, 0.02, 0.10] });
  ok(p3.roi === false && p3.ok === h1.ok, "太小的 roi 被拒 → 回落常量框（读数不变）");

  // ③ 走完整链路
  const t = new layout.LayoutTracker({ need: 1 }).register(SPECS);
  ok(!mon.readXp(imgMoved, { roi: t.boxOf("hudXp") }).ok, "只有兜底框时：挪位帧读不到");
  t.observe("hudXp", XP_ROI);
  const after = mon.readXp(imgMoved, { roi: t.boxOf("hudXp") });
  ok(after.ok && near(after.ratio, 0.5, 0.08), "模型答对一次 → 立刻读到经验条");
}

console.log("== 真机夹具：带 roi 与不带 roi 必须一致（夹具不在就跳过） ==");
{
  const real = `${S}/ego-game-daemon/fixtures/deck/deck-12slot-2026-09-22.png`;
  if (existsSync(real)) {
    const pixels = await import(`${S}/ego-browser-core/scripts/pixels.mjs`);
    const img = pixels.decodePng(readFileSync(real));
    const a = mon.readDeck(img);
    // ⚠️⚠️ 这里**不再要求**「a.valid === b.valid」（2026-10-01 实测改的，别改回去假装一致）：
    //    传 roi 与不传 roi 走的**规则本来就不是同一条** —— `probeDeck` 里有两处
    //    `!roi` 条件的"与兜底常数互校"（把探测出的 y / x0 在偏差超阈值时拉回常量），
    //    那是 2026-09-26 真 bug 的刻意修复：卡组真搬了家时，"拉回旧常量"会把**正确位置**
    //    悄悄换回老地方（band 是新带、读数还是老格子，完全静默）。
    //    于是兜底帧靠常量救场能读满、带 roi 的帧信探测只读 8 格 —— 两条路结果不同是**设计**，
    //    不是回归。所以「兜底盒当 roi 的退化等价」这条性质由上面合成帧 ① 钉（那里两条都干净）；
    //    真机夹具这条只钉一句底线：**两条路径都不许空手**（否则 "/" 前面那个数会莫名变小）。
    const b = mon.readDeck(img, { roi: REGIONS.deck.fallback, minValid: 7 });
    ok(a.probed === true && b.probed === true,
      `真帧两条路径都探测成功（probed: a=${a.probed} b=${b.probed}）`,
      JSON.stringify([a.geoWhy, b.geoWhy]));
    ok(a.valid >= 8 && b.valid >= 8,
      `真帧都读到 ≥8 格（a=${a.valid} b=${b.valid}；2×5=10 是上限，旧 7+7 夹具只可能被读前 5 格）`,
      JSON.stringify([a.geoWhy, b.geoWhy, a.geoBand, b.geoBand]));
  } else console.log("  - 跳过：真机卡组夹具不存在");
}

console.log("== 接线：daemon 里这几根线一根都不能断（断了就是「功能静默失效」） ==");
{
  const src = readFileSync(`${S}/ego-game-daemon/scripts/daemon.mjs`, "utf8");
  const has = (re, label, extra = "") => ok(re.test(src), label, extra);
  has(/ego-ui-locate\/scripts\/layout\.mjs/, "导入 layout 模块");
  has(/new uiLayoutMod\.LayoutTracker\(/, "装配 LayoutTracker");
  has(/ui-layout\.json/, "落盘路径（重启后不用重新问）");
  has(/regionSpecsFromDef\(/, "区域规格来自注册表（不写死在 daemon 里）");
  has(/await layout\.load\(\)/, "启动时读回落盘的框");
  has(/layout\.setViewport\(\[img\.width, img\.height\]\)/, "每帧同步视口（变了要作废）");
  has(/layout\.state\.attempts = 0/, "**每次拉起重置配额**（否则问满 N 次之后这一层永久静默失效）");
  // ★ 2026-09-26：闸门按**组**分，而提问**一次只问一组**（面板类区域只在面板开着时能答对；
  //   minimap 那条在标题页/局内是两套几何，混进同一次提问会互相拆票）。两件事现在都收在
  //   `ensureLayoutGroup(group, markKey)` 一处实现，所以钉的是"它按参数里的组跑、且两组都跑到了"。
  has(/const ensureLayoutGroup = async \(group, markKey\)/,
    "闸门与提问收在一处，且只认**参数里的那一组**");
  has(/needsRefresh\(group\)/, "该不该问 = 看**这一组**欠不欠票（写 needsRefresh() 会被别的组拖死）");
  has(/specsIn\(group\)/, "提问时只把这一组的规格交给模型（一次只问一组）");
  has(/attemptsIn\(group\)/, "配额按组分账（不分账 = 面板区域耗光配额、局内那组一起停）");
  has(/ensureLayoutGroup\(UI_GROUP/, "局内那一组仍有自己的一次提问");
  has(/ensureLayoutGroup\(ZONE_GROUP/, "★ 小地图单独一次提问（不是塞进 ingame 那一次）");
  has(/noteAttempt\(group\)/, "提问时给**这一组**记配额");
  // 上面只钉了 `state.attempts`；分组配额是**另一个**字段，必须一起清零 ——
  // 不清的话它会从 ui-layout.json 读回上次的 2，然后跨重启永久静默失效（更狠的那一版）。
  has(/layout\.state\.groupAttempts = \{\}/, "**每次拉起重置分组配额**（不清 = 跨重启永久静默失效）");
  has(/unanswered:/, "ui_layout 带 unanswered —— 唯一能揭穿「被截断后只答了前几项」的信号");
  has(/event: "ui_layout"/, "发 ui_layout 事件（这是唯一能看出「模型到底答了什么」的地方）");
  has(/layout\.reportOutcome\(name, okA\)/, "闭环：把消费者的成败回报给 tracker（回报的是判过的 okA）");
  // 🔴 模型框"成功"必须意味着读数真的来自这个框，否则粗框的**假成功**会被记成好（见 ⑤ 节）
  has(/const okA = isOk\(a\)/, "先算 okA（模型框这一次到底算不算成功）");
  has(/a\?\.probed !== false/, "模型框成功要额外要求 probed 没被证伪（readXp 无此字段，不受影响）");
  has(/mon\.readXp\(img, \{ roi \}\)/, "readXp 走区域框");
  // （2026-09-27：`learned: hudColors` 那个「色号→稀有度」字典已删除，只剩 `roi`。
  //   删它的理由见 monitor.mjs 里那段 —— 它没有任何反对意见的来源，形状上是"越跑越准"、
  //   实际上是"越跑越脏"。替代物是 colorvec 的锚点。）
  // 🔴 卡组的 `readDeck` 调用点**同时带 roi 和 cells**（2026-10-01）：`cells` = 122B 直给的每格
  //    中心（主路），`roi` = 区域分类给的整块框（兜底）。旧断言只匹配 `{ roi }`，改完之后它
  //    会静默假绿 —— 源码级断言最怕这种"改了源码、测试还绿"。
  has(/mon\.readDeck\(img,\s*\{ roi,[\s\S]{0,120}cells \}/, "readDeck 同时收 roi（兜底）与 cells（模型每格中心，主路）");
  has(/regionSrc/, "事件里带 regionSrc（一眼看出用的是模型框还是兜底框）");
  has(/uiRegions: layout\.snapshot\(\)/, "汇总里带区域快照（排查用）");
  // 🔴 诊断字段（2026-09-26 线上教训）：只记 `got` 的名字时，「答对了却 votes:0」无从解释。
  has(/observed/, "ui_layout 事件带 observed：这一帧实际投进去的框 + 票数 + 有没有过闸");
  has(/promoted/, "observed 里带 promoted（分得清「票不够」和「压根没投进去」）");
  has(/raw: String\(r\.text/, "事件带模型原话（截断）—— 否则 unparsable / missing / unknown 只能猜");
  // `readRegion` 的兜底必须**当帧**生效：模型框读不到时立刻用兜底框重读一次
  has(/const fb = layout\.fallbackOf\(name\)/, "模型框当帧失败 → 立刻用兜底框重读一次");
  // ⚠️ 数值型开关必须用 `> 0 ? … : 默认`（daemon.sh 用字符串插值只能给具体值，没设的项会
  //    被透传成 0，而 `0 ?? 90000` 是 0 → "每帧都问一次模型"）。
  ok(!/cfg\.regionRetryMs \?\?/.test(src) && /Number\(cfg\.regionRetryMs\) > 0/.test(src),
    "regionRetryMs 用 `> 0 ? … : 默认`（`??` 会把透传来的 0 当成「每帧都问」）");
  ok(!/cfg\.regionMaxAttempts \?\?/.test(src) && /Number\(cfg\.regionMaxAttempts\) > 0/.test(src),
    "regionMaxAttempts 同理");

  // 开关要一路透到 cfg —— daemon.sh 自己写着"新增 cfg 项必须在这里透传，否则永远是 undefined"
  const sh = readFileSync(`${S}/ego-game-daemon/scripts/daemon.sh`, "utf8");
  const ap = readFileSync(`${S}/ego-game-daemon/scripts/autopilot.sh`, "utf8");

  // 🔴 顺带钉住一个真实踩过的坑：daemon.sh 生成 cfg 用的是**未加引号的 heredoc**
  //    （cat > "$TMP" <<EOF），正文里的**反引号会被 shell 当命令替换执行** ——
  //    注释被吃掉，还往 stderr 吐 "?: command not found"（实测 `> 0 ? … : 默认` 被吃掉后
  //    那句话变成"里那三处是 ，别改成 ，"）。所以 heredoc 正文**一个反引号都不许有**。
  {
    const m = sh.match(/<<EOF\n([\s\S]*?)\nEOF\n/);
    const body = m ? m[1] : "";
    ok(body.length > 0, "能切出 daemon.sh 的 cfg heredoc 正文（切不出说明生成方式变了）");
    const bad = body.split("\n").filter((l) => l.includes("`"));
    ok(bad.length === 0, "cfg heredoc 正文里没有反引号（会被 shell 当命令替换吃掉）",
      bad.map((l) => l.trim().slice(0, 60)).join(" | "));
  }
  ok(/--region-classify\)/.test(sh), "daemon.sh 认得 --region-classify");
  for (const k of ["regionClassify", "regionVotes", "regionRetryMs", "regionMaxAttempts"])
    ok(new RegExp(`${k}:`).test(sh), `daemon.sh 把 ${k} 透传进 cfg（漏了就永远是 undefined）`);
  ok(/^REGION_CLASSIFY="on"/m.test(ap),
    "autopilot.sh 顶部给了默认值（无人值守挂机真正生效的是这一份）");
  ok(/--region-classify "\$\{REGION_CLASSIFY/.test(ap), "autopilot.sh 把开关传给 daemon.sh");

  // ---------------------------------------------------------------- 低频 + 大模型（2026-09-26 定调）
  // 用户定调原文：「降低区域分类层的使用频率，提高模型大小」。
  // 为什么这两件事要**一起**钉：单看任何一半都能过，合起来才是意图 ——
  //   只把模型换大、频率不动 → 每 90s 问一次 122B，一次 14~18s，等于把一条慢路接进主循环；
  //   只把频率降下来、模型不动 → 3b 的答案方差极大（deck 0/4），问 2 次更攒不够票。
  console.log("== 低频 + 大模型：这一层单独用强模型，且默认 2 次 / 10 分钟 ==");
  has(/const regionProviderName/, "解析 regionProvider（这一层可以有独立的模型）");
  has(/vlm\.resolveProvider\(regionProviderName\)/, "按名字从 providers.json 解析（不在这里写死 URL/model）");
  has(/resolve_failed:/, "解析失败要说出来（不许静默降级成「用错模型还看不出来」）");
  has(/event: "ui_layout_provider"/, "解析失败发 ui_layout_provider 事件");
  has(/none\|off\|-/, "`none`/`off`/`-` = 显式「走主 provider」（shell 的 `:-` 会把空串吃掉，只能靠哨兵值）");
  has(/model: regionProvider\.model, providerNote: regionProviderNote/, "ui_layout 事件记下**这次是哪个模型答的**（否则改配置等于盲改）");
  has(/proposeLayout\(vlm, regionProvider,/, "实际用 regionProvider 发问");
  has(/router: !regionProviderName/, "指定了 provider 就关掉 router（否则会被随机路由到弱模型）");
  // 🔴 默认值就是意图本身：有人改回 8 / 90000 等于把玩家的定调改回去了
  ok(/: 600000/.test(src), "regionRetryMs 默认 **600000**（10 分钟一次）—— 不是 90000");
  ok(/Number\(cfg\.regionMaxAttempts\) > 0 \? Number\(cfg\.regionMaxAttempts\) : 2\b/.test(src),
    "regionMaxAttempts 默认 **2** —— 不是 8");
  has(/const regionTimeoutMs = Number\(cfg\.regionTimeout\) > 0/, "regionTimeout 也是 `> 0 ? … : 默认`（大模型慢要能单独放大）");
  has(/regionTimeoutMs > 0 \? \{ timeoutMs: regionTimeoutMs \}/, "regionTimeout 只在实际给了值时才塞进 callOpts");

  // 开关要一路透到 cfg（daemon.sh 那一份）
  ok(/--region-provider\)/.test(sh), "daemon.sh 认得 --region-provider");
  ok(/--region-timeout\)/.test(sh), "daemon.sh 认得 --region-timeout");
  for (const k of ["regionProvider", "regionTimeout"])
    ok(new RegExp(`${k}:`).test(sh), `daemon.sh 把 ${k} 透传进 cfg（漏了就永远是 undefined）`);

  // ---------------------------------------------------------------- 等级读数改由识别器给真值（2026-09-26）
  // 起因是用户点题「用大模型替换别的固定像素的判断」时，我先去数了热点 —— 结果第一名
  // **方向正好相反**：`level_up_rejected` 230 次、`stats.level` 里 43% 是同一个误读
  // （florr 的像素风字体把 `8` 写成 3B 认不出的样子，真值 28 被稳定答成 23）。
  // 所以这一处不是"把像素判断换成模型"，而是"**把模型的读数换成识别器**"。
  // 本节钉的是"模型降级成兜底"而不是"模型被删掉"：识别器读不出时必须还能退回模型。
  console.log("== 等级：真值来自识别器，模型读数降级成兜底 ==");
  has(/mon\.readLevel\(img, \{ barBox: run\.barBox, prev: prevLevel \}\)/, "记账处用识别器读等级（锚点 = 经验条）");
  has(/const levelOcrOn = cfg\.levelOcr !== false && cfg\.levelOcr !== "off"/, "有独立开关（JS 的 false 与 shell 的 \"off\" 都认）");
  has(/const modelLevel = mon\.parseLevelText\(st\.level\)/, "模型的 stats.level 仍要洗出来当兜底");
  has(/const seen = pick\.level;/, "**识别器优先、模型兜底**的具体选法在 monitor.pickLevelRead 里（纯函数，可离线测）");
  has(/mon\.pickLevelRead\(\{ ocr: ocrLevel, model: modelLevel, closed: lvClosed, from: prevLevel \}\)/,
    "选择层带上「右边界证据」与「有没有基线」（三位数误读的唯一分界线）");
  has(/lvClosed = lv\.closed \|\| 0/, "右边界证据来自 readLevel 的 closed（票里有没有「级」被认出来的证据）");
  has(/const cls = mon\.classifyLevelRead\(\{ from, seen, src: seenSrc, repeats: streak \}\)/,
    "记账策略也走纯函数（「误读污染整轮」那条链才能离线复现）");
  has(/const streak = seen != null && levelRejectStreak\.value === seen \? levelRejectStreak\.count \+ 1 : 1/,
    "「同一个读数连续被拒几次」要跨帧算出来（基线自锁的出口只认这个证据）");
  has(/levelRejectStreak = reject \? \{ value: seen, count: streak \} : \{ value: null, count: 0 \}/,
    "读数一变就把连击归零（攒不出连续 3 次 = 那条出口不会被抖动触发）");
  has(/forced: cls\.forced === true/, "level_resync 要分得清「漏读」和「基线本来就是错的」（forced）");
  ok(!/typeof st\.level === "number"/.test(src),
    "不再用 typeof 卡 `stats.level`（实测 3b 多数时候回字符串「14级」，会被整个静默丢掉）");
  has(/event: "level_model_mismatch"/, "两边读数不一致要有事件（那 43% 误读的直接证据）");
  has(/event: "level_resync"/, "真值跳级 → level_resync（重新对齐）");
  has(/event: "level_ocr_suspect"/, "无基线时的三位数误读 → level_ocr_suspect（止损留痕，事后能数出发生率）");
  has(/const resync = cls\.action === "resync"/, "重新对齐只走 classifyLevelRead 那一档（跳幅上界在那边）");
  has(/const reject = cls\.action === "reject"/, "拒收也只走那一档");
  has(/why: rejectWhy, jump: from != null \? seen - from : null/, "拒收事件带 why + 跳幅（两种成因差两个数量级，日志里一眼分开）");
  has(/if \(!reject\) \{[\s\S]{0,700}?prevLevel = seen;/, "被拒的值不推进 prevLevel（基线只跟采信过的值走）");
  has(/if \(run\.bestLevel == null \|\| seen > run\.bestLevel\) run\.bestLevel = seen;[\s\S]{0,80}?prevLevel = seen;/,
    "startLevel / lifeStartLevel / bestLevel 也只在采信后才写（旧代码无条件写 → 一次误读就能把 bestLevel 抬到三位数）");
  has(/event: "level_up", from, to: seen/,
    "level_up 的 from 用**旧值快照**（写 prevLevel 会得到 from === to，历史上所有升级事件都看不出起点）");
  has(/suspects: levelSuspects/, "summary 里带 suspects（无基线时被拦下的次数）");
  has(/levelOcr: \{/, "summary 里带 levelOcr 对账表（tried/ok/miss/mismatch/resyncs/suspects）");

  // ---- 源码级：**累加变量必须在本文件里声明过** ----------------------------------
  // 为什么必须有这一条（2026-09-26，代价是"下次启动 100% 全步失败"）：
  //   `levelOcrTried/levelOcrOk/levelOcrMiss/levelOcrErrors/levelModelMismatch/levelResyncs` 这六个
  //   计数器一度**只有使用、没有声明**（同一批里两次 Edit 相互覆盖，第二处把第一处盖掉了）。
  //   后果不是"少记一个数"：ES module 是严格模式，`levelOcrTried += 1` 抛 `ReferenceError`，
  //   被外面的 try 吞掉、catch 里 `levelOcrErrors += 1` 再抛一次 → **局内每一步都失败**。
  //   而当时 229 项源码级断言 + 18 套离线闸门**全绿** —— 因为没有任何一条真的执行 daemon.mjs。
  //   所以这里按"复合赋值的目标"逐个回查声明：`X += …` 里的自由变量必须在文件里被
  //   `let/const/var` 声明过（含逗号列表），或是函数/catch 的参数。
  {
    const code = src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^[ \t]*\/\/[^\n]*$/gm, " ");
    const declared = new Set();
    const addIfPlain = (nm) => { const t = nm.split("=")[0].trim().replace(/^[{[\]\s]+|[}\][\s]+$/g, ""); if (/^[A-Za-z_$][\w$]*$/.test(t)) declared.add(t); };
    for (const m of code.matchAll(/^[ \t]*(?:let|const|var)\s+([^;\n]+)/gm)) for (const c of m[1].split(",")) addIfPlain(c);
    for (const m of code.matchAll(/(?:function\s*\w*\s*|catch\s*)\(([^)]*)\)/g)) for (const c of m[1].split(",")) addIfPlain(c);
    for (const m of code.matchAll(/^import\s+([A-Za-z_$][\w$]*|\{[^}]*\})/gm)) for (const c of m[1].replace(/[{}]/g, ",").split(",")) addIfPlain(c);
    const bad = new Set();
    for (const m of code.matchAll(/^[ \t]*([A-Za-z_$][\w$]*)\s*(?:\+=|-=|\*=|\/=|%=)/gm)) if (!declared.has(m[1])) bad.add(m[1]);
    ok(bad.size === 0, `没有"累加变量从未声明"（漂了 = 局内每步抛 ReferenceError）：${[...bad].join(", ") || "无"}`);
    // 反向：这几个计数器**既要有声明、又要进 summary** —— 只加不报 = 跑完一轮没有任何证据可对账
    // （上一版就是"声明丢了"，所以"声明"这一半必须单独查；`code` 里已去注释，不怕注释里提过名字）。
    const sumStart = code.indexOf("levelOcr: {");
    const report = sumStart >= 0 ? code.slice(sumStart, sumStart + 400) : "";
    const mustReport = ["levelOcrTried", "levelOcrOk", "levelOcrMiss", "levelOcrErrors",
                        "levelModelMismatch", "levelResyncs", "levelSuspects"];
    const missing = mustReport.filter((n) =>
      !new RegExp(`^[ \\t]*let\\s+[^;\\n]*\\b${n}\\b`, "m").test(code) || !report.includes(n));
    ok(missing.length === 0, `等级读数计数器既要有声明、又要进 summary（缺：${missing.join(", ") || "无"}）`);
    // 同一把尺子量**区域名**的四个计数器（2026-09-26：区域名改「识别器优先、模型兜底」时加的）。
    // 这四个是同一个坑的第二批：声明和用处分两次落盘，第二次 Edit 会把第一次盖掉。
    const zStart = code.indexOf("zoneOcr: {");
    const zreport = zStart >= 0 ? code.slice(zStart, zStart + 300) : "";
    const zMust = ["zoneOcrTried", "zoneOcrOk", "zoneOcrMiss", "zoneOcrErrors"];
    const zMissing = zMust.filter((n) =>
      !new RegExp(`^[ \\t]*let\\s+[^;\\n]*\\b${n}\\b`, "m").test(code) || !zreport.includes(n));
    ok(zMissing.length === 0, `区域名计数器既要有声明、又要进 summary（缺：${zMissing.join(", ") || "无"}）`);
  }
  ok(/--level-ocr\)/.test(sh), "daemon.sh 认得 --level-ocr");
  ok(/levelOcr:/.test(sh), "daemon.sh 把 levelOcr 透传进 cfg（漏了就永远是 undefined）");
  ok(/^LEVEL_OCR="on"/m.test(ap), "autopilot.sh 顶部给了默认值（无人值守真正生效的是这一份）");
  ok(/--level-ocr "\$\{LEVEL_OCR/.test(ap), "autopilot.sh 把开关传给 daemon.sh");
  ok(/^REGION_PROVIDER="local-region"/m.test(sh), "daemon.sh 顶部默认指向 local-region（= 122B）");
  ok(/^REGION_PROVIDER="local-region"/m.test(ap), "autopilot.sh 顶部默认也指向 local-region");
  ok(/--region-provider "\$\{REGION_PROVIDER/.test(ap), "autopilot.sh 把 --region-provider 传给 daemon.sh");
  // ⚠️ 这两处默认值必须一致：无人值守跑的是 autopilot.sh 那份，单轮调试跑的是 daemon.sh 那份。
  //   不一致 = 「在 WorkBuddy 里验证通过、在线上跑的是另一套」。
  const provOf = (t) => (t.match(/^REGION_PROVIDER="([^"]*)"/m) || [])[1];
  ok(provOf(sh) === provOf(ap), `两处 REGION_PROVIDER 默认值一致（都是 ${provOf(sh)}）`);

  // providers.json：local-region 指向 122B，而每步决策用的 local-tailscale 仍是 3b
  const pj = JSON.parse(readFileSync(`${S}/ego-vlm-decide/providers.json`, "utf8"));
  const provs = pj.providers || pj;
  ok(provs["local-region"]?.model === "qwen3.5-122b",
    `providers.json 的 local-region.model == qwen3.5-122b（实际 ${provs["local-region"]?.model}）`);
  ok(provs["local-tailscale"]?.model === "qwen2.5vl:3b",
    "每步决策那条仍然停在 qwen2.5vl:3b（122B 只走区域分类这条慢路）");
}

// ── 「每格中心点」通道（2026-10-01 用户定调「不要根据像素识别，直接让 122B 定位」）────
//
// 为什么必须**单独一条通道**、不能并进 `proposeLayout`：
//   `parseLayout` 只认 4 元组框，而槽位几何答案是"每排一串 x 中心 + 一排 y" —— 拿去喂它，
//   点列会被当成「坐标对」凑成一个假框，产出的是**看起来正常、实际是假几何**的东西。
//   所以这一段的断言钉的是三条性质：
//     ① **形状隔离**：点列走 `parseDeckCells` 那条路，绝不被 4 元组解析器拆成框；
//     ② **不许半途采信**：少一排、格数不对、抖动过大都不许攒出稳票；
//     ③ **闭环**：在这套几何上真的采不到底色 → 撤票回兜底（否则它会一直稳着不动）。
console.log("== deckCells：122B 直给的每格中心点（独立通道）==");
{
  const CELL_SPEC = layout.deckCellsSpecFromDef(REG);
  ok(!!CELL_SPEC, "games.json 里有 ui.regions.deckCells（没有这一层就整体 no-op）");
  ok(CELL_SPEC && typeof CELL_SPEC.desc === "string" && CELL_SPEC.desc.includes("中心点"),
    "desc 把「报每格中心」说清楚了（说「框」的话模型会报方框）");
  ok(CELL_SPEC && CELL_SPEC.group === "deckcells", `独立分组（实际 ${CELL_SPEC && CELL_SPEC.group}）`);
  ok(deq(layout.deckCellsSpecFromDef({}), null) && deq(layout.deckCellsSpecFromDef({ ui: {} }), null),
    "没有 deckCells 的游戏 → null（调用方 no-op）");
  ok(deq(layout.deckCellsSpecFromDef({ ui: { regions: { deckCells: "oops" } } }), null),
    "规格不是对象 → null（别让 desc 缺失的脏数据混进来）");

  // 提示词：只问"每格中心"，而且要明说别报方框/边角/缝
  const prompt = layout.buildDeckCellsPrompt(CELL_SPEC, { context: "补充上下文" });
  ok(prompt.includes(CELL_SPEC.desc), "提示词带上注册表里那版 desc（desc 是唯一事实来源）");
  ok(/0~1/.test(prompt) && /别报像素|0~1 的小数/.test(prompt), "提示词要求 0~1 小数（122B 会混着报像素）");
  ok(/正中间/.test(prompt) && /方框/.test(prompt), "提示词点明要格心、别报方框");
  ok(prompt.includes("补充上下文") && layout.buildDeckCellsPrompt(CELL_SPEC).indexOf("补充") < 0,
    "context 拼进去、不传就不拼");

  // 解析：真机会撞的抖动形状，逐条容忍
  const img = makeImg(1910, 842);
  const good = [{ y: 724 / 842, cells: [0.416, 0.458, 0.5, 0.542, 0.584] },
                { y: 794 / 842, cells: [0.441, 0.47, 0.5, 0.53, 0.559] }];
  ok(layout.parseDeckCells({ rows: good }, CELL_SPEC, img).ok === true, "标准两排 → 采信");
  ok(deq(layout.parseDeckCells(good, CELL_SPEC, img).rows.map((r) => r.cells).map((c) => c[0]),
    [0.416, 0.441]), "裸数组也认（模型偶尔不包 rows）");
  ok(layout.parseDeckCells([{ cy: 0.86, xs: [0.6, 0.4, 0.5] }, { y: 0.94, points: [0.5, 0.5, 0.5] }],
    CELL_SPEC, img).rows[0].cells[0] === 0.4, "行/列键名都容忍（cy/xs/points）");
  ok(deq(layout.parseDeckCells([{ y: "0.86", cells: ["0.42", "0.44", "0.46"] }, { y: "0.94", cells: [0.5, 0.5, 0.5] }],
    CELL_SPEC, img).rows[0].cells, [0.42, 0.44, 0.46]), "字符串数字 → 数字");
  ok(layout.parseDeckCells([{ y: 0.86, cells: [{ x: 0.5 }, { x: 0.3 }, { x: 0.4 }] }, { y: 0.94, cells: [0.5, 0.5, 0.5] }],
    CELL_SPEC, img).rows[0].cells[0] === 0.3, "点对象 {x:…} 也认");
  // 🔴 报像素这条是真机踩过的：122B 有时给 795.5 这种像素值
  ok(near(layout.parseDeckCells([{ y: 0.86, cells: [795.5, 875, 954] }, { y: 0.94, cells: [841, 898, 954] }],
    CELL_SPEC, img).rows[0].cells[0], 795.5 / 1910, 1e-6), "报像素（>1.5）→ 除以视口");
  ok(near(layout.parseDeckCells([{ y: 724, cells: [795, 875, 954] }, { y: 794, cells: [841, 898, 954] }],
    CELL_SPEC, img).rows[0].y, 724 / 842, 1e-6), "y 报像素 → 除以视口高");
  ok(deq(layout.parseDeckCells([{ y: 0.86, cells: [0.5, 0.3, 0.4] }, { y: 0.94, cells: [0.5, 0.5, 0.5] }],
    CELL_SPEC, img).rows[0].cells, [0.3, 0.4, 0.5]), "点序乱着给 → 强制升序（后面的间距校验靠它）");
  // 拒：情形都是"给了假几何"，宁可回落兜底像素也不要硬采
  const rej = layout.parseDeckCells;
  ok(rej([{ y: 0.86, cells: [0.4, 0.5] }], CELL_SPEC, img).rowsRejected[0]?.why?.startsWith("too_few_cells"),
    "少于 3 格 → 拒（半格图标凑出来的假缝）");
  ok(rej([good[0]], CELL_SPEC, img).ok === false && rej([good[0]], CELL_SPEC, img).rowsRejected.length > 0,
    "只给一排 → 整体不采信（宁可漏一半，不要错一半）");
  ok(rej({ rows: [] }, CELL_SPEC, img).ok === false, "rows:[] → 不采信（不在对局中）");
  ok(rej([{ y: 0.86, cells: [0.4, 0.5, 0.6] }, { y: 0.94, cells: [0.5, 0.5, 0.5] }], CELL_SPEC, img).rows.length === 2
    && rej([{ y: 0.86, cells: [0.4, 0.5, 0.6] }], CELL_SPEC, img).rows.length === 1, "不采信 ≠ 把行全扔了（已解析的行仍带出去）");
  // 🔴 y 越界必须**真的拒掉**：曾经这条判据写在 push **之后**（死代码）—— 一行进了 rows、
  //    行数照样凑够 2、`ok` 照样 true，`rowsRejected` 里却多一条永远没人看的 y_out_of_range。
  //    判据是"两种读法都不落画面内"：0~1 读法（v ≤ 1）与"报像素"读法（v ≤ 视口高）。
  const oob = rej([{ y: 2000, cells: [0.4, 0.5, 0.6] }, { y: 0.94, cells: [0.5, 0.5, 0.5] }], CELL_SPEC, img);
  ok(oob.ok === false && oob.rows.length === 1 && oob.rowsRejected[0]?.why?.startsWith("y_out_of_range"),
    "y 既不像 0~1、除完也不在画面内 → 拒（且整份不采信）", JSON.stringify([oob.ok, oob.rows.length, oob.rowsRejected]));
  // ⚠️ 边界说明（别照着"1.8 就该被拒"去改代码）：`y:1.8` 在 1910×842 上**两种读法都成立**
  //    （1.8 是越界的 0~1 值，但 1.8/842=0.002 是个画面内的坐标）—— 解析器无法区分
  //    "模型把 1.8 当小数写错"和"模型报 1.8px"，硬判哪一种是**替模型做假设**。
  //    这类畸形值不该在解析层兜：`modelRowsToGeometry` 的「|Δy| > 0.03 → 拒」那道闸会拦住它。
  ok(rej([{ y: 0.002, cells: [0.4, 0.5, 0.6] }, { y: 0.94, cells: [0.5, 0.5, 0.5] }], CELL_SPEC, img).rows.length === 2,
    "两种读法都成立的值（1.8 → 0.002）留给下游那道 y 闸判，不在解析层硬拒");
  ok(rej("这不是 JSON", CELL_SPEC, img).rowsRejected[0]?.why === "unparsable", "纯垃圾文本 → unparsable");
  ok(rej([{ y: 2000, cells: [0.4, 0.5, 0.6] }, { y: 0.94, cells: [0.5, 0.5, 0.5] }], CELL_SPEC, img).rows.length === 1,
    "y 越界那行被拒、另一行留下（逐行判，不连带）");

  // 合成：逐位置取中位数（单票抖动进不来，也不会像均值那样把"少一格"平均成半真半假）
  const merged = layout.medianCells([
    [{ y: 0.860, cells: [0.40, 0.46, 0.50, 0.54, 0.58] }],
    [{ y: 0.860, cells: [0.42, 0.46, 0.50, 0.54, 0.58] }],
    [{ y: 0.862, cells: [0.41, 0.46, 0.50, 0.54, 0.58] }],
  ]);
  ok(near(merged[0].y, 0.860, 1e-9) && near(merged[0].cells[0], 0.41, 1e-9), "中位数：抖动被吸收、真值留住");
  // 格数不齐：按**最短那排**切齐，绝不补格（补出来的格中心是小数平均出来的假点）
  const ragged = layout.medianCells([
    [{ y: 0.86, cells: [0.10, 0.20, 0.30] }, { y: 0.94, cells: [0.40, 0.50] }],
    [{ y: 0.86, cells: [0.12, 0.22, 0.32] }, { y: 0.94, cells: [0.42, 0.52] }],
  ]);
  ok(ragged.length === 2 && ragged[0].cells.length === 3 && ragged[1].cells.length === 2,
    "每排各自按**自己**的格数切齐（上排 3 格、下排 2 格）",
    JSON.stringify(ragged.map((r) => r.cells.length)));
  ok(ragged.every((r) => r.cells.every((v) => Number.isFinite(v))), "切齐后不留 undefined/NaN");
  ok(deq(layout.medianCells([]), []), "空票 → 空（别抛）");

  // 投票：与框投票是两套判据（点列没有 IoU 可言）
  const t = new layout.LayoutTracker({ need: 2 });
  t.register(SPECS).register([{ ...CELL_SPEC, name: "deckCells" }]);
  ok(t.groups().includes("deckcells"), "deckCells 独占一个组（攒不到票不占 ingame 那 2 次配额）");
  ok(t.namesIn("deckcells").join() === "deckCells", "组内只有它自己");
  ok(t.namesIn("ingame").indexOf("deckCells") < 0, "不与局内那组混在一起");
  const v1 = t.observeCells("deckCells", [
    { y: 0.86, cells: [0.4165, 0.458, 0.5, 0.5415, 0.583] }, { y: 0.9435, cells: [0.441, 0.47, 0.5, 0.529, 0.559] }]);
  ok(v1.promoted === false && v1.votes === 1, "单票不采信（与框通道同一条规矩）");
  ok(t.cellsOf("deckCells") === null, "没稳票时 cellsOf 返回 null（调用方据此掉回兜底像素）");
  const v2 = t.observeCells("deckCells", [
    { y: 0.8605, cells: [0.4172, 0.4585, 0.5, 0.542, 0.5835] }, { y: 0.944, cells: [0.4415, 0.4705, 0.5, 0.5295, 0.5595] }]);
  ok(v2.promoted === true && v2.votes === 2, "两票抖 ±0.005 仍算同意 → 采信");
  const got = t.cellsOf("deckCells");
  ok(!!got && got.length === 2 && got[0].cells.length === 5, "cellsOf 给出稳住的两排几何");
  ok(near(got[0].cells[0], 0.417, 0.002), "采信的是中位数合并结果，不是最后一次的抖动值");
  // 抖动过大 = 不是同一处：采信它比用兜底更糟（歪半格的栅格会按错位置采出假槽）
  ok(t.sameCells([{ y: 0.86, cells: [0.55, 0.6, 0.65] }], [{ y: 0.86, cells: [0.44, 0.5, 0.56] }]) === false,
    "首格差 > 0.05 → 判为两处（不许攒成稳票）");
  ok(t.sameCells([{ y: 0.80, cells: [0.5, 0.55, 0.6] }], [{ y: 0.86, cells: [0.5, 0.55, 0.6] }]) === false,
    "y 差 > 0.02 → 判为两处");
  ok(t.sameCells([{ y: 0.86, cells: [0.5, 0.55] }], [{ y: 0.86, cells: [0.5, 0.55, 0.6] }]) === false,
    "格数不同 → 判为两处");
  ok(t.sameCells([{ y: 0.86, cells: [0.5, 0.55, 0.6] }], [{ y: 0.86, cells: [0.5, 0.62, 0.74] }]) === false,
    "间距差 > 25% → 判为两处");
  // 闭环：在这套几何上真的采不到 → 撤票回兜底
  for (let k = 0; k < 6; k++) t.reportOutcomeCells("deckCells", false);
  ok(t.cellsOf("deckCells") === null, "连读 6 帧失败 → 撤掉模型几何回兜底（否则它会一直稳着不动）");
  ok(t.observeCells("deckCells", [{ y: 0.86, cells: [0.5, 0.55, 0.6] }]).votes === 1,
    "撤票后重新开始攒票");
  // snapshot：只在真有稳票时才展开 cells（凭空塞 undefined 字段 = 日志对不上）
  t.observeCells("deckCells", [{ y: 0.86, cells: [0.5, 0.55, 0.6] }, { y: 0.94, cells: [0.5, 0.55, 0.6] }]);
  t.observeCells("deckCells", [{ y: 0.86, cells: [0.5, 0.55, 0.6] }, { y: 0.94, cells: [0.5, 0.55, 0.6] }]);
  const snap = t.snapshot().regions.deckCells;
  ok(snap && Array.isArray(snap.cells) && snap.cells.length === 2 && typeof snap.cells[0].y === "number",
    "snapshot 里带出稳住的 cells（模型来源要在日志里看得见）");
  ok(snap.source === "model" && snap.votes >= 2, "source=model（与常量兜底区分得开）");
}

// ── 源码级：deckCells 这一层必须**真的被问**，否则整套通道白写 ────────────────────
// 同一类坑的第三批（前两批：计数器只声明没累加 / 只累加没进 summary）：
//   `ensureDeckCells` 曾经只有定义、帧循环里没调用 → deckcells 组**永远不会被提问**，
//   而日志上、面板上、测试里都会显示"一切正常"（因为其余分支本来就是 no-op）。
console.log("== deckCells：定义必须同时被「调用」（只定义不调用 = 整层睡死）==");
{
  const src = readFileSync(`${S}/ego-game-daemon/scripts/daemon.mjs`, "utf8");
  ok(/const ensureDeckCells = async \(\)/.test(src), "daemon.mjs 里定义了 ensureDeckCells");
  ok(/await ensureDeckCells\(\)/.test(src), "帧循环里真的调用了 ensureDeckCells（只定义不调用 = 永远不提问）");
  ok(/layout\.cellsOf\(CELLS_REGION\)/.test(src), "读取卡组时消费了模型几何");
  ok(/reportOutcomeCells/.test(src), "用了模型几何就回报闭环（否则撤票逻辑永不触发）");
  ok(/deckCellsSpecFromDef/.test(src), "规格从 games.json 取（不写死在代码里）");
  ok(/proposeDeckCells/.test(src), "走的是 deckCells 专用提问函数（不是 4 元组那条 proposeLayout）");
  ok(!/await ensureUiLayout\(\);\s*\n\s*await ensureDeckCells/.test(src),
    "顺序上 deckcells 排在 ingame 之前（卡组几何错了整排读错，代价更大）");
  // 🔴 同一类坑的第四批（比"只定义不调用"更隐蔽）：deckcells 排在前面**又共用 ingame 的节流键** →
  //   每次闸门松开时都是它先抢到、把时间戳写进去，于是 ingame 那组被压住整整一个 regionRetryMs；
  //   等它松开时 deckcells 的 TTL 也刚好到期、又排在前面 —— 两边 TTL 相同、顺序固定 ⇒ 永久互斥，
  //   ingame 组**一次都问不出来**（2026-10-01 线上实测 6 分钟 0 次提问，测试里锁死它别回来）。
  ok(/askState\[DECK_CELLS_KEY\] = now/.test(src),
    "节流时间戳写进 deckcells 自己的键（写 askState.ingame = 会永久饿死局内那组）");
  // 把 ensureDeckCells 这一整段抠出来单独验：里面**任何一处**都不许碰 askState.ingame
  const body = src.slice(src.indexOf("const ensureDeckCells"), src.indexOf("const ensureUiLayout"));
  ok(body.indexOf("askState.ingame") < 0,
    "ensureDeckCells 整段不引用 askState.ingame（前占后留 = 后者永远轮不到）");
  ok(/const ensureUiLayout = \(\) => ensureLayoutGroup\(UI_GROUP, "ingame"\)/.test(src),
    "ingame 那组仍用自己那把钥匙（这两把必须分开）");
}

// ── overlay 副本：与 skills 的开关漂移（手工副本的唯一保障）─────────────────────
// 这两份是**手工维护**的（overlay/scripts/ 不是生成的），漂移的后果完全静默：
// dsh 通道（= 线上真正在跑的那份）调不到新开关，而 WorkBuddy 通道一切正常 ——
// 变成"在 WorkBuddy 里验证通过、在线上关不掉"。2026-09-26 加 --region-classify 时就踩到了。
// publish-dsh.sh 发布时会硬失败，但那要等到发布；这里在离线闸门就先红一次。
console.log("== overlay 副本：手工副本的开关漂移（离线先红，别等发布） ==");
{
  const findRepo = () => {
    if (process.env.FLORR_REPO) return process.env.FLORR_REPO;
    // 2026-10-03：仓库根不再只认 ~/WorkBuddy —— 那是**工作区目录名**，不该写成依赖。
    //    默认只扫 dsh 自有的 ~/.dsh/repos（里面是到真仓库的软链），想多扫几个根用
    //    FLORR_REPO_BASES=a:b:c 覆盖；显式 FLORR_REPO 仍然最优先，指谁就用谁。
    const marker = "extras/dsh/florr-autoplay/overlay/scripts/daemon.sh";
    let best = null;
    const roots = (process.env.FLORR_REPO_BASES || `${process.env.HOME || ""}/.dsh/repos`).split(":");
    for (const base of roots) {
      if (!existsSync(base)) continue;
      for (const d of readdirSync(base)) {
        const p = `${base}/${d}`;
        if (!existsSync(`${p}/${marker}`)) continue;
        const t = statSync(`${p}/${marker}`).mtimeMs;
        if (!best || t > best.t) best = { p, t };
      }
    }
    return best?.p || null;
  };
  const REPO = findRepo();
  const pairs = [
    ["ego-game-daemon/scripts/daemon.sh", "extras/dsh/florr-autoplay/overlay/scripts/daemon.sh"],
    ["ego-game-daemon/scripts/autopilot.sh", "extras/dsh/florr-autoplay/overlay/scripts/autopilot.sh"],
  ];
  if (!REPO) console.log("  - 跳过（没找到仓库；可用 FLORR_REPO=<仓库根> 指定）");
  else {
    console.log(`  · 仓库：${REPO}`);
    // ⚠️ 只比**代码里的开关**，注释里提到的开关不算（2026-10-01 必改）：
    //    曾经 skills/…/daemon.sh 的注释里写了 "`--runs` 那条注释"，而 overlay 那边没有
    //    这个字符串 → 守卫报"缺少 --runs"，可 `--runs` 根本不是 daemon.sh 的开关（它是
    //    autopilot 层的参数，autopilot 调 daemon.sh 之前就把它滤掉了）。
    //    守卫一旦乱报，下次真漂移就会被当成噪声忽略掉 —— 假阳性比漏检更贵。
    const switchesOf = (p) => {
      const src = readFileSync(p, "utf8");
      const code = src
        .split("\n")
        .map((l) => l.replace(/(^|\s)#.*$/, ""))   // 去掉整行/行尾注释（shell 的 #）
        // ⚠️ 2026-10-02：还要再剥一层 JS 形式的 // 注释。daemon.sh 的启动脚本本体是写进
        //    非 quoted heredoc 的 .mjs，注释一律用 // —— 守卫只剥 # 的话，我在注释里写一个
        //    --runs 就会被当成"代码里真有这个开关"，而 overlay 那边没有 ⇒ 假红。
        //    （我踩了一次：heredoc 里写「--runs 指向的目录…」→ overlay 守卫报
        //      "缺少 [--runs]"；而 --runs 压根不是 daemon.sh 的开关，是 autopilot 层参数。）
        //    shell 里 // 不可能是开关，剥了不会漏检。
        .map((l) => l.replace(/(^|\s)\/\/.*$/, ""))
        .join("\n");
      return new Set(code.match(/--[a-z][a-z0-9-]+/g) || []);
    };
    for (const [a, b] of pairs) {
      const fa = switchesOf(`${S}/${a}`);
      const fb = switchesOf(`${REPO}/${b}`);
      const miss = [...fa].filter((x) => !fb.has(x));
      ok(miss.length === 0, `${b.split("/").pop()}（overlay）开关与 skills 一致`,
        `缺少 ${JSON.stringify(miss)} —— dsh 通道上调不到`);
    }
    const ovlAp = readFileSync(`${REPO}/${pairs[1][1]}`, "utf8");
    ok(/^REGION_PROVIDER="local-region"/m.test(ovlAp),
      "overlay 的 autopilot.sh 也默认 local-region（线上真正跑的就是这一份）");
  }
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
