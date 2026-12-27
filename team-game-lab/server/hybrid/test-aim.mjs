// 零 token 单测：确定性瞄准纯函数（无浏览器、无模型）。
// 运行：node test-aim.mjs
import assert from "node:assert/strict";
import { AIM, isEnemyPixel, clusterPoints, pickTarget, stepTo, selectAim } from "./aim_logic.mjs";

let pass = 0;
const ok = (name, fn) => { try { fn(); pass++; console.log("PASS " + name); }
  catch (e) { console.error("FAIL " + name + ": " + e.message); process.exitCode = 1; } };

ok("暖色高亮敌人通过，地面/天空/武器被排除", () => {
  assert.equal(isEnemyPixel(255, 253, 247), true);   // 蛋核心 #fffdf7
  assert.equal(isEnemyPixel(232, 201, 160), true);   // 蛋边缘 #e8c9a0
  assert.equal(isEnemyPixel(168, 154, 124), false);  // 地面近 horizon #a89a7c
  assert.equal(isEnemyPixel(92, 83, 64), false);     // 地面远 #5c5340
  assert.equal(isEnemyPixel(79, 168, 224), false);   // 天空顶 #4fa8e0
  assert.equal(isEnemyPixel(207, 234, 251), false);  // 天空底 #cfeafb（冷色）
  assert.equal(isEnemyPixel(43, 47, 54), false);     // 武器 #2b2f36
});

ok("天空浅色不因亮度高而误判（G>R 的冷色）", () => {
  assert.equal(isEnemyPixel(220, 240, 255), false);
});

ok("单点聚成一个团，不足 minPixels 被丢弃", () => {
  const pts = [{ x: 300, y: 400 }];
  assert.equal(clusterPoints(pts).length, 0);
  const many = Array.from({ length: 8 }, (_, i) => ({ x: 300 + i, y: 400 + i }));
  assert.equal(clusterPoints(many).length, 1);
});

ok("两个分离的蛋聚成两个团", () => {
  const pts = [];
  for (let i = 0; i < 10; i++) pts.push({ x: 200 + i, y: 300 + i });
  for (let i = 0; i < 10; i++) pts.push({ x: 800 + i, y: 500 + i });
  const cs = clusterPoints(pts);
  assert.equal(cs.length, 2);
  assert.ok(Math.abs(cs[0].x - 204.5) < 12);
  assert.ok(Math.abs(cs[1].x - 804.5) < 12);
});

ok("准星邻域的目标被排除，选较远的真实敌人", () => {
  const cs = [{ x: 505, y: 400, n: 20 }, { x: 300, y: 380, n: 20 }];
  const t = pickTarget(cs, { x: 500, y: 400 });
  assert.equal(t.x, 300);
});

ok("无目标时位移为 0", () => {
  assert.deepEqual(stepTo(null, { x: 500, y: 400 }),
                   { dx: 0, dy: 0, arrived: false });
});

ok("进入 deadzone 判定为到位，不再移动", () => {
  const r = stepTo({ x: 503, y: 402 }, { x: 500, y: 400 });
  assert.deepEqual(r, { dx: 0, dy: 0, arrived: true });
});

ok("远距离位移被 maxStep 截断（小步逼近不过冲）", () => {
  const r = stepTo({ x: 900, y: 400 }, { x: 500, y: 400 }, { maxStep: 46 });
  assert.equal(r.dx, 46);
  assert.equal(r.dy, 0);
  assert.equal(r.arrived, false);
});

ok("斜向位移保持方向且总长不超上限", () => {
  const r = stepTo({ x: 600, y: 500 }, { x: 500, y: 400 }, { maxStep: 46 });
  assert.ok(Math.hypot(r.dx, r.dy) <= 47);
  assert.ok(r.dx > 0 && r.dy > 0);
});

ok("selectAim 端到端：给一组采样点直接产出朝最近敌人的位移", () => {
  const pts = [];
  for (let i = 0; i < 10; i++) pts.push({ x: 700 + i, y: 450 + i });  // 偏右敌人
  const r = selectAim(pts, { x: 500, y: 400 }, { excludeRadius: 52 });
  assert.ok(r.delta.dx > 0, "应向右移动");
  assert.ok(r.target && r.target.x > 690);
});

ok("kills 语义核对：到位后仍应持续开火（由管线保证，这里只验 arrived 不阻断）", () => {
  const r = stepTo({ x: 502, y: 400 }, { x: 500, y: 400 });
  assert.equal(r.arrived, true);
  // arrived 只停 mouse_delta；autoFire 独立于瞄准，故仍能命中。
});

console.log(`\n${pass} PASS / 0 FAIL`);
