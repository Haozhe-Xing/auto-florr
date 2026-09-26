// smoke-egolite.mjs —— 真浏览器端到端冒烟，**跑在 ego lite 里**。
//
//   ~/.local/bin/ego-browser nodejs < smoke-egolite.mjs
//
// 它要证明的是"**这条链路真的能驱动一个真浏览器**"，而不是"函数返回了东西"：
//
//   打开任务空间 → 打开 florr.io → 截图落 PNG → 像素解码
//   → **跑注册表里的真实开局流程 def.entry**（钉界面语言 / 点游客 / 起名页 / 点开始）
//   → 三页识别（认得出局内 HUD 经验条）→ 相对坐标换算 → 点击禁区真的拦得住 → 释放空间
//
// 🔴 为什么必须是 ego lite，不能是"自开一个 Chrome"（2026-09-26 实测，两条都是硬的）：
//    ① 自开 Chrome 用的是**全新 profile**，没有登录态，页面永远停在 Cloudflare / Loading
//       （判据：canvas 出了、但草地占比 0%，等 120s 还是 0%），因为 ctx.cookies() = 0 个；
//    ② 这个沙箱里 Chrome 进程约 **15s** 就被回收，之后一切调用都是
//       `Target page, context or browser has been closed`。
//   而生产上跑的就是 `ego-browser nodejs`（见 overlay/scripts/daemon.sh 里那句
//   `"$CLI" nodejs < "$TMP"`）—— 同一个浏览器、同一份登录态、同一份代码。
//
// 隔离纪律（否则会打搅正在跑的挂机）：
//   ① EGO_RUNS_DIR 指到临时目录 → core.mjs 的 RUNS_DIR 是加载期读的，所以**必须在
//      import 之前**设好（它支持 EGO_RUNS_DIR，见 tools/publish-dsh.sh 的补丁）；
//   ② state 文件（~/.workbuddy/ego-game-state.json）是全局共享的、路径写死，
//      所以调用 saveSpace 前先备份、结束后还原。
//
// 退出码：0 = 无失败（可能有 SKIP）；1 = 有失败（最后会打出失败清单）。

import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";

const HOME = process.env.HOME || os.homedir();
const VENDOR = process.env.EGO_VENDOR || path.join(HOME, ".dsh", "skills", "florr-autoplay", "vendor");
// 仓库根：本文件在 extras/dsh/florr-autoplay/tests/ 下，往上四级。
// ⚠️ 不能拼 ~/.workbuddy/skills —— 那正是这套移植要摆脱的假设（而且测出来的会是另一份代码）。
const REPO = new URL("../../../../", import.meta.url).pathname.replace(/\/$/, "");

// ---- 隔离：必须在 import core 之前设好（RUNS_DIR 是模块加载期读的）----
const TMP = await fs.mkdtemp(path.join(os.tmpdir(), "florr-smoke-"));
process.env.EGO_RUNS_DIR = process.env.EGO_RUNS_DIR || path.join(TMP, "runs");

let pass = 0;
let fail = 0;
let skipped = 0;
const failures = [];
const ok = (name, cond, extra = "") => {
  if (cond) {
    pass += 1;
    console.log(`  ✅ ${name}`);
  } else {
    fail += 1;
    failures.push(name);
    console.log(`  ❌ ${name}${extra ? `  —— ${extra}` : ""}`);
  }
};
const head = (s) => console.log(`\n${s}`);
const skip = (name, reason) => {
  skipped += 1;
  console.log(`  ⏭️  ${name}  —— SKIP：${reason}`);
};

// 🔴 Cloudflare 判据：认得出人机验证页文案，且**不误伤**正常游戏页文案。
//    下面除了用它判页面，还额外加两条"判据自检"的纯断言 —— 顺序不能反，
//    否则就会出现"因为判据写错了所以跳过"这种自欺。
const CF_RE = /just a moment|checking your browser|verify you are human|attention required|cf-please-wait|enable javascript and cookies|please turn javascript on|安全验证|人机验证|请完成安全验证|浏览器验证/i;
const cfProbe = async (page) => {
  let text = "";
  try {
    text = String(await page.evaluate(() =>
      (document && document.body ? (document.body.innerText || "") : "")) || "");
  } catch {
    try { text = String(await page.url() || ""); } catch { text = ""; }
  }
  return { hit: CF_RE.test(text), text: text.replace(/\s+/g, " ").trim().slice(0, 160) };
};

let core = null;
let space = null;
let stateBackup = null;
const STATE_PATH = path.join(HOME, ".workbuddy", "ego-game-state.json");

