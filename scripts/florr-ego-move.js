// Dismiss the tutorial popup, then verify that the flower follows the cursor.
const task = await taskSpace(3);
const page = task.page("p1");

// Tutorial "继续" button (canvas-drawn, measured from the previous screenshot).
await page.mouse.click(1115, 233, { label: "dismiss tutorial" });
await page.waitForTimeout(1200);

// Move the cursor up-right; the flower should follow toward that direction.
await page.mouse.move(1450, 260, { label: "move flower up-right" });
await page.waitForTimeout(3500);

const shot = await page.screenshot({
  path: (process.env.HOME || "") + "/WorkBuddy/2026-09-13-15-36-12/florr-runs/ego-move.png",
});
console.log(JSON.stringify({ screenshot: shot }, null, 2));
