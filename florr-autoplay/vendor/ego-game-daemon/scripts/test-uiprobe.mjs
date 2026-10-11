// test-uiprobe.mjs —— UI 随机探索探针的**判据层**回归（2026-10-03 新增）。
//
// 为什么值得单测：
//   ① **加载层吞掉全部样本**（真事故，2026-10-03）：探针 14 条样本逐张目视核对，
//      **13/14 落在 florr.io「连接中…… / 加载中……」画面** —— 那块界面上按键与点击
//      全无反应，localDiff 14/14 恒 0。hot 率 1/14，看上去像"游戏不认输入"，
//      其实是探针打在了加载层上。修复方式是动手前先判画面（加载层直接跳过），
//      而这个判据（中心区域近白像素占比 = whiteRatio）是纯函数，必须有人守着，
//      否则哪天阈值被人随手改大，探针又会悄悄回到"一半样本白跑"。
//   ② **screen 字段不能当判据**（同一事故的另一个坑）：实测 i=91 那帧 decision 报
//      screen=ingame，可同一轮的探针截图已经是「连接中」了 —— screen 那一层比画面慢一拍。
//      所以这条测试**不许**靠 screen 过活，只测像素判据本身。
//   ③ 探针的反馈判据（整体 diff 只当旁证、邻域 diff 才是结论）是刻意保守的设计，
//      钉住它，别让后面的人"顺手优化"成只看整体 diff（那样 hot 会永远为真）。
//
// 做法：构造合成帧（纯函数，不启动浏览器、不调模型），断言判据沿正确的方向变化。

import fs from "node:fs";
import path from "node:path";
import { whiteRatio, LOAD_LAYER_MAX, diffReport, keysFor, uiProbeOn, KEY_TABLE } from "./uiprobe.mjs";

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log("  ✓ " + msg); } else { fail++; console.log("  ✗ " + msg); } };
const section = (t) => console.log(`\n[${t}]`);

const SELF = decodeURIComponent(import.meta.url.replace(/^file:\/\//, ""));
const SDIR = SELF.slice(0, SELF.lastIndexOf("/"));
const src = fs.readFileSync(path.join(SDIR, "uiprobe.mjs"), "utf8");

/** 造一张假帧：paint(x, y) 返回 [r, g, b]。 */
function img(w, h, paint) {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4, c = paint(x, y);
      data[i] = c[0]; data[i + 1] = c[1]; data[i + 2] = c[2]; data[i + 3] = 255;
    }
  }
  return { w, h, data };
}
const GREEN = [46, 125, 50];            // florr.io 花园底色（实测取色）
const WHITE = [255, 255, 255];

// ── ① 加载层判据本身 ─────────────────────────────────────────────────────────
section("① 加载层：中心近白占比");
ok(LOAD_LAYER_MAX > 0 && LOAD_LAYER_MAX < 1, `LOAD_LAYER_MAX 是 (0,1) 的比例（当前 ${LOAD_LAYER_MAX}）`);

const loadFrame = img(200, 200, (x, y) => {
  const inCenter = x > 65 && x < 135 && y > 65 && y < 135;
  return inCenter ? WHITE : GREEN;
});
const lrLoad = whiteRatio(loadFrame);
ok(lrLoad >= LOAD_LAYER_MAX,
  `中央整块白（florr.io / 连接中 大字）→ 判成加载层（white=${lrLoad.toFixed(3)}）`);

const playFrame = img(200, 200, (x, y) => {
  const isPetal = (x % 90 === 0) && (y % 80 === 0);        // 零星几朵白花瓣
  return isPetal ? WHITE : GREEN;
});
const lrPlay = whiteRatio(playFrame);
ok(lrPlay < LOAD_LAYER_MAX,
  `真局内：绿底 + 零星白花瓣 → 不判加载层（white=${lrPlay.toFixed(3)}）`);

ok(whiteRatio(img(200, 200, () => GREEN)) === 0, "整屏纯绿（HUD 未出）→ 0");

// 判据只认**中心框**：四周全白（比如某个面板铺满边缘）不该被当成加载层
const edgeWhite = img(200, 200, (x, y) => (x < 30 || x > 170 || y < 30 || y > 170 ? WHITE : GREEN));
ok(whiteRatio(edgeWhite) < LOAD_LAYER_MAX, "白在四周、中心是绿 → 不算加载层（判据只看中心框）");

// 浅绿 / 浅灰（不是白）不许被算进来 —— 否则 HUD 呼吸一下就全跳过了
ok(whiteRatio(img(200, 200, () => [200, 210, 190])) === 0, "浅绿 / 浅灰不算白（HUD 呼吸不会误跳）");

// 稀疏白点也不该触发（贴近真实局内的掉落物）
const sparse = img(200, 200, (x, y) => ((x + y) % 37 === 0 ? WHITE : GREEN));
ok(whiteRatio(sparse) < LOAD_LAYER_MAX, `稀疏白点（掉落物）→ 不误跳（white=${whiteRatio(sparse).toFixed(3)}）`);

