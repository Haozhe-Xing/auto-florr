// crop-level.mjs —— 把「等级识别框」裁出来放大落盘，肉眼确认框盖住了什么。
// 用法: node crop-level.mjs [--frame <png>] [--box 150,126,242,150] [--out x.png]
import fs from "node:fs";
import path from "node:path";

const SKILLS_ROOT = process.env.SKILLS_ROOT || new URL("../../", import.meta.url).pathname.replace(/\/$/, "");
const pixels = await import(`${SKILLS_ROOT}/ego-browser-core/scripts/pixels.mjs`);
const monitor = await import(`${SKILLS_ROOT}/ego-game-daemon/scripts/monitor.mjs`);

const arg = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
// 默认取**当前活帧目录**里的最新一张（迁移后落在 EGO_RUNS_DIR / ~/.dsh/florr-runs）。
// 别再写死某个具体帧名：那个文件名只属于某一次截图，写死会让这个调试工具长期一启动就报找不到。
const RUN_ROOT = process.env.EGO_RUNS_DIR || path.join(process.env.HOME || "", ".dsh/florr-runs");
const frame = arg("--frame", path.join(RUN_ROOT, "florr.io/latest.png"));
const out = arg("--out", "/tmp/level-crop.png");
const manual = arg("--box", null);

const img = pixels.decodePng(fs.readFileSync(frame));
console.log("帧:", path.basename(frame), img.width + "x" + img.height);
const xp = monitor.readXp(img);
console.log("readXp:", JSON.stringify({ ok: xp.ok, ratio: xp.ratio, barBox: xp.barBox }));
if (!xp.ok) { console.error("找不到经验条"); process.exit(1); }
const auto = monitor.levelBox(xp.barBox);
const box = manual ? manual.split(",").map(Number) : auto;
console.log("识别框:", JSON.stringify(box), manual ? "(手工)" : "(levelBox 自动)");

// 原尺寸 + 3 倍（识别器用的就是这个量级），各存一份
const scale = Number(arg("--scale", "6"));
fs.writeFileSync(out.replace(/\.png$/, "") + "-raw.png", pixels.encodePng(pixels.crop(img, box, 1)));
fs.writeFileSync(out.replace(/\.png$/, "") + "-x.png", pixels.encodePng(pixels.crop(img, box, scale)));
// 整条经验条也存一份，看数字在条上的位置
const bar = xp.barBox;
fs.writeFileSync(out.replace(/\.png$/, "") + "-bar.png", pixels.encodePng(pixels.crop(img, bar, scale)));
console.log(`已写出: ${out}-raw.png / ${out}-x.png (x${scale}) / ${out}-bar.png`);
