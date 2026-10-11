// ego-game-daemon / test-afk-live.mjs —— AFK 解除链路的**端到端**测试（不需要浏览器）。
//
// 为什么单独一个文件：test-afk.mjs 测的是 analyze（纯函数，图进坐标出），
// 而真正上线时走的是 detectStable → solve → dragAlong → 复检 这一串有副作用的流程。
// 用一个假的 page/core 顶上（鼠标动作只记账、waitForTimeout 空转、shot 直接返回给定文件），
// 就能在没有浏览器、没有网络的情况下把整条链路跑通并断言：
//   · 双帧确认认出面板；· 拖动从圆球出发、终点落在圆环附近；
//   · 拖动是**分步**的（不是一步瞬移，游戏循环才认）；· 复检发现面板消失后判定 solved 并抖动。
//
// 用法：node test-afk-live.mjs <有面板的截图.png> [面板消失后的截图.png]
//   不给第二张时，自动从第一张的左半边裁一张（那一侧没有面板）当"拖完之后的画面"。

const SELF = decodeURIComponent(import.meta.url.replace(/^file:\/\//, ""));
const SCRIPTS_DIR = SELF.slice(0, SELF.lastIndexOf("/"));
const SKILL_DIR = SCRIPTS_DIR.slice(0, SCRIPTS_DIR.lastIndexOf("/"));
const SKILLS_ROOT = SKILL_DIR.slice(0, SKILL_DIR.lastIndexOf("/"));
const pixels = await import(`${SKILLS_ROOT}/ego-browser-core/scripts/pixels.mjs`);
const afk = await import(`${SCRIPTS_DIR}/afk.mjs`);
const fs = await import("node:fs/promises");

let pass = 0, fail = 0;
const ok = (cond, label, detail = "") => {
  if (cond) { pass++; console.log(`  ✓ ${label}${detail ? "  " + detail : ""}`); }
  else { fail++; console.log(`  ✗ ${label}${detail ? "  " + detail : ""}`); }
};

const panelPath = process.argv[2];
if (!panelPath) {
  console.log("用法: node test-afk-live.mjs <有面板的截图.png> [面板消失后的截图.png]");
  process.exit(2);
}
const panelImg = pixels.decodePng(await fs.readFile(panelPath));
const VW = Math.round(panelImg.width * 0.62), VH = Math.round(panelImg.height * 0.62);   // 假装视口和截图不同尺寸，顺便验证缩放换算

let afterPath = process.argv[3];
if (!afterPath) {
  // 左半边（面板在画面中间偏右，这一侧一定没有面板）当"拖动之后的画面"
  const cut = Math.round(panelImg.width * 0.42);
  const crop = pixels.crop(panelImg, [0, 0, cut, panelImg.height], 1);
  afterPath = "/tmp/afk-live-after.png";
  await fs.writeFile(afterPath, pixels.encodePng(crop));
}

// ---- 假 page / core ----
const mouseLog = [];
let shotN = 0;
const page = {
  mouse: {
    move: async (x, y) => { mouseLog.push(["move", x, y]); },
    down: async () => { mouseLog.push(["down"]); },
    up: async () => { mouseLog.push(["up"]); },
    click: async (x, y) => { mouseLog.push(["click", x, y]); },
  },
  waitForTimeout: async () => {},
};
const core = {
  // 第 1、2 次截图给"有面板"（双帧确认），之后给"面板消失了"（复检用）
  shot: async () => {
    shotN += 1;
    const f = shotN <= 2 ? panelPath : afterPath;
    return { screenshot: f, label: `mock${shotN}` };
  },
  viewport: async () => ({ w: VW, h: VH }),
};

console.log(`=== 端到端：${panelPath}（视口 ${VW}x${VH}，截图 ${panelImg.width}x${panelImg.height}）===`);
const t0 = Date.now();
const det = await afk.detectStable(page, core, pixels, { frames: 2 });
console.log(`  detectStable: found=${det.found} ok=${det.ok} frames=${det.frames} ${det.ms}ms  reason=${det.analysis?.reason}`);
ok(det.found, "双帧确认认出面板", `frames=${det.frames}`);
ok(det.ok, "算出可用的拖动路径", `reason=${det.analysis?.reason}`);

let res = null;
if (det.ok) {
  res = await afk.solve(page, core, pixels, { analysis: det.analysis, screenshot: det.shot, settleMs: 0 });
  const a = det.analysis;
  const sx = VW / panelImg.width, sy = VH / panelImg.height;
  const toVp = (p) => [Math.round(p[0] * sx), Math.round(p[1] * sy)];
  const startVp = toVp(a.start), endVp = toVp(a.end);

  console.log(`  路径: ${a.path.length} 点, lenRatio=${a.lenRatio}, start=${a.start}->视口${startVp}, end=${a.end}->视口${endVp}`);
  console.log(`  solve: ${JSON.stringify({ solved: res.solved, tries: res.tries, dragMs: res.dragMs })}`);
  ok(res.solved, "复检发现面板消失 -> 判定解除成功", `tries=${res.tries}`);

  const moves = mouseLog.filter((m) => m[0] === "move");
  // 只看"抬手之前"的移动：抬手之后是抖动（moveAfterAFK），不是拖动的一部分
  const upIdx = mouseLog.findIndex((m) => m[0] === "up");
  const dragMoves = mouseLog.slice(0, upIdx < 0 ? mouseLog.length : upIdx).filter((m) => m[0] === "move");
  const firstMove = moves[0];
  const downIdx = mouseLog.findIndex((m) => m[0] === "down");
  const firstMoveIdx = mouseLog.findIndex((m) => m[0] === "move");
  ok(downIdx >= 0 && firstMoveIdx >= 0 && firstMoveIdx < downIdx, "先移到圆球上再按下（不是先按下再挪）",
    `first move ${JSON.stringify(firstMove?.slice(1))} at #${firstMoveIdx}, down at #${downIdx}`);
  ok(firstMove && Math.hypot(firstMove[1] - startVp[0], firstMove[2] - startVp[1]) <= 3,
    "按下点在圆球（起点）上", `move=${JSON.stringify(firstMove?.slice(1))} start=${startVp}`);
  // 拖动必须**分步**：florr 每帧读一次指针，一步瞬移会被判成没沿通道走
  ok(dragMoves.length >= 10, "拖动是分步进行的（不是一步瞬移）", `${dragMoves.length} 次 mouse.move`);
  const lastMove = dragMoves[dragMoves.length - 1];
  const nearEnd = Math.hypot(lastMove[1] - endVp[0], lastMove[2] - endVp[1]);
  // 落点应该**正好落在圆环中心**（认准洞心时不做外推）
  ok(nearEnd <= a.corridorThickness * 0.5, "落点落在圆环（终点）中心",
    `last=${JSON.stringify(lastMove.slice(1))} end=${endVp} 差 ${nearEnd.toFixed(0)}px / 允许 ${(a.corridorThickness * 0.5).toFixed(0)}px`);
  // 抖动（moveAfterAFK）：答完题要"真的动过"，不然下次检查来得更快
  const afterUp = mouseLog.slice(mouseLog.findIndex((m) => m[0] === "up"));
  ok(afterUp.filter((m) => m[0] === "move").length >= 2, "拖完还抖动了几下（对应 moveAfterAFK）",
    `抬手后又移了 ${afterUp.filter((m) => m[0] === "move").length} 次`);
  console.log(`  事件: ${res.trace.map((e) => e.event).join(" -> ")}`);
}
console.log(`  总耗时 ${Date.now() - t0}ms`);
console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
