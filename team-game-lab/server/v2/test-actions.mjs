// 零 token 回归测试：从 run.mjs 源码抽取 toViewport/act，用假 page 执行，
// 断言 drag/hold/click 的鼠标事件序列与坐标换算正确。不调用模型、不连网络。
import fs from "node:fs";
import vm from "node:vm";
import path from "node:path";

const ROOT = path.dirname(new URL(import.meta.url).pathname);
const src = fs.readFileSync(path.join(ROOT, "run.mjs"), "utf8");
const grab = (startMark, endMark) => {
  const a = src.indexOf(startMark);
  const b = src.indexOf(endMark, a + startMark.length);
  if (a < 0 || b < 0) throw new Error(`抽取失败: ${startMark} .. ${endMark}`);
  return src.slice(a, b);
};
const code = grab("/** 动作坐标", "async function act") + grab("async function act(a)", "// ── 5.");

let pass = 0, fail = 0;
const eq = (name, got, want) => {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { console.log("  ✓", name); pass++; }
  else { console.log("  ✗", name, "\n     got:", g, "\n    want:", w); fail++; }
};

async function scenario(label, CANVAS, BOARD, viewport, action) {
  const ev = [];
  const page = {
    mouse: {
      move: async (x, y) => ev.push(["move", x, y]),
      down: async () => ev.push(["down"]),
      up: async () => ev.push(["up"]),
      click: async (x, y) => ev.push(["click", x, y]),
    },
    keyboard: {
      type: async (t) => ev.push(["type", t]),
      press: async (k) => ev.push(["press", k]),
    },
    waitForTimeout: async (ms) => ev.push(["wait", ms]),
  };
  const ctx = vm.createContext({ page, CANVAS, BOARD, spec: { viewport } });
  vm.runInContext(code + "\nthis.__act = act;", ctx);
  await ctx.__act(action);
  return ev;
}

console.log("=== 坐标换算：三套参照系 ===");
eq("整页归一化 500,250 → 视口像素",
  await scenario("vp", null, null, { w: 1600, h: 800 }, { x: 500, y: 250 }),
  [["click", 800, 200]]);
eq("棋面归一化中心 → 棋面像素",
  await scenario("board", null, { x: 100, y: 50, w: 400, h: 300 }, { w: 1600, h: 800 }, { x: 500, y: 500 }),
  [["click", 300, 200]]);
eq("画布像素 → 视口像素（cw/w=0.5）",
  await scenario("canvas", { x: 10, y: 20, cw: 500, ch: 400, w: 1000, h: 800 }, null, { w: 1600, h: 800 }, { x: 200, y: 100 }),
  [["click", 110, 70]]);

console.log("=== 原语：click / key / text ===");
eq("click 原样",
  await scenario("click", null, null, { w: 1000, h: 1000 }, { x: 100, y: 200 }),
  [["click", 100, 200]]);
eq("key = keyboard.press",
  await scenario("key", null, null, { w: 1000, h: 1000 }, { key: " " }),
  [["press", " "]]);
eq("text = keyboard.type",
  await scenario("text", null, null, { w: 1000, h: 1000 }, { text: "42" }),
  [["type", "42"]]);

console.log("=== 新原语：hold（长按）/ drag（分步拖拽）===");
eq("hold: move→down→wait(ms)→up",
  await scenario("hold", null, null, { w: 1000, h: 1000 }, { hold: { x: 100, y: 200 }, ms: 500 }),
  [["move", 100, 200], ["down"], ["wait", 500], ["up"]]);
const dragEv = await scenario("drag", null, null, { w: 1000, h: 1000 }, { drag: [{ x: 100, y: 200 }, { x: 200, y: 400 }] });
eq("drag 事件总数 = 1 move + down + wait + 12×(move+wait) + wait + up (=29)", dragEv.length, 29);
eq("drag 起点", dragEv.slice(0, 3), [["move", 100, 200], ["down"], ["wait", 120]]);
eq("drag 终点", dragEv.slice(-4), [["move", 200, 400], ["wait", 16], ["wait", 260], ["up"]]);
eq("drag 第一步在起点与终点之间", dragEv[3], ["move", 108, 217]);
eq("drag 步长单调", dragEv.filter((e) => e[0] === "move").map((e) => e[1]).join(","),
  Array.from({ length: 13 }, (_, i) => 100 + Math.round((100 * i) / 12)).join(","));
eq("drag 在棋面参照系下也走同一换算",
  (await scenario("drag-board", null, { x: 100, y: 50, w: 400, h: 300 }, { w: 1600, h: 800 }, { drag: [{ x: 0, y: 0 }, { x: 1000, y: 1000 }] })).slice(0, 2),
  [["move", 100, 50], ["down"]]);

console.log(`\n${fail === 0 ? "PASS" : "FAIL"}  ${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
