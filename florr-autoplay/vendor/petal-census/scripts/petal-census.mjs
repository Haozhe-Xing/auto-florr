// ego-game-daemon / petal-census.mjs —— **全花瓣数量统计**（库存构成，在线扫一次）。
//
// 回答的问题："我现在到底有哪些花瓣、各几张、结构合不合理"。
//   口径（玩家 2026-09-23 定的）：**当前持有量** = 卡组槽位（已装备）+ 背包（未装备），
//   按「名字 × 稀有度」计数，再按稀有度、按角色（输出/保命/功能）汇总。
//
// 为什么是"在线扫一次"而不是读日志：日志里只有模型当时**认出来**的那些，且是历史快照；
// 要"此刻最真实"的库存，就得开面板逐格认一遍。
//   ⚠️ 代价：开背包期间人物站着不动，**必须先停挂机**，否则两个进程抢鼠标、结果不可信。
//
// ⚠️ 怎么跑：必须用 `ego-browser nodejs` —— `taskSpace` 是它注入的**全局**，
//    裸 `node` 跑会在 core.ensureSpace 里报 `taskSpace is not defined`（实测踩到）。
//    所以本文件**只导出函数、不自动执行**，由 `petal-census.sh` 包一层 -e 调用：
//      bash petal-census.sh [--html /tmp/petal-census.html] [--max-scan 48]
//
// 统计口径本身是纯函数 `censusOf`（不碰浏览器、不调模型），单测见 test-petal-census.mjs。

import { readFileSync } from "node:fs";

