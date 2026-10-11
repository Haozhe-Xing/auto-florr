// test-core.mjs —— ego-browser-core 里"不碰真浏览器"的那部分回归测试。
//
// 盯两件真机踩出来的事：
//   1) **主线程挂死**：截图照常能拍、画面看着还像个正常界面，但 `page.evaluate` 一直不返回，
//      于是点击和点击后的判定全部静默失效。florr.io 卡在「连接中……」就是这种 ——
//      旧流程只能靠"等模型连判 loading（12×25s≈5 分钟）"才发现，白烧几分钟 + 十几次模型调用。
//   2) **入口步骤的表达力**：以前只有 wait/click/key/waitCanvas，既没法声明
//      "写 localStorage 并重载让设置生效"，也没法"失败了就重载重来"。
//
// 用法： node test-core.mjs
// 🔴 2026-10-03：兄弟 skill 的根**相对本文件推导**，不再写死 ~/.workbuddy/skills。
//    写死的后果有两个：在 dsh 通道上跑会去 WorkBuddy 目录里找兄弟模块（找到的是旧副本，
//    等于测的不是 vendor 里那份）；没装 WorkBuddy 的机器上直接"找不到模块"。
//    这个相对式在两棵树里都成立：skill 树 <skills>/<s>/scripts/ 与 dsh 树
//    <vendor>/<s>/scripts/ 往上三层都正好是"兄弟 skill 的根"。
const S = decodeURIComponent(new URL("../../..", import.meta.url).pathname.replace(/\/$/, ""));
const core = await import(`${S}/ego-browser-core/scripts/core.mjs`);

