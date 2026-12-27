// 接龙 drag 定点验证：零模型调用。只取牌桌区域内的明牌（排除背扣图 xmasback），
// 宿主直接注入一次 drag，对比 Moves 计数。回答"这个站点接不接受 drag"这个单一问题。
import fs from "node:fs";
import path from "node:path";
const ROOT = "__HOME__/.dsh/team-game/v2";
const P = await import("file://" + path.join(ROOT, "lib/probe.mjs"));
const task = await taskSpace("team-game-v2-dragprobe");
const page = task.page("p1");
const URL = "https://cardgames.io/solitaire/";
await page.goto(URL, { waitUntil: "domcontentloaded", timeout: 45000 });
await page.waitForTimeout(2500);
const out = [];
const log = (o) => { out.push(o); console.log(JSON.stringify(o)); };
const readMoves = async () => {
  const s = await P.scan(page);
  const m = String(s?.text || "").match(/(\d+)\s*Moves/i);
  return m ? Number(m[1]) : null;
};

// 牌桌区域：从实测截图取（viewport 1250x519）——牌桌 x 320-720, y 90-450
const cards = await page.evaluate(() => {
  const els = Array.from(document.querySelectorAll("div,span,td"))
    .filter((e) => {
      const cs = getComputedStyle(e);
      const bg = cs.backgroundImage || "";
      const r = e.getBoundingClientRect();
      return bg.includes("url") && !bg.includes("xmasback") &&
             r.width >= 40 && r.width <= 90 && r.height >= 50 && r.height <= 130 &&
             r.x >= 300 && r.x <= 780 && r.y >= 80 && r.y <= 400;
    })
    .map((e) => {
      const r = e.getBoundingClientRect();
      return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), bg: (getComputedStyle(e).backgroundImage || "").split("/").pop().slice(0, 40) };
    });
  return els;
});
const before = await readMoves();
log({ phase: "before", moves: before, faceUpCards: cards.length, sample: cards.slice(0, 10) });

// 选一对不同列的明牌：按 x 分组，取最右两张明牌的“底部那张”（y 最大）
const byCol = new Map();
for (const c of cards) {
  const col = Math.round(c.x / 40);
  const prev = byCol.get(col);
  if (!prev || c.y > prev.y) byCol.set(col, c);
}
const bottoms = [...byCol.values()].sort((a, b) => a.x - b.x);
log({ phase: "bottoms", list: bottoms });

if (bottoms.length >= 2) {
  const from = bottoms[bottoms.length - 1];           // 最右列明牌
  const to = bottoms[0];                              // 最左列明牌（红黑交替才有机会合法）
  log({ phase: "drag-plan", from: [from.x, from.y], to: [to.x, to.y] });
  await page.mouse.move(from.x, from.y, { label: "drag:from" });
  await page.mouse.down();
  await page.waitForTimeout(120);
  const steps = 12;
  for (let i = 1; i <= steps; i++) {
    await page.mouse.move(Math.round(from.x + ((to.x - from.x) * i) / steps), Math.round(from.y + ((to.y - from.y) * i) / steps));
    await page.waitForTimeout(16);
  }
  await page.waitForTimeout(260);
  await page.mouse.up();
  await page.waitForTimeout(800);
  const after = await readMoves();
  log({ phase: "after", moves: after, moved: after !== before });
  await page.screenshot({ path: path.join(ROOT, "runs", "solitaire-dragprobe.final.png") });
}
fs.writeFileSync(path.join(ROOT, "evidence", "dragtest", "probe.json"), JSON.stringify(out, null, 1));
