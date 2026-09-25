// ocr.mjs — 用**专用文字识别**读卡组上印的名字（macOS Vision，离线）。
//
// 为什么不用 VLM 读字：3B 视觉模型读这些小字，错法很集中 —— 基本→甚本/基末、豌豆→現豆/腕豆，
// 而且它答的字进的是「按指纹分组」的投票表，一个指纹读岔了就多出一个 0 票的新格子，越攒越乱。
// 专用识别器直接给字形，不走这条污染链（2026-09-25 实测：14 格 13 格读对）。
//
// 关键实测结论（别改，都是踩出来的）：
//  ① **多尺度投票是必须的**。同一格在不同放大倍率下，识别器的行为不一样：
//     r1.i3「米」在 x5/x8/x10 全空、**只有 x6 读得出**；反过来也有 x6 读不出的。
//     所以固定用 SCALES 那一组倍率，各读一次，取「出现≥2次」的名字。
//  ② **不能二值化**。把图按亮度阈值转黑白之后再识别，会凭空造出新错字
//     （玻璃→玻谣/坡璃、豌豆→亞豆、石头→百头），而且一格的漏读也救不回来。
//     彩色原图 + 最近邻放大就够了。
//  ③ **识别器自带的 conf 不可信**：它给出的 1.00 也可能错（把 玫瑰 读成 轻 时 conf=1.00，
//     但那格其实真是 轻 —— 是**指纹表**当初错了），而正确的 豌豆 只有 conf=0.30。
//     所以判据用「跨尺度一致性」，不用 conf；conf 只在平票时当参考。
//  ④ 输入必须是 **8bit RGB**（`pixels.crop` 的输出格式）；按 RGBA 4 字节排布去手搓裁剪
//     会读出斜条纹图，识别器一个字都给不出（真踩过）。
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 识别器可执行文件的位置。按顺序找，谁都行：
 *   ① 环境变量 `OCR_BIN`（测试/临时替换用）
 *   ② `~/.workbuddy/bin/ocr-text`（`scripts/build-ocr.sh` 的默认产物）
 *   ③ 本 skill 自带的 `bin/ocr-text`（整包拷到别的机器时用）
 * 都没编过也**不算错** —— 上层 fail-soft，退化成"只有模型认字"的旧行为。
 */
const HERE = decodeURIComponent(new URL(".", import.meta.url).pathname);   // …/ego-game-daemon/scripts/
const CANDIDATES = [
  process.env.OCR_BIN,
  path.join(os.homedir(), ".workbuddy/bin/ocr-text"),
  path.join(HERE, "..", "bin", "ocr-text"),
].filter(Boolean);
export const OCR_BIN = CANDIDATES.find((p) => { try { return fs.existsSync(p); } catch { return false; } }) || CANDIDATES[1];
/** 参与投票的放大倍率。见 ① —— 每个倍率都有自己读得对、别人读不出的格子。 */
export const SCALES = [3, 4, 5, 6];
/** 卡名最多几个字（超过这个长度的识别结果基本是旁边的按键提示或误检）。 */
const MAX_NAME_LEN = 5;

/** 明显不是卡名、而是界面按键提示的文本。 */
export const looksLikePrompt = (t) => /[［］\[\]（）()]/.test(t) || /\d/.test(t);

/** 洗一遍识别结果：去掉提示、去空白、限长度。 */
export function cleanOcrText(t) {
  if (!t) return null;
  let s = String(t).replace(/\s+/g, "").trim();
  if (!s) return null;
  if (looksLikePrompt(s)) return null;
  if (s.length > MAX_NAME_LEN) return null;
  return s;
}

/**
 * 取一个裁剪图里最像「卡名」的那条。
 * 判据：先去提示，再取面积最大的 —— 卡名是这格里最大的一坨文字（按键提示都比它小）。
 */
export function bestOfItems(items) {
  const cands = [];
  for (const it of items || []) {
    const t = cleanOcrText(it.text);
    if (!t) continue;
    cands.push({ text: t, conf: Number(it.conf) || 0, area: (Number(it.w) || 0) * (Number(it.h) || 0) });
  }
  if (!cands.length) return null;
  cands.sort((a, b) => (b.area - a.area) || (b.conf - a.conf));
  return cands[0];
}

/**
 * 把每个槽位按多个倍率裁剪成 PNG，写到临时目录。
 * @returns {{dir:string, files:{row:number,i:number,scale:number,file:string}[], cleanup:()=>void}}
 */
export function makeCrops(img, boxes, pixels, { scales = SCALES, padFrac = 0.10, dir = null } = {}) {
  const d = dir || fs.mkdtempSync(path.join(os.tmpdir(), "deck-ocr-"));
  const files = [];
  for (const b of boxes) {
    const w = b.x1 - b.x0;
    const pad = Math.round(w * padFrac);
    const x0 = Math.max(0, b.x0 - pad), y0 = Math.max(0, b.y0 - pad);
    const x1 = Math.min(img.width, b.x1 + pad), y1 = Math.min(img.height, b.y1 + pad);
    if (x1 - x0 < 8 || y1 - y0 < 8) continue;
    for (const s of scales) {
      // ⚠️ crop 的第三参就是放大倍率，别自己写循环（见 ④）
      const f = path.join(d, `r${b.row}-${b.i}-x${s}.png`);
      fs.writeFileSync(f, pixels.encodePng(pixels.crop(img, [x0, y0, x1, y1], s)));
      files.push({ row: b.row, i: b.i, scale: s, file: f });
    }
  }
  return {
    dir: d, files,
    cleanup: () => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } },
  };
}