// 边界两侧：中心区域里白点密度约 3% 放行、约 11% 跳过。
// （注意 x%n && y%n 的密度是 1/n² 不是 1/n —— 第一版写 x%10 以为给 10% 白，
//   实际只给了 1%，于是"该跳的没跳"当场红在这条上。）
const w3 = img(200, 200, (x, y) => (x % 6 === 0 && y % 6 === 0 ? WHITE : GREEN));
const w11 = img(200, 200, (x, y) => (x % 3 === 0 && y % 3 === 0 ? WHITE : GREEN));
ok(whiteRatio(w3) > 0 && whiteRatio(w3) < LOAD_LAYER_MAX,
  `中心约 ${(whiteRatio(w3) * 100).toFixed(1)}% 白 → 放行`);
ok(whiteRatio(w11) >= LOAD_LAYER_MAX,
  `中心约 ${(whiteRatio(w11) * 100).toFixed(1)}% 白 → 跳过`);

// 退化输入不许抛、也不许假报 1
ok(whiteRatio(null) === 0, "frame 为空 → 返回 0，不抛（daemon 首帧还没截到图）");
ok(whiteRatio({ w: 0, h: 0, data: new Uint8Array(0) }) === 0, "零尺寸帧 → 0");

// ── ② 整体 diff 只当旁证，别被人"顺手优化"掉 ─────────────────────────────────
section("② 整体差异比只作旁证");
const same = img(60, 60, () => GREEN);
const r0 = diffReport(same, img(60, 60, () => GREEN));
ok(r0.ratio === 0 && r0.box === null, "两张完全相同 → ratio 0、包围盒 null");

const halfA = img(60, 60, () => GREEN);
const halfB = img(60, 60, (x, y) => (x < 30 ? GREEN : [255, 0, 0]));
const r1 = diffReport(halfA, halfB);
ok(Math.abs(r1.ratio - 0.5) < 0.02, `左右各一半变了 → ratio≈0.5（实际 ${r1.ratio.toFixed(3)}）`);
ok(Array.isArray(r1.box) && r1.box[0] === 30 && r1.box[2] === 59,
  `包围盒正好框住变化的那半边（${JSON.stringify(r1.box)}）`);

// 只动中心一点点：整体 diff 很小（会被"整体 diff 超阈值就算 hot"这条旁证骗到），
// 但那正是要保留"整体只当旁证"的原因 —— 真判据在邻域 diff，那部分由 localDiff 负责，
// 此处只锁住"整体 diff 确实会漏报"这个性质，提醒后来别拿它当主判据。
const tinyA = img(60, 60, () => GREEN);
const tinyB = img(60, 60, (x, y) => (x > 28 && x < 32 && y > 28 && y < 32 ? [255, 255, 0] : GREEN));
ok(diffReport(tinyA, tinyB).ratio < 0.01, "只变中心 4×4 → 整体 diff < 1%（旁证会漏报，别当主判据）");

// ── ③ 输入面分档（默认不许碰移动键 / 不许开面板）─────────────────────────────
section("③ 候选输入面分档");
const def = keysFor(["obs", "stance", "field"]);
ok(def.includes("q") && def.includes("Shift"), "默认池含 obs 与 stance 档");
ok(!def.includes("w") && !def.includes("ArrowUp"), "默认池不含任何移动键（乱按会把花跑离光标）");
ok(!def.includes("Tab") && !def.includes("Escape"), "默认池不含开面板的键（screen 会翻成 menu）");
const all = keysFor(["obs", "stance", "field", "ui", "move"]);
ok(all.includes("w") && all.includes("Escape"), "显式放行后才含移动键 / 面板键");
ok(!!KEY_TABLE && !!KEY_TABLE.move && KEY_TABLE.move.length > 0, "KEY_TABLE.move 存在（档位表不许空）");

// ── ④ 总开关口径（没给 = 关，跟 rlKnobs 不同，别照抄）───────────────────────
section("④ 总开关 uiProbeOn");
ok(uiProbeOn("on") === true && uiProbeOn("1") === true && uiProbeOn("TRUE") === true, "on / 1 / TRUE → 开");
ok(uiProbeOn("") === false && uiProbeOn("0") === false, "空串 / 0 → 关（默认关，别默认开）");
ok(uiProbeOn(undefined) === false && uiProbeOn(null) === false, "没给值 → 关");
ok(uiProbeOn("yes") === false, "yes 不认（只认 on/1/true）");

// ── ⑤ 源码契约：实现不许被绕过 ──────────────────────────────────────────────
section("⑤ 源码契约（避免绕过判据直连探针）");
ok(/whiteRatio\(before\)/.test(src), "probeUiOnce 里先算 whiteRatio(before)");
ok(/why: "loadlayer"/.test(src), "加载层走 skipped + why=loadlayer 的分支（不是硬跳过、不留痕）");
ok(/LOAD_LAYER_MAX/.test(src), "跳过阈值用的是常量，不是散在代码里的数字");

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`);
if (fail) { console.log("❌ test-uiprobe 有失败"); process.exit(1); }
console.log("✅ test-uiprobe 全部通过");
