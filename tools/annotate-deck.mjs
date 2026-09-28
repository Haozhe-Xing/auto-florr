// annotate-deck.mjs —— 122B 标注：把「帧 → 卡组栏框」攒成**可微调的数据集**。
//
// 背景（2026-09-27）：区域分类那一层现在靠 qwen3.5-122b（providers 的 `local-region` 条目），
// 一轮才问 2 次、每次 15~20s。慢是可接受的（配额低），但它**阻塞主循环**（daemon 里是 await），
// 而"卡组栏在哪"这件事其实是个很窄的定位问题 —— 正是微调小模型最合适的靶子。
// 卡点从来不是帧池（~/.workbuddy/ego-game-runs/florr.io 里有 9 万+ 张 *-d*.png），
// 而是**没有 (帧, 框) 标注**。
//
// 线上已经留下 118 条 ui_layout 事件，但只有 32 对能还原出「是哪个帧 + 框是什么」
// （靠 `i` 和 run 起点去还原 d{i}.png，已验证 32/32 成功），离微调需要的 200~500 对差得远。
// 这个脚本把那条路走通：**拿真帧 + 122B 重新标一遍**，成对地攒出来。
//
// 三条纪律（2026-09-27 定的，别在改的时候把它们丢掉）：
//   ① **真值来自像素，不来自模型的自我感觉** —— 标签框 = `deckBox(img)`（探测 + 兜底），
//      模型那个框只用来当"这次标得靠不靠谱的判据"。IoU < MIN_IOU 的一律不进训练集。
//   ② **坏 JSON 丢弃，不 salvage** —— 和线上 `parseLayout` 不同：线上抢救截断回复是为了
//      少浪费一次调用，而训练集里塞一条格式歪的样本 = 直接教小模型学坏。
//      这类只记一条 `keep:false` 用于统计（"122B 有 1/6 会写出坏 JSON"）。
//   ③ **可续跑** —— 每条结果立刻 append 落盘，中断再跑只补缺的帧（122B 一次 20s，断了重来很疼）。
//
// 用法：
//   LOCAL_API_KEY=… node tools/annotate-deck.mjs --n 40                 # 全历史等距抽 40 张
//   node tools/annotate-deck.mjs --frames a.png b.png                   # 指定帧
//   node tools/annotate-deck.mjs --n 40 --out /tmp/ann.jsonl --trace
//
// 环境：LOCAL_API_KEY（必需，和 daemon 用的是同一个）、VLM_MODEL（默认 qwen3.5-122b）、
//       VLM_API、VLM_MAX_TOKENS、VLM_TIMEOUT_MS
import fs from "node:fs";
import path from "node:path";

const HOME = process.env.HOME || "";
const { SKILLS_DIR, RUNS_DIR } = await import("../lib/ego-paths.mjs");
const S = SKILLS_DIR;
const RUNS = RUNS_DIR;
const FRAME_DIR = `${RUNS}/florr.io`;

const layout = await import(`${S}/ego-ui-locate/scripts/layout.mjs`);
const pixels = await import(`${S}/ego-browser-core/scripts/pixels.mjs`);
const mon = await import(`${S}/ego-game-daemon/scripts/monitor.mjs`);
const vlm = await import(`${S}/ego-vlm-decide/scripts/decide.mjs`);
const { registry, resolveGame } = await import(`${S}/ego-game-registry/scripts/registry.mjs`);

// ── 参数 ──────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const get = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const has = (k) => argv.includes(k);
const num = (k, d) => { const v = Number(get(k, "")); return Number.isFinite(v) && v > 0 ? v : d; };

const N = num("--n", 40);
// 🔴 抽样 seed。等距抽样是**确定性**的，同一批帧标过一次就再也不会被抽中，
//    下一批就成了"已标 100 张、本轮要标 0 张"；而"整批错开一格"也不行（step 是
//    floor(总量/N)，错一格照样落在同一批上）。所以改成：**等距分桶 + 桶内按 seed 随机取**，
//    换 seed = 换一批帧，而每批仍然跨整条时间轴（桶是等距的，这个不能动）。
const SEED = num("--seed", 0) | 0;
const OUT = get("--out", `${RUNS}/deck-annotations.jsonl`);
const MODEL = process.env.VLM_MODEL || "qwen3.5-122b";
const MIN_IOU = num("--min-ioi", 0) || 0.5;         // 低于它不进训练集
const SPEC = get("--spec", "deck");                   // 先标 deck（hudXp 等下一轮再说）
const only = argv.filter((a) => !a.startsWith("--"));