const SELF = decodeURIComponent(import.meta.url.replace(/^file:\/\//, ""));
const SCRIPTS_DIR = SELF.slice(0, SELF.lastIndexOf("/"));
const SKILL_DIR = SCRIPTS_DIR.slice(0, SCRIPTS_DIR.lastIndexOf("/"));
const SKILLS_ROOT = SKILL_DIR.slice(0, SKILL_DIR.lastIndexOf("/"));
const HOME = process.env.HOME || "";
// 🔴 2026-10-02：原来这里写死 ~/.workbuddy/ego-game-runs（连环境变量都不认），
//    在 dsh 通道上一跑就去找 WorkBuddy 的目录。现在跟 core.mjs 同口径：显式优先，
//    缺省落 ~/.dsh/florr-runs。
const RUNS = process.env.EGO_RUNS_DIR || `${HOME}/.dsh/florr-runs`;

// ---------------------------------------------------------------- 前置：确保在局内
//
// ⚠️ 为什么必须有这一段（2026-09-23 实测踩到）：挂机一停，页面会自己回到**标题页**；
//    标题页上没有背包按钮，`readBackpack` 会老老实实报"点了没开" —— 但那不是点击失效，
//    是**根本不在能开背包的画面上**。只处理死亡页不够，三页都得认：
//      局内（有底部花瓣栏）→ 直接开；死亡页 → 先复活；标题页 → 先点「开始」；
//      剩下的（加载页/连接浮层）→ 只能等。
//
// 判局内用 `hudBarFrac`（daemon.mjs 导出，纯像素、与界面语言无关）：底部花瓣栏黄框占比，
// 实测非局内帧 ≤0.026、局内帧 ≥0.050，阈值 0.04 落在空谷（SKILL.md 里有这段分布）。
// ⚠️ 导入 daemon.mjs 只为拿这个纯函数 —— 它顶部只有 await import，没有自执行副作用。
export async function ensureInGame(page, key, def, deps, opts = {}) {
  const { core, pixels, mon, fs, hudBarFrac } = deps;
  const enterMs = Number(opts.enterMs ?? 180000);   // 这游戏加载极慢，给足 3 分钟
  //
  // ⚠️ 阈值为什么是 **0.03 而不是 daemon 的 0.04**（2026-09-23 实测，代价是"白等 3 分钟"）：
  //    点完「开始」后 hud 从 0.0346 稳在 0.0354 整整 180s，一直判"没进局" —— 其实**早就进去了**。
  //    真机三页实测：标题页 **0.0000**、死亡页 **0.0228**、局内 **0.0346~0.0364**。
  //    0.04 落在局内区间**里面**（SKILL.md 记的"局内最小 0.050"是更早的布局，卡组栏下移后
  //    掉到了 0.035 一带），0.03 才落在"死亡 0.0228 / 局内 0.0346"的空谷里。
  //    ⚠️ 别拿 `readDeck().ok` 当替代判据 —— 实测标题页上它也返回 valid=12（找不到真花瓣栏时会
  //    兜底成固定网格），一用就变成"永远判在局内"。
  const hudBarMin = Number(opts.hudBarMin) > 0 ? Number(opts.hudBarMin) : 0.03;
  const notes = [];
  let last = null;

  for (let round = 0; round < 3; round++) {
    const shot = await core.shot(page, key, `census-pre${round}`);
    const img = pixels.decodePng(await fs.readFile(shot.screenshot));
    last = img;

    if (hudBarFrac(img) >= hudBarMin) return { ok: true, img, notes };

    const dead = mon.detectDeathRespawn(img);
    if (dead.found) {
      notes.push("扫描前在死亡结算页，已先复活");
      await core.clickAt(page, dead.at[0], dead.at[1], "复活");
      await page.waitForTimeout(4000);
      continue;
    }

    const ms = mon.detectMenuStart(img);
    if (ms.found) {
      const at = ms.at || def?.menuStartAt || null;
      if (!at) { notes.push("在开始页但没定位到「开始」按钮"); break; }
      notes.push(`扫描前在标题页，已点「开始」(${at[0]},${at[1]})`);
      await core.clickAt(page, at[0], at[1], "开始");
      // 点了之后是漫长的加载：轮询等花瓣栏出现，别用"睡固定秒"赌。
      const t0 = Date.now();
      while (Date.now() - t0 < enterMs) {
        await page.waitForTimeout(6000);
        const s2 = await core.shot(page, key, "census-enter");
        const i2 = pixels.decodePng(await fs.readFile(s2.screenshot));
        last = i2;
        if (hudBarFrac(i2) >= hudBarMin) {
          notes.push(`等 ${Math.round((Date.now() - t0) / 1000)}s 后进入对局`);
          return { ok: true, img: i2, notes };
        }
        // 加载途中万一又落到死亡页（极端：秒死），交给下一轮循环处理
        if (mon.detectDeathRespawn(i2).found) break;
      }
      // ⚠️ 超时就**收手**，不要再点一次「开始」：那颗按钮在加载完成后就不存在了，
      //    照原坐标补点只会点在局内的空地上。三次机会是给"页面状态没认清"用的，
      //    不是给"点了没反应就再点"用的 —— 点不中如实报失败，人看一眼比机器瞎试便宜。
      notes.push(`点了开始但 ${Math.round(enterMs / 1000)}s 内没进对局（加载超时）`);
      break;
    }

    // 加载页 / 连接浮层：既没花瓣栏也没按钮，只能等。
    await page.waitForTimeout(6000);
  }
  return { ok: false, img: last, notes };
}

// ---------------------------------------------------------------- 名字归一（纯函数）
//
// ⚠️ 为什么必须归一（2026-09-23 实测）：模型同一批格子有时答中文、有时答英文，
//    于是「基本」和「basic」在报表里被算成**两种卡** —— 这正好是"统计口径失真"里最阴的一种，
//    因为它看起来完全正常（两行都填着数），只有横向对比时才发现总数不对。
//    表与 `loadout.mjs` 的识别提示词同源（test-petal-census.mjs 会去那边把表抠出来对一遍，
//    两边漂移了立刻红）。
export const ZH_NAME = {
  基本: "basic", 玫瑰: "rose", 刺: "stinger", 尖刺: "stinger", 轻: "light",
  米: "rice", 大米: "rice", 豌豆: "peas", 玉米: "corn", 石头: "rock", 岩石: "rock",
  沙子: "sand", 仙人掌: "cactus", 海星: "starfish", 丝兰: "yucca", 叶子: "leaf",
  大丽花: "dahlia", 更快: "faster", 磁铁: "magnet", 蛛网: "web", 花粉: "pollen",
  蜜蜂: "bee", 蜂: "bee",
};

// 模型答不出来时会塞这些"看起来像名字"的垃圾 —— 不滤掉就会在报表里多出一行 "unknown"。
// 实测收集：unknown（最常见）、unspecified、null、none … —— 都是它"不敢猜"时的托词。
const JUNK_NAME = new Set([
  "", "null", "none", "unknown", "unspecified", "unclear", "n/a", "na", "?", "-",
  "无", "未知", "未指定", "other", "misc", "item", "petal", "花瓣",
]);

export function canonName(v) {
  const s = String(v ?? "").trim().toLowerCase();
  if (JUNK_NAME.has(s)) return null;
  const name = ZH_NAME[s] || s;
  // 长度 <3 的碎片一律丢：真花瓣名最短也是 3 个字母（bee/peas/rose…），
  // 短名只可能是把格子右上角的数量角标「xN」认成了名字（实测读到过 "n"）。
  if (name.length < 3) return null;
  return name;
}

// ---------------------------------------------------------------- 统计核心（纯函数，可单测）
//
// 为什么要抽成纯函数：扫描（要浏览器、要 VLM）和统计（纯算术）必须分开，
// 否则"数得对不对"这件事只能靠在线跑一次才验证得了 —— 而在线跑一次很贵（要停挂机、要开面板）。
// 抽出来之后 test-petal-census.mjs 可以拿固定输入钉死口径。
export function censusOf(rows = [], rules = null) {
  const RANK_ORDER = ["common", "unusual", "rare", "epic", "legendary", "mythic", "ultra", "super", "eternal", "unique"];
  const byKey = new Map();
  for (const r of rows) {
    if (!r || !r.name) continue;
    // ⚠️ 必须 **trim 之后再判空**：只判 `!r.name` 的话，模型给的 "  "（空白串）会被当成
    //    一种卡统计进来，报表里多出一行无名卡（单测 ⑤ 钉的正是这条）。
    const name = String(r.name).trim();
    if (!name) continue;
    const rarity = r.rarity || null;
    const k = `${name}|${String(rarity ?? "?")}`;
    const cur = byKey.get(k) || {
      name,
      rarity,
      role: r.role || null,
      equipped: 0,
      bag: 0,
    };
    if (r.where === "equipped") cur.equipped += 1;
    else cur.bag += 1;
    byKey.set(k, cur);
  }
  // role 缺失时补一个（让调用方不必非得传 roleOf 的结果，纯函数也能自洽）
  const items = [...byKey.values()].map((it) => ({ ...it, total: it.equipped + it.bag }));
  // 排序：稀有度高 → 张数多 → 名字。稳定可复现，报表不会每次顺序都跳。
  items.sort((a, b) => {
    const ra = RANK_ORDER.indexOf(a.rarity);
    const rb = RANK_ORDER.indexOf(b.rarity);
    if (ra !== rb) return rb - ra;
    if (a.total !== b.total) return b.total - a.total;
    return String(a.name).localeCompare(String(b.name));
  });
  const byRarity = {};
  const byRole = {};
  for (const it of items) {
    const rk = it.rarity || "unknown";
    byRarity[rk] = (byRarity[rk] || 0) + it.total;
    const ro = it.role || "unknown";
    byRole[ro] = (byRole[ro] || 0) + it.total;
  }
  return {
    items,
    total: items.reduce((n, it) => n + it.total, 0),
    kinds: items.length,
    equipped: items.reduce((n, it) => n + it.equipped, 0),
    bag: items.reduce((n, it) => n + it.bag, 0),
    byRarity,
    byRole,
    guard: items.filter((it) => it.role === "heal" || it.role === "defense").reduce((n, it) => n + it.total, 0),
  };
}

/**
 * 拿 VLM 的 key。
 *
 * ⚠️ 为什么不能只读 `process.env`：`ego-browser nodejs -e` 起的那个运行时**不继承**
 *    调用方的环境变量（实测：外层 shell 里 key 是有的，进去就没了）。
 *    所以退回读 `~/.zshrc` —— 和看门狗的 `credentialSource: zshrc(.zshrc)` 同源。
 */
function resolveApiKey() {
  if (process.env.LOCAL_API_KEY) return process.env.LOCAL_API_KEY;
  try {
    const z = readFileSync(`${HOME}/.zshrc`, "utf8");
    const m = z.match(/LOCAL_API_KEY\s*=\s*["']?([^\s"']+)["']?/);
    return m ? m[1] : "";
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------- 在线扫描
export async function runOnce(opts = {}) {
  const fs = await import("node:fs/promises");
  const core = await import(`${SKILLS_ROOT}/ego-browser-core/scripts/core.mjs`);
  const pixels = await import(`${SKILLS_ROOT}/ego-browser-core/scripts/pixels.mjs`);
  const mon = await import(`${SKILLS_ROOT}/ego-game-daemon/scripts/monitor.mjs`);
  const vlm = await import(`${SKILLS_ROOT}/ego-vlm-decide/scripts/decide.mjs`);
  const { registry, resolveGame } = await import(`${SKILLS_ROOT}/ego-game-registry/scripts/registry.mjs`);
  const LO = await import(`${SKILLS_ROOT}/ego-game-daemon/scripts/loadout.mjs`);
  const tales = await import(`${SKILLS_ROOT}/ego-game-daemon/scripts/talents.mjs`);
  // 只为拿 `hudBarFrac` 这一个纯函数（判"在不在局内"）。顶部无副作用，导入安全。
  const dm = await import(`${SKILLS_ROOT}/ego-game-daemon/scripts/daemon.mjs`);
  const { makeContext } = await import(`${SKILLS_ROOT}/ego-ui-locate/scripts/targets.mjs`);

  const gameKey = opts.game || "florr.io";
  const maxScan = Number(opts.maxScan ?? 48) || 48;
  const htmlPath = opts.html || "";
  const asJson = !!opts.json;

  const reg = await registry();
  const { key, def } = resolveGame(reg, gameKey);

  const provider = {
    api: process.env.VLM_API || "http://openmac-studio.taila46635.ts.net:3000/v1",
    model: process.env.VLM_MODEL || "qwen3.5-122b",
    maxTokens: 300,
    key: resolveApiKey(),
  };
  if (!provider.key) {
    // 别在这里硬退：说清"去哪儿找"比一句"未设置"有用得多。
    console.error("LOCAL_API_KEY 未设置 —— 认不出花瓣名字，这次统计没有意义。");
    console.error(`已找：process.env / ~/.zshrc（看门狗的 credentialSource 也是 zshrc）。`);
    console.error("修法：在 ~/.zshrc 里 export LOCAL_API_KEY=… ，或跑之前 export 一次。");
    return { error: "LOCAL_API_KEY 未设置" };
  }

  const rules = LO.loadoutRules({}, def);
  const { page, reused } = await core.ensureSpace(key, def, {});
  const ctx = makeContext({ def, key, vlm, provider });

  const report = {
    game: key,
    at: new Date().toISOString(),
    spaceReused: reused,
    maxScan,
    equippedSlots: 0,
    bagSlots: 0,
    unreadable: 0,
    empty: 0,
    notes: [],
  };

  // outPath 提前算好：前置失败时也要落盘一份（否则"为什么这次没统计"查无可查）。
  const outPath = opts.out || `${RUNS}/${key}/petal-census.json`;
  await fs.mkdir(`${RUNS}/${key}`, { recursive: true }).catch(() => {});

  let bp = null;
  try {
    // ── 前置：必须在局内才开得了背包（停挂机后页面会回标题页，见 ensureInGame 注释）──
    const pre = await ensureInGame(page, key, def, { core, pixels, mon, fs, hudBarFrac: dm.hudBarFrac }, { enterMs: opts.enterMs ?? 180000 });
    report.notes.push(...pre.notes);
    if (!pre.ok) {
      report.error = "没能进入对局（开始页点了没进 / 加载超时）—— 不在局内就没有背包可开";
      console.error(`\n❌ ${report.error}`);
      console.error(`   ${report.notes.join(" / ") || "-"}`);
      await fs.writeFile(outPath, JSON.stringify(report, null, 2), "utf8").catch(() => {});
      report.outPath = outPath;
      return report;
    }
    const img = pre.img;
    report.shotSize = [img.width, img.height];

    // ── ① 开背包 + 认背包格子 ──
    // maxScan 放大到 48：日常换装只认 12 格（够用且省 VLM），但**清点**要的是全量。
    bp = await tales.readBackpack(page, def, core, { vlm, provider, ctx, key, maxScan });
    if (!bp.opened || !bp.slots?.length) {
      report.error = bp?.reason || "背包没打开或没识别到花瓣格子";
    } else {
      const bimg = tales.decodePng(await fs.readFile(bp.shot));

      // ── ② 同一张截图上认卡组槽位（已装备的）—— 开背包时卡组也在画面里 ──
      const rels = def?.ui?.loadoutSlots || [];
      const boxSize = def?.loadout?.boxSize ?? 64;
      let equipped = [];
      if (rels.length) {
        const boxes = LO.slotsToBoxes(rels, bimg, boxSize);
        equipped = await LO.identifyPetals(vlm, provider, bimg, boxes, { rules, key });
      }
      // ── ②b 背包格子也要认名字 —— ⚠️ `readBackpack` 返回的 slots **只有坐标**
      //    （`{cx,cy,rel}`），一格都没认过。第一次跑统计时把它们当成了已识别的花瓣，
      //    结果是"背包 22 格、0 张进表"，报表看着像"背包是空的"。
      //    认名字走 `LO.identifyPetals`（一格一次模型调用，所以限量 maxScan）。
      const half = Math.round((def?.loadout?.boxSize ?? 64) / 2);
      const bagBoxes = (bp.slots || []).map((s) => [
        Math.max(0, Math.round(s.cx - half)), Math.max(0, Math.round(s.cy - half)),
        Math.round(s.cx + half), Math.round(s.cy + half),
      ]);
      const bagPetals = await LO.identifyPetals(vlm, provider, bimg, bagBoxes, { rules, key });

      report.equippedSlots = rels.length;
      report.bagSlots = bp.slots.length;

      const rows = [];
      // 三态要分清：**空格**（正常，不算错）/ **认不出**（模型没答出来，要报出来）
      // / **认出来**（进统计）。混在一起就是"背包 22 格全丢、还不报错"。
      const take = (p, where) => {
        if (!p) { report.unreadable += 1; return; }
        if (p.empty) { report.empty += 1; return; }
        const name = canonName(p.name);       // 中英归一 + 滤掉 "unknown" 这类噪声
        if (!name) { report.unreadable += 1; return; }
        rows.push({ name, rarity: p.rarity ?? null, role: p.role || LO.roleOf(name, rules), where });
      };
      for (const p of equipped || []) take(p, "equipped");
      for (const p of bagPetals || []) take(p, "bag");
      report.census = censusOf(rows);
    }
  } finally {
    // ── ③ 关背包（readBackpack 不负责关；必须关，否则人物一直站着）──
    if (bp?.opened) await tales.closeBackpack(page, def, core, { vlm, provider, ctx, key }).catch(() => {});
    await page.waitForTimeout(300);
  }

  // ---------------------------------------------------------------- 输出
  await fs.writeFile(outPath, JSON.stringify(report, null, 2), "utf8");
  report.outPath = outPath;

  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`\n==== 全花瓣数量统计（${key}）====`);
    console.log(`时间 ${report.at}   画面 ${(report.shotSize || []).join("×") || "-"}`);
    console.log(`卡组槽位 ${report.equippedSlots}  · 背包格子 ${report.bagSlots}  · 空格 ${report.empty}  · 认不出 ${report.unreadable}`);
    if (report.error) {
      console.log(`\n❌ ${report.error}`);
    } else {
      const c = report.census;
      console.log(`\n合计 ${c.total} 张 / ${c.kinds} 种   已装备 ${c.equipped}  · 背包 ${c.bag}`);
      console.log("\n── 明细（按稀有度 → 张数）──");
      console.log("  名字".padEnd(14) + "稀有度".padEnd(11) + "角色".padEnd(10) + "装备   背包   合计");
      for (const it of c.items) {
        console.log(
          `  ${String(it.name).padEnd(12)}${String(it.rarity || "-").padEnd(11)}${String(it.role || "-").padEnd(10)}`
          + `${String(it.equipped).padStart(3)}${String(it.bag).padStart(6)}${String(it.total).padStart(7)}`,
        );
      }
      console.log("\n── 按稀有度 ──");
      for (const [k, v] of Object.entries(c.byRarity)) console.log(`  ${k.padEnd(12)}${v}`);
      console.log("\n── 按角色 ──");
      for (const [k, v] of Object.entries(c.byRole)) console.log(`  ${k.padEnd(12)}${v}`);
      console.log(`\n  保命卡（治疗+防御）合计 ${c.guard} 张`);
      console.log(`\nJSON 已落盘：${outPath}`);
    }
  }

  if (htmlPath) {
    await fs.writeFile(htmlPath, renderHtml(report), "utf8");
    console.log(`HTML 报表：${htmlPath}`);
    report.htmlPath = htmlPath;
  }
  return report;
}

// ---------------------------------------------------------------- HTML 报表
export function renderHtml(r) {
  const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[m]));
  const c = r.census;
  const rows = (c?.items || [])
    .map((it) => `<tr><td>${esc(it.name)}</td><td>${esc(it.rarity || "-")}</td><td>${esc(it.role || "-")}</td>`
      + `<td class="n">${it.equipped}</td><td class="n">${it.bag}</td><td class="n"><b>${it.total}</b></td></tr>`)
    .join("");
  const kv = (o) => Object.entries(o || {}).map(([k, v]) => `<span class="chip">${esc(k)} <b>${v}</b></span>`).join("");
  return `<!doctype html><meta charset="utf-8"><title>全花瓣数量统计 · ${esc(r.game)}</title>
<style>
body{font:14px/1.6 -apple-system,"PingFang SC",sans-serif;margin:0;padding:28px;background:#f7f7f5;color:#222}
h1{font-size:18px;margin:0 0 4px}h2{font-size:14px;margin:22px 0 8px;color:#444}
.meta{color:#777;font-size:12px;margin-bottom:16px}
table{border-collapse:collapse;width:100%;background:#fff;border-radius:10px;overflow:hidden}
th,td{padding:7px 10px;border-bottom:1px solid #eee;text-align:left}
th{background:#efefec;font-weight:500}.n{text-align:right;font-variant-numeric:tabular-nums}
.chip{display:inline-block;background:#fff;border:1px solid #e2e2de;border-radius:999px;padding:3px 11px;margin:0 6px 6px 0;font-size:12px}
.err{background:#fff3f3;border:1px solid #f0c0c0;padding:12px;border-radius:8px;color:#a33}
</style>
<h1>全花瓣数量统计</h1>
<div class="meta">${esc(r.game)} · ${esc(r.at)} · 卡组 ${r.equippedSlots} 格 / 背包 ${r.bagSlots} 格 · 空格 ${r.empty ?? 0} · 认不出 ${r.unreadable}</div>
${r.error ? `<div class="err">${esc(r.error)}</div>` : `
<h2>合计 ${c.total} 张 / ${c.kinds} 种 —— 已装备 ${c.equipped} · 背包 ${c.bag}</h2>
<h2>按稀有度</h2><div>${kv(c.byRarity)}</div>
<h2>按角色</h2><div>${kv(c.byRole)}<span class="chip">保命（治疗+防御） <b>${c.guard}</b></span></div>
<h2>明细</h2>
<table><tr><th>名字</th><th>稀有度</th><th>角色</th><th class="n">装备</th><th class="n">背包</th><th class="n">合计</th></tr>${rows}</table>`}
`;
}
