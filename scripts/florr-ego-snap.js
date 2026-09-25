// Resume the SAME task space (3) and inspect the landing page structure.
const task = await taskSpace(3);
const page = task.page("p1");

console.log(await page.snapshot());
