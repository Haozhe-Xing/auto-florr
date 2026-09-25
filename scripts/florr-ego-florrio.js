// Inspect window.florrio: does it expose live game state?
const task = await taskSpace(3);
const page = task.page("p1");

const out = await page.evaluate(() => {
  const f = window.florrio;
  if (!f) return { error: "window.florrio is missing" };

  const describe = (obj, depth = 0) => {
    const res = {};
    for (const k of Object.keys(obj)) {
      try {
        const v = obj[k];
        const t = typeof v;
        res[k] =
          t === "object" && v !== null
            ? `[${v.constructor?.name ?? "obj"}] keys=${Object.keys(v).length}`
            : t === "function"
              ? "fn"
              : String(v).slice(0, 60);
      } catch {
        res[k] = "<err>";
      }
    }
    return res;
  };

  return {
    topLevel: describe(f),
    protoKeys: Object.getOwnPropertyNames(Object.getPrototypeOf(f) ?? {}).slice(0, 40),
  };
});

console.log(JSON.stringify(out, null, 2).slice(0, 3500));
