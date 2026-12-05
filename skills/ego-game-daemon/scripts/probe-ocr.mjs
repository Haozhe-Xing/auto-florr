// probe-ocr.mjs — 拿真实帧量「专用文字识别」读卡名的命中率（离线，不碰模型）。
// 用法: node probe-ocr.mjs [--frame <png>] [--scales 3,4,5,6] [--min-votes 2] [--json] [--keep]
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

// 技能根：<…>/skills —— 相对本文件推导，不绑死 ~/.workbuddy/skills。
const SKILLS_ROOT = process.env.SKILLS_ROOT || new URL("../../", import.meta.url).pathname.replace(/\/$/, "");
const pixels = await import(`${SKILLS_ROOT}/ego-browser-core/scripts/pixels.mjs`);
const monitor = await import(`${SKILLS_ROOT}/ego-game-daemon/scripts/monitor.mjs`);
const ocr = await import(`${SKILLS_ROOT}/ego-game-daemon/scripts/ocr.mjs`);

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const flag = (n) => process.argv.includes(n);

const frame = arg("--frame", path.join(os.homedir(), ".ego-game/runs/florr.io/latest.png"));
const scales = arg("--scales", ocr.SCALES.join(",")).split(",").map(Number).filter(Boolean);
const minVotes = Number(arg("--min-votes", "2"));

const img = pixels.decodePng(fs.promises.readFile ? await fs.promises.readFile(frame) : fs.readFileSync(frame));
const boxes = monitor.slotBoxes(img);
console.log(`# ${path.basename(frame)}  ${img.width}x${img.height}  槽位 ${boxes.length}  倍率 ${scales.join("/")}  minVotes=${minVotes}`);

const t0 = Date.now();
const res = ocr.readDeckText(img, boxes, pixels, { scales, minVotes, keepDir: flag("--keep") });
const ms = Date.now() - t0;

if (flag("--json")) {
  console.log(JSON.stringify({ frame, scales, minVotes, ms, ...res }, null, 2));
} else {
  for (const s of res.slots) {
    const mark = s.name ? "✓" : "·";
    console.log(`r${s.row}.i${s.i} ${mark} ${(s.name ?? "(未读出)").padEnd(6, "　")} agree=${s.agree}  各倍率: ${s.all.join(" ") || "-"}`);
  }
  console.log(`\n# 读出 ${res.read}/${res.total}（耗时 ${ms}ms${res.dir ? `，裁剪图 ${res.dir}` : ""}）`);
  if (res.weak.length) console.log(`# 票数不足: ${res.weak.map((w) => `${w.row}:${w.i}=${w.name}(${w.conf})`).join("  ")}`);
  if (res.singles.length) console.log(`# 单票采信（conf≥${res.singleConf}）: ${res.singles.join("  ")}`);
}