let pass = 0;
let fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}  ${extra}`); }
};

/** 假 localStorage + 假 page。`evaluateHangs` 用来复现"主线程挂死"。 */
function makeEnv({ evaluateHangs = false, evaluateFails = false, hangFirstN = 0 } = {}) {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };

  const calls = { clicks: [], keys: [], waits: [], reloads: [], waitForFns: [], evaluates: 0 };
  let hangLeft = hangFirstN;

  const page = {
    info: async () => ({ w: 1912, h: 842 }),
    waitForTimeout: async (ms) => { calls.waits.push(ms); },
    screenshot: async () => {},
    url: async () => "https://example.test/",
    reload: async (opts) => { calls.reloads.push(opts || {}); },
    mouse: {
      click: async (x, y, o) => { calls.clicks.push([x, y, o && o.label]); },
      move: async () => {},
      down: async () => {},
      up: async () => {},
    },
    keyboard: { press: async (k) => { calls.keys.push(k); } },
    waitForFunction: async (fn, arg, opts) => { calls.waitForFns.push({ fn, arg, opts }); return true; },
    evaluate: async (fn, arg) => {
      calls.evaluates += 1;
      if (evaluateHangs) return new Promise(() => {});      // 永不 settle = 主线程被卡住
      if (hangLeft > 0) { hangLeft -= 1; return new Promise(() => {}); }
      if (evaluateFails) throw new Error("evaluate boom");
      return fn(arg);
    },
  };
  return { page, calls, store };
}

/**
 * 造一张合成帧（RGB8，和 pixels.decodePng 的返回结构一致），用来喂纯几何函数。
 * `draw(fill, set)` 拿到两个画笔：`fill(x0,y0,x1,y1,[r,g,b])` 与 `set(x,y,[r,g,b])`。
 */
function mkImg(W, H, draw) {
  const data = new Uint8Array(W * H * 3);
  const set = (x, y, c) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const o = (y * W + x) * 3;
    data[o] = c[0]; data[o + 1] = c[1]; data[o + 2] = c[2];
  };
  const fill = (x0, y0, x1, y1, c) => { for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) set(x, y, c); };
  draw(fill, set);
  return { width: W, height: H, bpp: 3, colorType: 2, data, palette: null };
}

const GRASS = [0x45, 0x9a, 0x5c];   // florr.io 草地实测色
const WHITE = [0xeb, 0xeb, 0xeb];   // 输入框实测色
const GREY = [0x6c, 0x6c, 0x6c];    // 「确定」未启用时的实测色

// ─────────────────────────── probeAlive
console.log("== probeAlive：把「卡死」变成便宜又明确的布尔 ==");
{
  const { page } = makeEnv();
  ok((await core.probeAlive(page, 500)) === true, "活着 → true");
}
{
  const { page } = makeEnv({ evaluateHangs: true });
  const t0 = Date.now();
  ok((await core.probeAlive(page, 80)) === false, "挂死 → false");
  ok(Date.now() - t0 < 800, "挂死判定在超时附近就返回，不会一直等", `${Date.now() - t0}ms`);
}
{
  const { page } = makeEnv({ evaluateFails: true });
  ok((await core.probeAlive(page, 500)) === false, "evaluate 报错（页面已关等）→ false");
}
{
  ok((await core.probeAlive({}, 500)) === true, "页面没有 evaluate（老接口/mock）→ 当活着，探测不该成为新故障点");
  ok((await core.probeAlive(null, 500)) === true, "page 为空 → 当活着");
}

// ─────────────────────────── runSteps 老类型（不能有行为回归）
console.log("== runSteps：老类型行为不变 ==");
{
  const { page, calls } = makeEnv();
  const log = await core.runSteps(page, [
    { type: "wait", ms: 12 },
    { type: "click", at: [0.5, 0.441], label: "以游客身份游玩" },
    { type: "key", key: "t", label: "聊天" },
    { type: "waitCanvas", timeout: 3000 },
  ]);
  ok(calls.waits.includes(12), "wait 传给了 waitForTimeout");
  ok(calls.clicks.length === 1 && calls.clicks[0][0] === 956 && calls.clicks[0][1] === 371,
    "click 按视口换算成像素（1912×842 → 956,371）", JSON.stringify(calls.clicks[0]));
  ok(calls.keys[0] === "t", "key 传给了 keyboard.press");
  ok(calls.waitForFns.length === 1, "waitCanvas 落到 waitForFunction");
  ok(log.some((l) => l === "canvas ready"), "waitCanvas 记 'canvas ready'");
  ok(log.some((l) => l.includes("以游客身份游玩")), "日志里带 label", JSON.stringify(log));
}
{
  const { page } = makeEnv();
  const log = await core.runSteps(page, [{ type: "今后新加的怪类型" }]);
  ok(log.some((l) => l.startsWith("skip unknown step")), "不认识的步骤只记 skip，不抛错（向前兼容）");
}
{
  const log = await core.runSteps(makeEnv().page, []);
  ok(Array.isArray(log) && log.length === 0, "空 steps 直接返回");
  ok(Array.isArray(await core.runSteps(makeEnv().page, undefined)), "steps 为 undefined 也不炸");
}

// ─────────────────────────── 点击禁区对新类型同样生效
console.log("== 点击禁区：入口步骤也必须遵守（商店/退出绝不许点）==");
{
  const { page, calls } = makeEnv();
  core.setClickGuard((fx) => (fx > 0.9 ? "禁区：右上角" : null));
  let threw = null;
  try { await core.runSteps(page, [{ type: "click", at: [0.95, 0.5], label: "危险" }]); } catch (e) { threw = e; }
  ok(threw && threw.blocked === true, "点进禁区 → 抛 blocked（不是静默点下去）");
  ok(calls.clicks.length === 0, "禁区点击没有真的发出去");
  core.setClickGuard(null);
}

// ─────────────────────────── probe / retry
console.log("== probe + retry：入口「一次点不进去」要能自己重来 ==");
{
  const { page } = makeEnv();
  const log = await core.runSteps(page, [{ type: "probe", timeout: 500, label: "健康" }]);
  ok(log.some((l) => l.startsWith("probe ok")), "健康时 probe 记 ok");
}
{
  const { page } = makeEnv({ evaluateHangs: true });
  let threw = null;
  try { await core.runSteps(page, [{ type: "probe", timeout: 60 }]); } catch (e) { threw = e; }
  ok(threw && threw.name === "PageHungError" && threw.hung === true, "挂死时 probe 抛 PageHungError");
  ok(threw && threw.timeoutMs === 60, "错误里带着超时值，便于日志定位");
}
{
  // 复现真机：第一次点完『游客』主线程挂死 → 重载后第二次成功
  const { page, calls } = makeEnv({ hangFirstN: 1 });
  const log = await core.runSteps(page, [{
    type: "retry", times: 3, settleMs: 1,
    steps: [
      { type: "click", at: [0.5, 0.441], label: "以游客身份游玩" },
      { type: "probe", timeout: 60, label: "主线程健康" },
    ],
  }]);
  ok(calls.reloads.length === 1, "第一次挂死后重载了一次", JSON.stringify(calls.reloads.length));
  ok(calls.clicks.length === 2, "第二次重放把点击又做了一遍");
  ok(log.some((l) => l.startsWith("retry#1 失败")), "第 1 次失败被记下来");
  ok(log.some((l) => l === "retry#2 ok（2 步）"), "第 2 次成功并说明跑了几步", JSON.stringify(log));
}
{
  const { page, calls } = makeEnv({ evaluateHangs: true });
  let threw = null;
  try {
    await core.runSteps(page, [{ type: "retry", times: 2, settleMs: 1, steps: [{ type: "probe", timeout: 50 }] }]);
  } catch (e) { threw = e; }
  ok(threw && threw.hung === true, "每次都挂 → 重试耗尽后把错误抛出去（不吞）");
  ok(calls.reloads.length === 1, "只在两次尝试之间重载，不会试完还多刷一次");
}
{
  const { page, calls } = makeEnv({ evaluateHangs: true });
  await core.runSteps(page, [{ type: "retry", times: 2, reloadOnRetry: false, settleMs: 1, steps: [{ type: "probe", timeout: 50 }] }]).catch(() => {});
  ok(calls.reloads.length === 0, "reloadOnRetry:false 时不重载（留给调用方自己决定）");
}
{
  const { page, calls } = makeEnv();
  core.setClickGuard(() => "全禁");
  let threw = null;
  try {
    await core.runSteps(page, [{ type: "retry", times: 3, settleMs: 1, steps: [{ type: "click", at: [0.5, 0.5] }] }]);
  } catch (e) { threw = e; }
  core.setClickGuard(null);
  ok(threw && threw.blocked === true, "点了禁区 → 原样抛出");
  ok(calls.reloads.length === 0, "禁区错误**不重试**（配置错了，重载一百次也一样）");
}
{
  // 第 1 次挂死但重试能成功：ensureStorage 之后必须有入口重放
  const { page, calls } = makeEnv();
  const log = await core.runSteps(page, [{ type: "retry", times: 2, settleMs: 1, steps: [{ type: "wait", ms: 5 }] }]);
  ok(calls.reloads.length === 0 && log.some((l) => l === "retry#1 ok（1 步）"), "顺利时 retry 一次就过，不多余重载");
}

// ─────────────────────────── localStorage 步骤
console.log("== 存储步骤：把「改设置」从「点画布」里解放出来 ==");
{
  const { page, store, calls } = makeEnv();
  const log = await core.runSteps(page, [{ type: "setStorage", items: { florrio_realm: "vultr-tokyo" } }]);
  ok(store.get("florrio_realm") === "vultr-tokyo", "setStorage 真的写进去了");
  ok(calls.reloads.length === 0, "setStorage 自己不重载（它只是原语）");
  ok(log.some((l) => l.includes("vultr-tokyo")), "日志里能看见写了什么");
}
{
  const { page, store } = makeEnv();
  store.set("a", "1");
  store.set("b", "2");
  await core.runSteps(page, [{ type: "setStorage", remove: ["a", "zz"] }]);
  ok(!store.has("a") && store.get("b") === "2", "remove 只删存在的那个，不误伤别的键");
}
{
  // 幂等：已经是目标值 → 不写、不刷新（重放入口步骤时这一步应当是免费的）
  const { page, store, calls } = makeEnv();
  store.set("florrio_realm", "vultr-tokyo");
  const log = await core.runSteps(page, [{ type: "ensureStorage", items: { florrio_realm: "vultr-tokyo" }, settleMs: 1 }]);
  ok(calls.reloads.length === 0, "已是目标值 → **不重载**（这是重放时省时间的关键）");
  ok(log.some((l) => l.includes("已是目标值")), "日志说明为何跳过");
}
{
  const { page, store, calls } = makeEnv();
  store.set("florrio_realm", "vultr-miami");
  const log = await core.runSteps(page, [{ type: "ensureStorage", items: { florrio_realm: "vultr-tokyo" }, settleMs: 1 }]);
  ok(store.get("florrio_realm") === "vultr-tokyo", "值不同 → 覆盖成目标值");
  ok(calls.reloads.length === 1, "值真的变了才重载一次（设置只在游戏重启后生效）");
  ok(log.some((l) => l.includes("已重载生效")), "日志说明已重载");
}
{
  const { page, store } = makeEnv();
  store.set("florrio_realm", "vultr-tokyo");
  await core.runSteps(page, [{ type: "ensureStorage", remove: ["florrio_realm"], settleMs: 1 }]);
  ok(!store.has("florrio_realm"), "ensureStorage 也支持 remove（删掉键 = 回到「自动」）");
}
{
  const { page } = makeEnv();
  const log = await core.runSteps(page, [{ type: "ensureStorage" }]);
  ok(log.some((l) => l.includes("没给 items/remove")), "空配置 → 明说跳过，不静默");
}
{
  const { page } = makeEnv({ evaluateHangs: true });
  let threw = null;
  try { await core.runSteps(page, [{ type: "ensureStorage", items: { a: 1 }, timeout: 50 }]); } catch (e) { threw = e; }
  ok(threw && threw.hung === true, "页面挂着时 ensureStorage 抛 PageHungError（读值要跑页面 JS，不能干等）");
}

// ─────────────────────────── reload / waitFor
console.log("== reload / waitFor ==");
{
  const { page, calls } = makeEnv();
  const log = await core.runSteps(page, [{ type: "reload", waitUntil: "commit", settleMs: 7 }]);
  ok(calls.reloads.length === 1 && calls.reloads[0].waitUntil === "commit", "reload 透传 waitUntil");
  ok(calls.waits.includes(7), "settleMs 真的等了");
  ok(log.some((l) => l.startsWith("reload")), "日志有 reload");
}
{
  const { page, calls } = makeEnv();
  await core.runSteps(page, [{ type: "waitFor", js: "() => window.ready === true", timeout: 1234 }]);
  ok(calls.waitForFns.length === 1 && calls.waitForFns[0].opts.timeout === 1234, "waitFor 透传 js 与 timeout");
}

// ─────────────────────────── findNameField：起名页的判据
// 真机教训（2026-09-18）：点完「以游客身份游玩」，若本地没有可用游客账号，到的**不是**
// 带「开始」的标题页，而是"这朵美丽的小花叫做……"。daemon 只认「开始」，于是把旧缓存坐标
// 套上去点空白草地，整轮 0% 在局内。这条测试把"认得出这一页"钉住。
console.log("\n== findNameField：起名页的输入框与「确定」（纯几何）==");
{
  // ① 正样本：照 1910x842 真机实测的几何合成一页
  const naming = mkImg(1910, 842, (fill, set) => {
    fill(0, 0, 1909, 841, GRASS);
    fill(727, 387, 1073, 430, WHITE);          // 输入框（实测 bbox）
    fill(1085, 387, 1213, 430, GREY);          // 「确定」（实测区间）
    // 标题 "florr.io"：白色的**短**横段，不该被当成输入框
    for (let i = 0; i < 8; i++) fill(830 + i * 34, 270, 852 + i * 34, 300, [255, 255, 255]);
  });
  const r1 = core.findNameField(naming);
  ok(r1.ok, "正样本：认得出起名页", r1.why || "");
  if (r1.ok) {
    ok(Math.abs(r1.field[0] - 727) <= 2 && Math.abs(r1.field[2] - 1073) <= 2,
      `输入框横向落在实测位置 (${r1.field[0]}..${r1.field[2]})`);
    ok(Math.abs(r1.fieldAt[0] - 0.4712) < 0.01 && Math.abs(r1.fieldAt[1] - 0.4852) < 0.01,
      `输入框中心 rel 对得上实测 (${r1.fieldAt.map((v) => v.toFixed(4)).join(",")})`);
    ok(!!r1.submitAt, "认出了「确定」按钮");
    if (r1.submitAt) {
      ok(Math.abs(r1.submitAt[0] - 0.6018) < 0.02 && Math.abs(r1.submitAt[1] - 0.4852) < 0.02,
        `「确定」中心 rel 对得上实测 (${r1.submitAt.map((v) => v.toFixed(4)).join(",")})`);
    }
  }

  // ② 关键负样本：**只有白色标题字**（短白段）不能被认成起名页
  //    —— 这就是"对全部近白像素取 bbox"那版的失败模式
  const title = mkImg(1910, 842, (fill) => {
    fill(0, 0, 1909, 841, GRASS);
    for (let i = 0; i < 8; i++) fill(830 + i * 34, 270, 852 + i * 34, 300, [255, 255, 255]);
    fill(852, 314, 1054, 342, [0x7e, 0xc8, 0x50]);   // 绿「以游客身份游玩」
    fill(852, 373, 1054, 401, [0x58, 0x65, 0xf2]);   // 蓝 Discord
    fill(852, 431, 1054, 459, [0x1a, 0x1a, 0x1a]);   // 黑 Apple
  });
  const r2 = core.findNameField(title);
  ok(!r2.ok, "负样本：标题页（只有白色标题字）不认成起名页", JSON.stringify(r2).slice(0, 90));

  // ③ 负样本：一大片白面板（死亡结算那种）不能认成输入框
  const panel = mkImg(1910, 842, (fill) => {
    fill(0, 0, 1909, 841, GRASS);
    fill(455, 250, 1455, 600, WHITE);   // 1000px 宽的大白板 > maxRun
  });
  const r3 = core.findNameField(panel);
  ok(!r3.ok, "负样本：满屏白面板不认成输入框（靠 maxRun 上界）", JSON.stringify(r3).slice(0, 90));

  // ④ 真帧（有就跑，没有跳过）—— 合成图只能证明"几何对"，证明不了"判据在真画面上成立"
  const fsa = await import("node:fs");
  const P = await import(`${S}/ego-browser-core/scripts/pixels.mjs`);
  // 真帧目录跟着运行目录走（四路隔离：EGO_RUNS_DIR 指哪就读哪），没给才回落 dsh 自留地。
  const RR = (process.env.EGO_RUNS_DIR || `${process.env.HOME}/.dsh/florr-runs`) + "/florr.io/";
  const real = `${RR}1789735334107-name-0-before.png`;     // 真·起名页（空输入框）
  const realTitle = `${RR}1789735166750-reenter-1-after-reload.png`; // 真·标题页
  if (fsa.existsSync(real)) {
    const rr = core.findNameField(P.decodePng(fsa.readFileSync(real)));
    ok(rr.ok, "真帧：起名页认得出", rr.why || "");
    if (rr.ok) {
      console.log(`      实测输入框 ${JSON.stringify(rr.field)} 中心 ${rr.fieldAt.map((v) => v.toFixed(4))}`
        + `  「确定」${rr.submitAt ? `${JSON.stringify(rr.submit)} 中心 ${rr.submitAt.map((v) => v.toFixed(4))}` : "未认出"}`);
      // 这条是回归护栏：真机量到「确定」横跨 1085~1213，中心 0.602。
      // 曾经用"非白即断"把按钮截掉一半（中心偏到 0.578），所以钉住它。
      ok(!!rr.submitAt && Math.abs(rr.submitAt[0] - 0.602) < 0.02,
        "真帧：「确定」中心要对上实测 0.602（不能被按钮里的白字截断）",
        rr.submitAt ? rr.submitAt[0].toFixed(4) : "null");
    }
  } else console.log("  - 跳过：真·起名页截图不存在");
  if (fsa.existsSync(realTitle)) {
    const rt = core.findNameField(P.decodePng(fsa.readFileSync(realTitle)));
    ok(!rt.ok, "真帧：标题页不误判", rt.ok ? JSON.stringify(rt.field) : rt.why);
  } else console.log("  - 跳过：真·标题页截图不存在");
}

// ─────────────────────────── 小数坐标必须被像素层自己接住
// 起因（2026-09-26 真事故）：区域层的 0..1 归一化框 × 帧尺寸 = `[60.003, 160.0008, …]`，
// 喂给 `findBlobs` 之后**一个连通块都不剩**（真帧实测 18 → 0）。根因是**类型化数组的小数
// 下标不报错，只静默返回 `undefined`** → 每个像素都比成 NaN → 容差比较恒假。
// 更危险的是 `countColor` 那一路：数出 0 个匹配像素**一声不响** = "面板没开" = 跳过点击，
// 形状和 2026-09-18「海水被当成背包面板」完全一样：**不报错的错误判断**。
// 所以这里不只测 `findBlobs`，还要测 `countColor` —— 后者才是会让人白跑一整轮的那条。
console.log("\n== 像素层：**小数坐标**不许退化成「什么都没找到」（NaN 比较恒假那种）==");
{
  // 一块 60×60 的目标色圆饼，放在 [100,100,160,160)
  const img = mkImg(200, 200, (fill, set) => {
    fill(0, 0, 199, 199, [0x45, 0x9a, 0x5c]);
    for (let y = 100; y < 160; y++) for (let x = 100; x < 160; x++) set(x, y, [0x6c, 0x6c, 0x6c]);
  });
  const BOX = [100, 100, 160, 160];
  const RED = [0xeb, 0xeb, 0xeb];   // 框内没有的颜色

  const P = await import(`${S}/ego-browser-core/scripts/pixels.mjs`);

  // ① rgbAt 必须自己把小数坐标收回去
  ok(JSON.stringify(P.rgbAt(img, 50.9, 50.9)) === JSON.stringify([0x45, 0x9a, 0x5c]),
    "rgbAt 把小数坐标 floor 到整数像素（否则索引变成 undefined）");
  ok(JSON.stringify(P.rgbAt(img, 100.9, 100.9)) === JSON.stringify([0x6c, 0x6c, 0x6c]),
    "rgbAt(100.9,100.9) 取到的是 (100,100) 这个像素（floor 语义，不是四舍五入）");
  ok(P.rgbAt(img, NaN, 0) === null && P.rgbAt(img, -1, 0) === null
    && JSON.stringify(P.rgbAt(img, 199.99, 199.99)) === JSON.stringify([0x45, 0x9a, 0x5c]),
    "rgbAt 越界与 NaN 一律 null（NaN 不许当成有效像素）");

  // ② findBlobs：整数框 vs 小数框必须得到同一批块
  const intB = P.findBlobs(img, GREY, 20, BOX, 1);
  const fracB = P.findBlobs(img, GREY, 20, BOX.map((v, i) => v + (i === 0 ? 0.003 : 0.0007)), 1);
  ok(intB.length === 1, `整数框找到 ${intB.length} 个块`, JSON.stringify(intB));
  ok(fracB.length === intB.length && fracB[0] && intB[0]
    && fracB[0].cx === intB[0].cx && fracB[0].cy === intB[0].cy && fracB[0].n === intB[0].n,
    `小数框**同样**找到 ${fracB.length} 个块、位置与像素数一致（真机上这里是 18 → 0）`,
    `frac=${JSON.stringify(fracB.map((b) => [b.cx, b.cy, b.n]))}`);

  // ③ countColor：这是会「静默判定界面状态」的那一路，必须一并钉住
  const intC = P.countColor(img, RED, 20, BOX);
  const fracC = P.countColor(img, RED, 20, BOX.map((v, i) => v + (i === 0 ? 0.003 : 0.0007)));
  ok(intC === 0 && fracC === 0,
    `countColor 在两版框上都老实返回 0（框内没这个色），而不是 NaN 比较恒假漏出奇怪的数：${intC} / ${fracC}`);
  const hitC = P.countColor(img, GREY, 20, BOX.map((v, i) => v + (i === 0 ? 0.003 : 0.0007)));
  ok(hitC === intB[0].n, `countColor 数到的命中像素 = 连通块大小 ${hitC}`);

  // ④ toMask 的下标算术同样要求整数框
  const m = P.toMask(img, () => true, BOX.map((v) => v + 0.4));
  ok(m.w === 60 && m.h === 60 && m.mask.reduce((a, v) => a + v, 0) === 3600,
    `toMask 吃掉小数框、w/h 仍是整数 60×60（小数 w 会让掩膜写入整个失效）：${m.w}×${m.h}`);
  const mf = P.toMask(img, () => true, BOX);
  ok(m.w === mf.w && m.h === mf.h && m.x0 === mf.x0, "toMask 的整数框结果与小数框一致");
}


// 这条是真机教训：注册表里写错一个 type 名（或加了新类型却忘了在 runSteps 里实现）
// 过去只会**静默 skip**，表现为"这一步莫名其妙没生效"，非常难查。
// 现在 STEP_TYPES 是单一真值，注册表测试照它校验；这里保证它和 switch 实现一致。
console.log("== STEP_TYPES：白名单里的每个类型都必须真的被执行 ==");
{
  const samples = {
    wait: { ms: 1 },
    click: { at: [0.5, 0.5], label: "t" },
    key: { key: "t", label: "t" },
    waitCanvas: { timeout: 1000 },
    waitFor: { js: "() => true", timeout: 1000 },
    probe: { timeout: 500, label: "t" },
    setStorage: { items: { a: "1" } },
    ensureStorage: { items: { b: "2" }, settleMs: 1 },
    reload: { waitUntil: "commit" },
    retry: { times: 1, steps: [{ type: "wait", ms: 1 }] },
    loginIfAsked: { name: "tester", attempts: 1 },
  };

  const missing = core.STEP_TYPES.filter((t) => !(t in samples));
  ok(missing.length === 0, "测试对每个白名单类型都提供了样例（新增类型要在这里补）", missing.join(","));

  // 合成帧钩子：让 loginIfAsked 不去真截图。给一张"什么都没有"的绿草地，
  // 于是它会走"不是起名页 → 跳过"这条路 —— 正好验证"自检幂等"这一半语义。
  const blank = mkImg(1910, 842, () => {});

  for (const t of core.STEP_TYPES) {
    const s = samples[t];
    if (!s) continue;
    const { page } = makeEnv();
    let log = null;
    let threw = null;
    try { log = await core.runSteps(page, [{ type: t, ...s }], { grab: async () => blank }); } catch (e) { threw = e; }
    const joined = (log || []).join(" | ");
    ok(!threw && log && !log.some((l) => l.includes("skip unknown")),
      `runSteps 真的实现了 ${t}`, threw ? String(threw.message).slice(0, 80) : joined.slice(0, 80));
  }

  // 反向：未知类型要**明确点出**（并列出已知类型，排障时不用翻源码）
  const { page } = makeEnv();
  const log = await core.runSteps(page, [{ type: "no_such_step" }]);
  ok(log.length === 1 && log[0].includes("skip unknown") && log[0].includes("wait"),
    "未知类型只记一条 skip，且提示已知类型", log.join(" | "));
}

console.log(`\n${fail === 0 ? "全部通过" : "有失败"}：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
