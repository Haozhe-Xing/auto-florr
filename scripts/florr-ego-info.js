// Report viewport/DPR so canvas-click coordinates can be mapped correctly.
const task = await taskSpace(3);
const page = task.page("p1");

const info = await page.info();
const dpr = await page.evaluate(() => ({
  dpr: window.devicePixelRatio,
  innerW: window.innerWidth,
  innerH: window.innerHeight,
  canvas: (() => {
    const c = document.querySelector("canvas");
    return c ? { w: c.width, h: c.height, cw: c.clientWidth, ch: c.clientHeight } : null;
  })(),
}));

console.log(JSON.stringify({ info, dpr }, null, 2));
