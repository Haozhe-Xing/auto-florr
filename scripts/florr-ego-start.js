// Click the "开始" (start) button to enter the game world.
const task = await taskSpace(3);
const page = task.page("p1");

await page.mouse.click(1035, 444, { label: "start game" });
await page.waitForTimeout(8000);

const shot = await page.screenshot({
  path: (process.env.HOME || "") + "/WorkBuddy/2026-09-13-15-36-12/florr-runs/ego-started.png",
});
console.log(JSON.stringify({ screenshot: shot }, null, 2));
