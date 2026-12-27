// 零 token 单元测试：FPS 动作块规划逻辑（无浏览器、无模型）。
// 运行：node test-hybrid.mjs
import assert from "node:assert/strict";
import { planBlock, accumulatedDelta, flattenSlices, cfgOf, FPS_DEFAULTS } from "./fps_logic.mjs";

let pass = 0;
const ok = (name, fn) => { try { fn(); pass++; console.log("PASS " + name); }
  catch (e) { console.error("FAIL " + name + ": " + e.message); process.exitCode = 1; } };

const act = (dx, dy, slices = []) => ({ mouse: { dx, dy, wheel: 0 }, keys_33ms: slices });

ok("默认配置来自常量", () => {
  assert.equal(cfgOf().aimScale, FPS_DEFAULTS.aimScale);
  assert.equal(cfgOf({ aimScale: 0.5 }).aimScale, 0.5);
});

ok("瞄准位移按 aimScale 缩放并取整", () => {
  const p = planBlock(act(100, -40), { aimScale: 0.25 }, 0, 8);
  assert.deepEqual(p.delta, { dx: 25, dy: -10 });
});

ok("累计位移 = dx * scale * rounds（可审计）", () => {
  assert.deepEqual(accumulatedDelta(act(100, 20), { aimScale: 0.25 }, 8),
                   { dx: 200, dy: 40, rounds: 8 });
});

ok("负数位移同样缩放", () => {
  const p = planBlock(act(-99, 7), { aimScale: 0.25 }, 3, 8);
  assert.deepEqual(p.delta, { dx: -25, dy: 2 });
});

ok("autoFire 按 fireEveryMs/chunkMs 节拍", () => {
  const c = { autoFire: true, fireEveryMs: 160, chunkMs: 33 };
  const fires = Array.from({ length: 10 }, (_, r) => planBlock(act(0, 0), c, r, 10).fire);
  assert.deepEqual(fires, [true, false, false, false, false, true, false, false, false, false]);
});

ok("autoFire=false 从不开火", () => {
  assert.equal(planBlock(act(0, 0), { autoFire: false }, 0, 10).fire, false);
});

ok("strafe 左右交替", () => {
  const c = { autoMove: "strafe" };
  const moves = Array.from({ length: 6 }, (_, r) => planBlock(act(0, 0), c, r, 6).move);
  assert.deepEqual(moves, ["a", "d", "a", "d", "a", "d"]);
});

ok("forward 恒为 w，none 为 null", () => {
  assert.equal(planBlock(act(0, 0), { autoMove: "forward" }, 3, 8).move, "w");
  assert.equal(planBlock(act(0, 0), { autoMove: "none" }, 3, 8).move, null);
});

ok("滚轮只在第一轮发出", () => {
  const a = act(0, 0); a.mouse.wheel = 5;
  assert.equal(planBlock(a, {}, 0, 8).wheel, 5);
  assert.equal(planBlock(a, {}, 1, 8).wheel, 0);
});

ok("模型键按 6 切片循环播放", () => {
  const slices = [["W"], [], ["Space"], [], [], ["LB"]];
  const got = Array.from({ length: 8 }, (_, r) =>
    planBlock(act(0, 0, slices), {}, r, 8).ownKeys);
  assert.deepEqual(got, [["W"], [], ["Space"], [], [], ["LB"], ["W"], []]);
});

ok("空切片不抛错", () => {
  assert.deepEqual(planBlock(act(0, 0, []), {}, 0, 4).ownKeys, []);
  assert.deepEqual(flattenSlices(act(0, 0, [["A"], ["B", "C"]])),
                   [{ key: "A", slice: 0 }, { key: "B", slice: 1 }, { key: "C", slice: 1 }]);
});

ok("非法/缺失位移归零而不是 NaN", () => {
  const p = planBlock({ mouse: { dx: "x", dy: null, wheel: undefined } }, {}, 0, 4);
  assert.deepEqual(p.delta, { dx: 0, dy: 0 });
});

ok("0 轮仍至少执行 1 轮（外部调用保证）", () => {
  assert.equal(planBlock(act(10, 10), {}, 0, 1).rounds, 1);
});

console.log(`${pass} PASS / 0 FAIL`);