const key = process.env.LOCAL_API_KEY;
if (!key) { console.log("需要 LOCAL_API_KEY（daemon.sh 从 .zshrc 拿的那个）"); process.exit(1); }

// ── 选帧：全历史等距抽，越扎堆越没信息量 ──────────────────────────────────
let shots = only.filter((f) => f.endsWith(".png"));
if (!shots.length) {
  const all = fs.readdirSync(FRAME_DIR)
    .filter((f) => /-d\d+\.png$/.test(f))
    .map((f) => ({ f, m: fs.statSync(path.join(FRAME_DIR, f)).mtimeMs }))
    .sort((a, b) => a.m - b.m);
  // 等距分桶，桶内按 seed 随机取一张：既跨时间，换 seed 又能换成全新一批。
  const step = Math.max(1, Math.floor(all.length / N));
  let s = (SEED * 2654435761) >>> 0;
  const rnd = () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  shots = [];
  for (let b = 0; b < N; b++) {
    const lo = b * step, hi = Math.min(all.length - 1, (b + 1) * step - 1);
    const pick = all[lo + Math.floor(rnd() * (hi - lo + 1))];
    if (pick) shots.push(path.join(FRAME_DIR, pick.f));
  }
}

// ── 续跑：已标过的帧跳过 ──────────────────────────────────────────────────
let done = new Set();
if (fs.existsSync(OUT)) {
  for (const line of fs.readFileSync(OUT, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { done.add(JSON.parse(line).frame); } catch { /* 坏行（上次写了一半）不致命 */ }
  }
}
const todo = shots.filter((f) => !done.has(path.basename(f)));
console.log(`候选 ${shots.length} 张，已标 ${shots.length - todo.length} 张，本轮要标 ${todo.length} 张`);
console.log(`输出 ${OUT}   模型 ${MODEL}   真值 = mon.deckBox(img)   IoU ≥ ${MIN_IOU} 才收\n`);

// ── 提示词只问这一个区域（数据集要的是"这张图 → 一个框"） ────────────────
const reg = await registry();
const { def } = resolveGame(reg, "florr.io");
const ALL = layout.regionSpecsFromDef(def);
const spec = ALL.find((s) => s.name === SPEC);
if (!spec) { console.log(`注册表里没有区域 ${SPEC}（现有：${ALL.map((s) => s.name).join(", ")}）`); process.exit(1); }
const prompt = layout.buildLayoutPrompt([spec]);

const provider = {
  api: process.env.VLM_API || "http://openmac-studio.taila46635.ts.net:3000/v1",
  model: MODEL,
  maxTokens: Number(process.env.VLM_MAX_TOKENS) > 0 ? Number(process.env.VLM_MAX_TOKENS) : 512,
  key,
  timeoutMs: Number(process.env.VLM_TIMEOUT_MS) > 0 ? Number(process.env.VLM_TIMEOUT_MS) : 180000,
};

// ── 主循环 ────────────────────────────────────────────────────────────────
const tally = { kept: 0, unparsable: 0, missing: 0, iou_low: 0, err: 0, no_truth: 0 };
const ious = [];
const t00 = Date.now();
fs.mkdirSync(path.dirname(OUT), { recursive: true });
const fh = fs.openSync(OUT, "a");

for (let k = 0; k < todo.length; k++) {
  const f = todo[k];
  const name = path.basename(f);
  // ⚠️ `at` 是**标注时间**（现在），不是**帧的时间**。数据集要跨的是帧的时间跨度 ——
  //    拿 `at` 算"跨了几天"会得出 1 天这个假结论。
  const rec = {
    i: k, frame: name, at: new Date().toISOString(),
    frame_at: new Date(fs.statSync(f).mtimeMs).toISOString(),
    model: MODEL, spec: SPEC,
  };
  try {
    const img = pixels.decodePng(fs.readFileSync(f));

    // ① 先问像素：探不到卡组栏就没有真值，模型答什么都是无意义的 → 别浪费一次 20s 调用
    const geo = mon.deckGeometry(img);
    const truthPx = mon.deckBox(img, {});
    const truth = truthPx.map((v, i) => +(v / (i % 2 === 0 ? img.width : img.height)).toFixed(4));
    if (!geo || geo.probed === false || mon.readDeck(img).valid === 0) {
      rec.keep = false; rec.why = "pixel_truth_missing"; rec.probed = geo?.probed ?? null;
      fs.writeSync(fh, JSON.stringify(rec) + "\n");
      tally.no_truth++;
      console.log(`· ${name}  像素探不到卡组栏（probed=${rec.probed}），跳过`);
      continue;
    }
    rec.viewport = [img.width, img.height];
    rec.probed = geo.probed;
    rec.truth = truth;
    rec.truth_px = truthPx;

    // ② 问 122B（直连 provider，不走决策链路由）
    const t0 = Date.now();
    let text = "";
    try {
      text = await vlm.call(provider, fs.readFileSync(f).toString("base64"), prompt,
        { router: false, timeoutMs: provider.timeoutMs });
    } catch (e) {
      throw new Error("调用失败：" + String(e.message || e).slice(0, 140));
    }
    rec.ms = Date.now() - t0;
    rec.prompt = prompt;   // 微调的输入侧。**提示词全程不变**，记一份在每条上，导出时不用再复算
    rec.completion = String(text ?? "").replace(/```(?:json)?/g, "").trim();

    // ③ 解析：**只认提示词要求的那一种形状**。歪的（裸数组 / 围栏 / 被截断）一律丢弃不 salvage，
    //    见文件头第 ② 条纪律。
    let box = null, why = null;
    try {
      // ⚠️ `extractJson` 返回的是**平衡的那一小段原文**，不是对象（见 decide.mjs）—— 要再 parse 一次。
      //    截断回复（括号不闭合）会在这一步抛 → 落到下面的 unparsable，正是"坏 JSON 丢弃"。
      const raw = vlm.extractJson ? vlm.extractJson(rec.completion) : rec.completion;
      const j = typeof raw === "string" ? JSON.parse(raw) : raw;
      const arr = Array.isArray(j) ? j : (j?.regions ? (Array.isArray(j.regions) ? j.regions : Object.entries(j.regions).map(([n, b]) => ({ name: n, box: b }))) : []);
      const hit = arr.find((x) => x && x.name === SPEC && Array.isArray(x.box));
      if (hit) box = layout.toNormBox(hit.box, img);
      if (!hit) why = "missing";
    } catch { why = "unparsable"; }
    if (why) {
      rec.keep = false; rec.why = why;
      fs.writeSync(fh, JSON.stringify(rec) + "\n");
      tally[why]++;
      console.log(`· ${name}  ${why}  ${rec.ms}ms  ${JSON.stringify(rec.completion.slice(0, 90))}`);
      continue;
    }
    rec.box = box.map((v) => +v.toFixed(4));

    // ④ 与真值比：够近才收。收进去的 box 用**真值**（模型的框可能差一点，
    //    而我们要教小模型的是真值长什么样）。
    const iou = layout.boxIoU(rec.box, truth);
    rec.iou = +iou.toFixed(3);
    ious.push(iou);
    if (iou >= MIN_IOU) { rec.keep = true; tally.kept++; }
    else { rec.keep = false; rec.why = "iou_low"; tally.iou_low++; }
    fs.writeSync(fh, JSON.stringify(rec) + "\n");
    console.log(`· ${name}  IoU=${rec.iou.toFixed(3)} ${rec.keep ? "✓收" : "✗丢"} ` +
      `${(rec.ms / 1000).toFixed(1)}s  模型[${rec.box.join(",")}] 真值[${truth.join(",")}]`);
  } catch (e) {
    const rec = { frame: path.basename(f), keep: false, why: "error", err: String(e.message || e).slice(0, 140) };
    fs.writeSync(fh, JSON.stringify(rec) + "\n");
    tally.err++;
    console.log(`· ${path.basename(f)}  ✗ ${rec.err}`);
  }
}
fs.closeSync(fh);

// ── 汇总 ──────────────────────────────────────────────────────────────────
ious.sort((a, b) => a - b);
const q = (p) => (ious.length ? ious[Math.min(ious.length - 1, Math.floor(ious.length * p))].toFixed(2) : "-");
console.log(`\n== 汇总（${MODEL}，${((Date.now() - t00) / 1000).toFixed(0)}s，共调用 ${ious.length + tally.unparsable + tally.missing + tally.err} 次）==`);
console.log(`  收进训练集 ${tally.kept}   丢(IOUS<${MIN_IOU}) ${tally.iou_low}   ` +
  `坏JSON ${tally.unparsable}  缺项 ${tally.missing}  错 ${tally.err}  无像素真值 ${tally.no_truth}`);
if (ious.length) console.log(`  IoU：min ${q(0)} / p25 ${q(0.25)} / 中位 ${q(0.5)} / p75 ${q(0.75)} / p90 ${q(0.9)}`);
console.log(`  数据集 ${OUT}`);
