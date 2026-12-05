// Smoke test: verify dsh ego-browser workflow can reach florr.io.
// Prints spaceId so later rounds can resume the SAME task space.
const task = await taskSpace("florr.io autoplay");
const page = task.page("p1");

await page.goto("https://florr.io/", { waitUntil: "domcontentloaded" });
await page.waitForTimeout(15000); // allow Cloudflare JS challenge to settle

const shot = await page.screenshot({
  path: (process.env.HOME || "") + "/WorkBuddy/2026-09-13-15-36-12/florr-runs/ego-probe.png",
});

console.log(
  JSON.stringify(
    {
      spaceId: task.spaceId,
      page: page.label,
      url: await page.url(),
      title: await page.title(),
      screenshot: shot,
    },
    null,
    2,
  ),
);
