// Click the canvas-drawn "play as guest" button, then observe the result.
const task = await taskSpace(3);
const page = task.page("p1");

await page.mouse.click(960, 376, { label: "play as guest" });
await page.waitForTimeout(6000);

const shot = await page.screenshot({
  path: (process.env.EGO_RUNS_DIR || "florr-runs")/ego-guest.png",
});
console.log(JSON.stringify({ url: await page.url(), screenshot: shot }, null, 2));
