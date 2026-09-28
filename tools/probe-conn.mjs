// probe-conn.mjs —— 页面自己能不能连上 florr.io 的服务器？
//
// 为什么先问这个：起名页（"这朵美丽的小花叫做……"）和「连接中……」在**画面上都表现为"guest"**，
// 但成因完全不同：
//   · 若服务端连得上、只是本地账号没了 → 输入名字 + 确定 就能进
//   · 若服务端连不上 → 输什么都没用，确定只会空转
// 不想白瞎一个**永久唯一**的昵称去试错，所以先用只读探针把连通性量出来。
//
// 用法：ego-browser nodejs < probe-conn.mjs
const HOME = process.env.HOME || "";
const { SKILLS_DIR } = await import("../lib/ego-paths.mjs");
const S = SKILLS_DIR;
const core = await import(`${S}/ego-browser-core/scripts/core.mjs`);
const { registry, resolveGame } = await import(`${S}/ego-game-registry/scripts/registry.mjs`);

const reg = await registry();
const { key, def } = resolveGame(reg, "florr.io");
const { page } = await core.ensureSpace(key, def, {});
await page.waitForTimeout(2000);

const r = await page.evaluate(async () => {
  const out = { online: navigator.onLine, url: location.href };
  const timeit = async (label, fn, ms = 10000) => {
    const t0 = performance.now();
    try {
      const v = await Promise.race([fn(), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);
      out[label] = { ok: true, ms: Math.round(performance.now() - t0), v };
    } catch (e) {
      out[label] = { ok: false, ms: Math.round(performance.now() - t0), err: String(e && e.message || e) };
    }
  };
  await timeit("endpoint", async () => {
    const res = await fetch("https://api.n.m28.io/endpoint/florrio/findEach/", { cache: "no-store" });
    const j = await res.json();
    return { status: res.status, zones: Object.keys(j.zones || {}).length, sample: JSON.stringify(j).slice(0, 200) };
  });
  await timeit("ws", () => new Promise((res, rej) => {
    // 用 API 给的首个节点建一条 WS，看能不能 open
    fetch("https://api.n.m28.io/endpoint/florrio/findEach/", { cache: "no-store" })
      .then((x) => x.json())
      .then((j) => {
        const first = Object.values(j.zones || {})[0];
        const host = first && first.host;
        if (!host) return rej(new Error("no host in zones"));
        const ws = new WebSocket(`wss://${host}/`);
        ws.onopen = () => { ws.close(); res(`open ${host}`); };
        ws.onerror = () => rej(new Error(`ws error ${host}`));
        setTimeout(() => rej(new Error("ws timeout")), 8000);
      })
      .catch(rej);
  }));
  return out;
});
console.log(JSON.stringify(r, null, 1));
