// 零 token 单元测试：模型动作 → 工具调用 → 浏览器事件，全用 mock page。
// 用法：node test-tools.mjs
import { TOOLS, CHUNK, KEYS, splitEvenly, decodeAction, createExecutor } from "./tools.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  if (cond) { pass++; console.log("PASS", name); }
  else { fail++; console.log("FAIL", name, extra); }
};
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function mockPage() {
  const events = [];
  return {
    events,
    mouse: {
      async move(x, y, o) { events.push(["move", x, y, o?.label || ""]); },
      async click(x, y, o) { events.push(["click", x, y, o?.button || "left", o?.label || ""]); },
      async wheel(dx, dy) { events.push(["wheel", dy]); },
      async down() { events.push(["down"]); },
      async up() { events.push(["up"]); },
    },
    keyboard: {
      async down(k) { events.push(["kdown", k]); },
      async up(k) { events.push(["kup", k]); },
      async press(k) { events.push(["kpress", k]); },
      async type(t) { events.push(["type", t]); },
    },
    async waitForTimeout(ms) { events.push(["wait", ms]); },
  };
}
const act = (dx, dy, wheel, keys = Array(CHUNK).fill([])) => ({ mouse: { dx, dy, wheel }, keys_33ms: keys });

// 1. 工具清单来自真实模型配置
ok("tools.json from model config", TOOLS.model.modelType === "qwen3_5" && TOOLS.model.vocabSize === 248320);
ok("protocol 5Hz/33ms x6", TOOLS.protocol.obsMs === 200 && TOOLS.protocol.numChunk === 6 &&
   Math.abs(TOOLS.protocol.chunkMs - 1000 / 30) < 0.01);
ok("89-key whitelist", KEYS.size === 89 && KEYS.has("LALT") && KEYS.has("LB"));
ok("9 tools / 4 model + 5 host", TOOLS.tools.length === 9 &&
   TOOLS.tools.filter(t => t.source === "model").length === 4);

// 2. 官方 split_evenly 语义（含负数与余数）
ok("splitEvenly 100/6", eq(splitEvenly(100, 6), [17, 17, 17, 17, 16, 16]));
ok("splitEvenly -5/6", eq(splitEvenly(-5, 6), [-1, -1, -1, -1, -1, 0]));
ok("splitEvenly sums exactly", [0, 1, -1, 7, -7, 10000, -10000].every(n =>
   splitEvenly(n, 6).reduce((a, b) => a + b, 0) === n));

// 3. 解码：位移摊满 6 切片、总量守恒
const c1 = decodeAction(act(100, -5, 0));
ok("dx decoded into 6 slices", c1.filter(c => c.tool === "mouse_delta").length === 6);
ok("dx/dy totals preserved", c1.reduce((s, c) => s + (c.tool === "mouse_delta" ? c.dx : 0), 0) === 100 &&
   c1.reduce((s, c) => s + (c.tool === "mouse_delta" ? c.dy : 0), 0) === -5);

// 4. 解码：按键 / 鼠标键 / 滚轮落在正确切片
const keys = Array(CHUNK).fill([]); keys[0] = ["W"]; keys[2] = ["LB", "Shift"];
const c2 = decodeAction(act(0, 0, 7, keys));
ok("key_tap at slice 0", c2.some(c => c.tool === "key_tap" && c.key === "W" && c.slice === 0));
ok("LB + Shift at slice 2", c2.some(c => c.tool === "mouse_button" && c.button === "LB" && c.slice === 2) &&
   c2.some(c => c.tool === "key_tap" && c.key === "Shift" && c.slice === 2));
ok("wheel split across slices", c2.filter(c => c.tool === "mouse_wheel").length === 6 &&
   c2.reduce((s, c) => s + (c.tool === "mouse_wheel" ? c.clicks : 0), 0) === 7);

// 5. 非法输入必须拒绝，不能静默吞掉
let threw = false;
try { decodeAction(act(0, 0, 0, [["NotAKey"]])); } catch { threw = true; }
ok("unknown key rejected", threw);
threw = false;
try { decodeAction(act(10001, 0, 0)); } catch { threw = true; }
ok("oversized delta rejected", threw);

// 6. 执行器：相对位移 → 绝对坐标累积 + clamp；LB → click；键映射
const p = mockPage();
const ex = createExecutor(p, { w: 100, h: 80 }, { startX: 50, startY: 40 });
await ex.apply([
  { tool: "mouse_delta", dx: 10, dy: 10, slice: 0 },
  { tool: "mouse_delta", dx: 999, dy: 999, slice: 1 },
  { tool: "mouse_button", button: "LB", slice: 2 },
  { tool: "key_tap", key: "Left", slice: 3 },
  { tool: "click_at", x: 5, y: 6, label: "host-assist" },
]);
ok("cursor clamped to viewport", ex.state.cursor.x === 5 && ex.state.cursor.y === 6);
ok("clamp produced move", p.events.some(e => e[0] === "move" && e[1] === 99 && e[2] === 79));
ok("LB -> left click", p.events.some(e => e[0] === "click" && e[3] === "left" && (e[4] || "").includes("LB")));
ok("Left -> ArrowLeft", p.events.some(e => e[0] === "kdown" && e[1] === "ArrowLeft"));
ok("33ms per tap", p.events.some(e => e[0] === "wait" && Math.abs(e[1] - 1000 / 30) < 0.01));
ok("host assist click_at executed", p.events.some(e => e[0] === "click" && e[1] === 5 && e[2] === 6));
ok("no failed tool calls", ex.state.log.every(l => !l.error));

console.log(`\n${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