try {
  head("── 装配");
  const corePath = path.join(VENDOR, "ego-browser-core", "scripts", "core.mjs");
  const pixelsPath = path.join(VENDOR, "ego-browser-core", "scripts", "pixels.mjs");
  const registryPath = path.join(VENDOR, "ego-game-registry", "scripts", "registry.mjs");
  const monitorPath = path.join(VENDOR, "ego-game-daemon", "scripts", "monitor.mjs");
  for (const p of [corePath, pixelsPath, registryPath, monitorPath]) {
    if (!existsSync(p)) throw new Error(`缺文件：${p}\n（先跑 tools/publish-dsh.sh）`);
  }
  // 🔴 后端的正身：必须是 ego lite 那份。它里面有 ensureSpace/ensureViewport 等，
  //    没有 launchPersistentContext —— 见过 Playwright 版的就知道后者是要命的分叉。
  const coreSrc = await fs.readFile(corePath, "utf8");
  ok("vendor 里的 core.mjs 是 ego-browser 后端（无 Playwright 分叉）",
    /export async function ensureSpace/.test(coreSrc) && !/launchPersistentContext/.test(coreSrc),
    /launchPersistentContext/.test(coreSrc) ? "这份 core.mjs 是被覆盖过的 Playwright 后端" : "");
  core = await import(corePath);
  const pixels = await import(pixelsPath);
  const registry = await import(registryPath);
  const mon = await import(monitorPath);

  // registry.mjs 里 game(name) 返回的是 **{key, def}** —— 不是 def 本身，
  // 直接拿当 def 会使 def.url 恒为 undefined，然后 ensureSpace 拿着空 url 去守卫。
  const { def } = await registry.game("florr.io");
  ok("从注册表拿到 florr.io 定义", !!def && !!def.url, def ? "" : "game('florr.io') 返回空");
  ok("RUNS_DIR 已跟着 EGO_RUNS_DIR 走", core.RUNS_DIR === process.env.EGO_RUNS_DIR,
    `实际 ${core.RUNS_DIR}`);
  console.log(`     runs    = ${core.RUNS_DIR}`);
  console.log(`     def.url = ${def.url}`);

  head("── 任务空间 + 页面");
  const t0 = Date.now();
  space = await core.ensureSpace("florr.io", def, {});
  const { page, task } = space;
  ok("ensureSpace 返回 page", !!page && typeof page.goto === "function");
  ok("page 是 ego-browser 的 page（有 info/cdp/targetId/label）",
    typeof page.info === "function" && typeof page.cdp === "function" &&
    typeof page.targetId === "string" && typeof page.label === "string",
    `info=${typeof page.info} cdp=${typeof page.cdp} targetId=${typeof page.targetId} label=${typeof page.label}`);
  ok("ensureSpace 给了 task（收尾要用 task.finish 释放标签页）", !!task && typeof task.finish === "function");
  console.log(`     启动 + 取页面耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  console.log(`     reason = ${space.reason}   reused = ${space.reused}   urlFix = ${JSON.stringify(space.urlFix)}`);

  const u = String(await page.url() || "");
  ok("页面在 florr.io 上（URL 守卫生效）", u.startsWith("https://florr.io") || u.startsWith("http://florr.io"),
    `实际 url = ${u}`);

  head("── 视口 / 坐标");
  const vpPin = await core.pinViewport(page);
  ok("pinViewport 不抛错", vpPin && typeof vpPin.ok === "boolean", JSON.stringify(vpPin));
  const vp = await core.viewport(page);
  ok("viewport 是 1910x842（注册表坐标就是按这一档标定的）",
    Math.abs(vp.w - 1910) < 4 && Math.abs(vp.h - 842) < 4, JSON.stringify(vp));
  const vpEns = await core.ensureViewport(page);
  ok("ensureViewport 说视口正常（无需重钉）", vpEns && vpEns.ok === true, JSON.stringify(vpEns));
  const [ax, ay] = await core.at(page, 0.5, 0.5);
  ok("at(0.5,0.5) 落在视口中心", Math.abs(ax - vp.w / 2) <= 1 && Math.abs(ay - vp.h / 2) <= 1, `${ax},${ay}`);
  ok("probeAlive：主线程活着", (await core.probeAlive(page, 3000)) === true);

  head("── 截图 + 像素");
  let s = await core.shot(page, "florr.io", "smoke");
  ok("shot 落盘了 PNG", existsSync(s.screenshot), s.screenshot);
  let img = pixels.decodePng(await fs.readFile(s.screenshot));
  ok("PNG 解码成功且尺寸与视口一致",
    img.width === vp.w && img.height === vp.h, `解码 ${img.width}x${img.height} vs 视口 ${vp.w}x${vp.h}`);
  ok("解码结果是 8bit RGB（bpp=3，pixels.crop 的口径）", img.bpp === 3 && img.colorType === 2,
    `bpp=${img.bpp} colorType=${img.colorType}`);
  ok("latest.png 便利副本也写了", existsSync(s.latest), s.latest);

  head("── Cloudflare 挑战页检测（判据自检）");
  ok("CF 判据认得出典型挑战页文案",
    CF_RE.test("Just a moment...") && CF_RE.test("Checking your browser before accessing florr.io") &&
    CF_RE.test("请完成安全验证 —— 正在验证您是否为人类"));
  ok("CF 判据不误伤正常游戏页文案",
    !CF_RE.test("Start your flower") && !CF_RE.test("Play as Guest") && !CF_RE.test("Loading…"));
  const cf = await cfProbe(page);
  console.log(`     挑战页命中 = ${cf.hit}   页面文案 = ${cf.text || "(空)"}`);

  head("── 等 canvas 就绪（加载期）");
  // 🔴 这一段**不是**断言，是 diagnostics。曾经把它做成"草地绿占比 ≥40%"的断言 ——
  //    那是给**全新 profile**（深色 Loading 底）写的。换成已登录的 ego lite 之后，
  //    首屏也是深色 Loading，而真正进入游戏要等 `def.entry` 里那步 `click 开始` +
  //    30s 等待；用"进局前的草地占比"去断言，只会把**正确的一次流程**判成失败
  //    （2026-09-26 实测：草地占比卡在 0.2%，而同一轮跑完入口后 readXp 直接 ok:true）。
  //    能证明"画面画出来了"的是**后面的三页识别**，不是这里的中间态。
  const grassFrac = (im) => {
    let n = 0;
    let hit = 0;
    for (let y = 0; y < im.height; y += 4) {
      for (let x = 0; x < im.width; x += 4) {
        const p = pixels.rgbAt(im, x, y);
        n += 1;
        if (p && p[0] > 45 && p[0] < 105 && p[1] > 120 && p[1] < 195 && p[2] > 60 && p[2] < 135 && p[1] - p[2] > 25) hit += 1;
      }
    }
    return n ? hit / n : 0;
  };
  if (cf.hit) {
    const why = "页面被 Cloudflare 人机验证挡住，属冷启动环境问题";
    skip("真实入口步骤全部跑完（没有抛错）", why);
    skip("入口跑完后进到局内（左上角经验条认得出）", why);
    skip("标题页「开始」按钮不再出现在局内画面里", why);
    skip("局内画面不被误判成死亡页", why);
    img = null;
  } else {
    let waited = 0;
    let frac = grassFrac(img);
    let canvases = 0;
    while (waited < 20) {
      waited += 1;
      try { canvases = await page.evaluate(() => document.querySelectorAll("canvas").length); } catch { canvases = -1; }
      if (waited % 5 === 0 || canvases > 0) {
        console.log(`     ${waited * 3}s：canvas=${canvases}  草地占比 ${(frac * 100).toFixed(1)}%`);
      }
      if (canvases > 0) break;
      await page.waitForTimeout(3000);
      s = await core.shot(page, "florr.io", `wait${waited}`);
      img = pixels.decodePng(await fs.readFile(s.screenshot));
      frac = grassFrac(img);
    }
    ok("canvas 已出现（页面真的在渲染）", canvases > 0, `canvas=${canvases}，等了 ${waited * 3}s`);
  }

  head("── 跑注册表里的真实入口（def.entry）");
  // def.entry 那几步正好把 waitCanvas / ensureStorage（界面语言 + 自动重载）/ clickAt /
  // probe / loginIfAsked（起名页）/ click（开始）全跑一遍 —— 也就是**生产环境开局走的那条路**。
  if (img) {
    const tEntry = Date.now();
    let entryLog = null;
    let entryErr = null;
    try {
      entryLog = await core.runSteps(page, def.entry, { def, key: "florr.io" });
    } catch (err) {
      entryErr = err;
    }
    console.log(`     入口耗时 ${((Date.now() - tEntry) / 1000).toFixed(1)}s`);
    for (const l of entryLog || []) console.log(`       · ${l}`);
    if (entryErr) console.log(`     ⚠️ ${String((entryErr && entryErr.message) || entryErr).slice(0, 140)}`);
    ok("真实入口步骤全部跑完（没有抛错）", !entryErr,
      entryErr ? String((entryErr && entryErr.message) || entryErr).slice(0, 120) : "");

    s = await core.shot(page, "florr.io", "after-entry");
    img = pixels.decodePng(await fs.readFile(s.screenshot));

    head("── 三页识别（真帧）");
    // 返回值是 {found, at?, box?, source} —— 不是 {ok, ...}。
    const xp = mon.readXp(img);
    const menu = mon.detectMenuStart(img);
    const dead = mon.detectDeathRespawn(img);
    const inGame = xp && xp.ok === true;
    console.log(`     readXp = ${JSON.stringify(xp).slice(0, 140)}`);
    console.log(`     detectMenuStart = ${JSON.stringify(menu)}`);
    console.log(`     detectDeathRespawn = ${JSON.stringify(dead).slice(0, 120)}`);
    ok("入口跑完后进到局内（左上角经验条认得出）", !!inGame, JSON.stringify(xp).slice(0, 120));
    ok("标题页「开始」按钮不再出现在局内画面里", !!(menu && menu.found === false), JSON.stringify(menu));
    ok("局内画面不被误判成死亡页", !!(dead && dead.found === false), JSON.stringify(dead).slice(0, 100));

    try {
      const evDir = path.join(REPO, "tools", "evidence");
      await fs.mkdir(evDir, { recursive: true });
      const ev = path.join(evDir, inGame ? "smoke-egolite-ingame.png" : "smoke-egolite-not-ingame.png");
      await fs.copyFile(s.screenshot, ev);
      console.log(`     证据帧：${ev}`);
    } catch {
      /* 证据是加分项，不参与判定 */
    }
  }

  head("── 点击禁区");
  core.setClickGuard((fx, fy) => (fx > 0.9 ? "测试用禁区" : null));
  let blocked = null;
  try {
    await core.clickAt(page, 0.95, 0.5, "应当被拦下");
  } catch (e) {
    blocked = e;
  }
  ok("命中禁区的点击被抛错拦下（不能静默返回）", !!blocked && blocked.blocked === true,
    blocked ? String(blocked.message).slice(0, 80) : "居然没抛错");
  ok("getClickGuard 能取回守卫", typeof core.getClickGuard() === "function");
  core.setClickGuard(null);

  head("── saveSpace / 释放空间");
  stateBackup = existsSync(STATE_PATH) ? await fs.readFile(STATE_PATH) : null;
  await core.saveSpace("florr.io", space.task, page);
  const state = JSON.parse(await fs.readFile(STATE_PATH, "utf8"));
  ok("saveSpace 写进了 spaceId / label / url",
    !!(state["florr.io"] && state["florr.io"].spaceId && state["florr.io"].label === "p1"),
    JSON.stringify(state["florr.io"]).slice(0, 120));
  try {
    await task.finish({ keep: [] });
    ok("task.finish 释放了标签页", true);
  } catch (e) {
    ok("task.finish 释放了标签页", false, String(e && e.message).slice(0, 100));
  }
} catch (err) {
  console.log(`\n💥 冒烟中途抛错：${String((err && err.stack) || err).split("\n").slice(0, 6).join("\n")}`);
  fail += 1;
  failures.push(`抛错：${String((err && err.message) || err).slice(0, 100)}`);
} finally {
  // 还原全局 state 文件（路径写死，没有 env 开关）
  try {
    if (stateBackup !== null) await fs.writeFile(STATE_PATH, stateBackup);
  } catch {
    /* 还原失败不影响判定 */
  }
  try {
    if (space && space.task) await space.task.finish({ keep: [] });
  } catch {
    /* 释放不了就算了，标签页留给用户 */
  }
}

console.log("\n" + "─".repeat(60));
if (fail === 0) {
  console.log(`✅ 冒烟通过：${pass} 项，0 失败${skipped ? `，${skipped} 项 SKIP` : ""}`);
  if (skipped) {
    console.log("   ⏭️  未验证的断言：");
    console.log(`      ${skipped} 项因 Cloudflare 挑战页跳过 —— 重跑即可覆盖`);
  }
} else {
  console.log(`❌ 冒烟失败：${pass} 通过 / ${fail} 失败${skipped ? ` / ${skipped} 跳过` : ""}`);
  for (const f of failures) console.log(`   · ${f}`);
  process.exitCode = 1;
}
console.log(`（临时目录未清理，便于事后翻证据：${TMP}）`);