/** 一次进程调完所有裁剪图（识别器支持多文件，别一图一进程）。 */
export function runOcr(files, { bin = OCR_BIN, env = null, timeoutMs = 60000 } = {}) {
  if (!files.length) return new Map();
  const r = spawnSync(bin, files, {
    encoding: "utf8", maxBuffer: 128 * 1024 * 1024, timeout: timeoutMs,
    env: env ? { ...process.env, ...env } : process.env,
  });
  const out = new Map();
  if (r.error || r.status !== 0) return out;   // fail-soft：识别器不可用就当没读
  for (const line of String(r.stdout || "").split("\n")) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.file) out.set(o.file, o.items || []);
  }
  return out;
}

/**
 * 多尺度投票：同一个槽位，哪个名字被读出 ≥2 次就是它。
 * 单票不采信（除非调用方把 minVotes 调成 1）—— 单票实测就是那些读岔的格子。
 * @returns {{row,i,name,conf,agree,all}[]}  all = 各倍率读到的原始名（排查用）
 */
export function voteSlots(reads, { minVotes = 2, singleConf = 0.9 } = {}) {
  const by = new Map();
  const key = (r) => `${r.row}:${r.i}`;
  for (const r of reads) {
    if (!by.has(key(r))) by.set(key(r), { row: r.row, i: r.i, hits: [] });
    if (r.name) by.get(key(r)).hits.push({ scale: r.scale, name: r.name, conf: r.conf, area: r.area });
  }
  const out = [];
  for (const g of by.values()) {
    const tally = new Map();
    for (const h of g.hits) {
      if (!tally.has(h.name)) tally.set(h.name, { name: h.name, votes: 0, conf: 0, scales: [] });
      const t = tally.get(h.name);
      t.votes++; t.conf = Math.max(t.conf, h.conf); t.scales.push(h.scale);
    }
    const ranked = [...tally.values()].sort(
      (a, b) => (b.votes - a.votes) || (b.conf - a.conf) || a.name.localeCompare(b.name),
    );
    const top = ranked[0] || null;
    const second = ranked[1] || null;
    const lead = !!top && top.votes > (second?.votes || 0);        // 票数领先（不能平票）
    const byVotes = lead && top.votes >= minVotes;
    // ③ 的单票例外：实测 30 帧里，**单票 + conf=1.00** 的格子全部是真名
    //   （「轻」「米」—— 它们只是恰好只有一个倍率读得出），而 conf ≤0.5 的单票全是读岔的。
    //   所以给单票开一个**高门槛**的口子，而不是干脆不要单票（那会白丢 1 格）。
    const bySingle = lead && top.votes === 1 && singleConf != null && top.conf >= singleConf;
    const agree = byVotes || bySingle;
    out.push({
      row: g.row, i: g.i, name: agree ? top.name : null,
      conf: top ? Number(top.conf.toFixed(3)) : null,
      agree: agree ? top.votes : 0, minVotes,
      single: bySingle,                                            // 单票采信（证据弱一档，审计要看）
      all: ranked.map((t) => `${t.name}×${t.votes}${t.votes === 1 ? `(conf ${t.conf.toFixed(2)})` : ""}`),
      best1: top ? top.name : null,
    });
  }
  return out.sort((a, b) => (a.row - b.row) || (a.i - b.i));
}

/**
 * 一步到位：给帧 + 槽位框，返回每个格子 OCR 读到的名字（读不出就是 null）。
 * @param {object} img      pixels.decodePng 的解码结果
 * @param {Array}  boxes    monitor.slotBoxes(img)
 * @param {object} pixels   ego-browser-core/scripts/pixels.mjs（注入以便离线单测）
 */
export function readDeckText(img, boxes, pixels, opts = {}) {
  const { scales = SCALES, minVotes = 2, singleConf = 0.9, bin = OCR_BIN, keepDir = false } = opts;
  const c = makeCrops(img, boxes, pixels, { scales });
  let raw;
  try {
    raw = runOcr(c.files.map((f) => f.file), { bin });
  } finally {
    if (!keepDir) c.cleanup();
  }
  const reads = [];
  for (const f of c.files) {
    const best = bestOfItems(raw.get(f.file) || []);
    reads.push({ row: f.row, i: f.i, scale: f.scale, name: best?.text || null, conf: best?.conf ?? 0, area: best?.area ?? 0 });
  }
  const slots = voteSlots(reads, { minVotes, singleConf });
  return {
    slots,
    dir: keepDir ? c.dir : null,
    scales,
    read: slots.filter((s) => s.name).length,
    total: slots.length,
    singleConf,
    singles: slots.filter((s) => s.single).map((s) => `${s.row}:${s.i}=${s.name}`),
    // 读到了字、但没凑够票的格子（默认不采信，单独列出来便于观察；带 conf 便于定阈值）
    weak: slots.filter((s) => !s.name && s.best1)
      .map((s) => ({ row: s.row, i: s.i, name: s.best1, conf: s.conf, agree: s.agree })),
  };
}

/**
 * 识别器是否可用（没编/被删时整条链路要能优雅退化）。
 * ⚠️ 判据是**可执行**，不是"文件存在" —— 编坏一半留下的空文件会一路走到 spawn 才报错。
 */
export function ocrAvailable(bin = OCR_BIN) {
  try { return fs.existsSync(bin) && (fs.statSync(bin).mode & 0o111) !== 0; } catch { return false; }
}
