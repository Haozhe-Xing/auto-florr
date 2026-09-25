// florrio.utils content — last check for any exposed game-state accessor.
const task = await taskSpace(3);
const page = task.page("p1");

const out = await page.evaluate(() => {
  const u = window.florrio?.utils;
  if (!u) return { error: "no utils" };
  const res = {};
  for (const k of Object.keys(u)) {
    const v = u[k];
    res[k] = typeof v === "function" ? `fn(${v.length} args)` : String(v).slice(0, 200);
  }
  return res;
});

console.log(JSON.stringify(out, null, 2).slice(0, 2000));
