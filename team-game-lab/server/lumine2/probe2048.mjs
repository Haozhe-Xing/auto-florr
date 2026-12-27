import fs from "node:fs";
const url = "https://gabrielecirulli.github.io/2048/";
const task = await taskSpace("lumine2-probe2048");
const page = task.page("p1");
try { await page.dismissDialog(); } catch {}
await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
await page.waitForTimeout(2500);
const text = await page.evaluate(() => (document.body.innerText || "").slice(0, 1200));
const tiles = await page.evaluate(() =>
  Array.from(document.querySelectorAll(".tile")).map(e => ({
    v: (e.innerText || "").trim(),
    r: (e.getAttribute("class") || "").replace(/tile[^ ]*/g, "").trim().slice(0, 80)
  })).slice(0, 12));
await page.screenshot({ path: "__HOME__/.dsh/team-game/lumine2/runs/probe-2048.png" });
console.log(JSON.stringify({ url, text, tiles, shot: "__HOME__/.dsh/team-game/lumine2/runs/probe-2048.png" }, null, 2));
