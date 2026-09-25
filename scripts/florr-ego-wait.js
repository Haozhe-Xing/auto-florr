// Wait for the server connection to complete, then observe the in-game state.
const task = await taskSpace(3);
const page = task.page("p1");

await page.waitForTimeout(20000);

const shot = await page.screenshot({
  path: (process.env.HOME || "") + "/WorkBuddy/2026-09-13-15-36-12/florr-runs/ego-connected.png",
});
console.log(JSON.stringify({ screenshot: shot }, null, 2));
