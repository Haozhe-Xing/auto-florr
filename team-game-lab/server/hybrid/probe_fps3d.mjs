import fs from "node:fs";
const task = await taskSpace("hybrid-fps3d-probe");
const page = task.page("p1");
try { await page.dismissDialog(); } catch {}
await page.goto("file://__HOME__/.dsh/team-game/hybrid/testpage/fps3d.html",
                { waitUntil: "domcontentloaded", timeout: 30000 });
await page.waitForTimeout(1500);
const vp = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
await page.screenshot({ path: "__HOME__/.dsh/team-game/hybrid/runs/probe-fps3d.png" });
console.log(JSON.stringify({ vp }));
