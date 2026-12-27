import fs from "node:fs";
const ROOT="__HOME__/.dsh/team-game/hybrid";
const task = await taskSpace("hybrid-fps3d-seq");
const page = task.page("p1");
try { await page.dismissDialog(); } catch {}
await page.goto("file://__HOME__/.dsh/team-game/hybrid/testpage/fps3d.html",
                { waitUntil: "domcontentloaded", timeout: 30000 });
await page.waitForTimeout(1200);
const vp = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
const pts = [[vp.w*0.35,vp.h*0.55],[vp.w*0.5,vp.h*0.6],[vp.w*0.62,vp.h*0.58],[vp.w*0.72,vp.h*0.52]];
for (let i=0;i<pts.length;i++){
  await page.mouse.move(Math.round(pts[i][0]),Math.round(pts[i][1]),{label:"seq:"+i});
  await page.waitForTimeout(200);
  await page.screenshot({path:`${ROOT}/runs/fps3d-seq-${i}.png`});
}
console.log(JSON.stringify({vp,frames:pts.length}));
