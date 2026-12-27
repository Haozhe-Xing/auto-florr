import fs from "node:fs";
const url = process.env.SHELL_URL || "https://shellgame.me/";
const task = await taskSpace("hybrid-probe-shell");
const page = task.page("p1");
try { await page.dismissDialog(); } catch {}
await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });
await page.waitForTimeout(4000);
const text = (await page.evaluate(() => (document.body.innerText || "").slice(0, 700))).replace(/\s+/g, " ");
const btns = await page.evaluate(() =>
  Array.from(document.querySelectorAll("button,a,[role=button]")).map((e) => ({
    t: (e.innerText || "").trim().slice(0, 30),
    x: Math.round(e.getBoundingClientRect().left + e.getBoundingClientRect().width / 2),
    y: Math.round(e.getBoundingClientRect().top + e.getBoundingClientRect().height / 2),
    w: Math.round(e.getBoundingClientRect().width),
  })).filter((b) => b.t && b.w > 30).slice(0, 12));
const vp = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
await page.screenshot({ path: "__HOME__/.dsh/team-game/hybrid/runs/probe-shell.png" }).catch(() => {});
console.log(JSON.stringify({ url, vp, text, btns }, null, 2));
