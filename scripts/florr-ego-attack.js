// Attack test only: aim at the nearest bee, hold LMB, then release.
// NOTE: mouse.down/up accept only { button?, clickCount? } — no `label`.
const task = await taskSpace(3);
const page = task.page("p1");

await page.mouse.move(916, 619, { label: "aim at bee" });
await page.mouse.down();
await page.waitForTimeout(2500);
await page.mouse.up();
await page.waitForTimeout(1000);

const shot = await page.screenshot({
  path: (process.env.HOME || "") + "/WorkBuddy/2026-09-13-15-36-12/florr-runs/ego-attack.png",
});
console.log(JSON.stringify({ screenshot: shot }, null, 2));
