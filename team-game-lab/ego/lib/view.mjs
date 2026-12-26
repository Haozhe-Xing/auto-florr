// 观测原语：有 canvas 就直出 canvas（无广告噪声、无缩放失真），否则整屏截图缩放
import fs from "node:fs";
import { execFileSync } from "node:child_process";

export async function grabCanvas(page, size = 512, target = null) {
  return page.evaluate(({s, target}) => {
    const cs = Array.from(document.querySelectorAll("canvas")).filter((c) => c.width > 20 && c.height > 20);
    if (!cs.length) return "";
    const c = target ? cs.find(el => {
      const r = el.getBoundingClientRect();
      return Math.round(r.x) === target.x && Math.round(r.y) === target.y &&
        el.width === target.w && el.height === target.h;
    }) : cs.sort((a,b) => b.width*b.height - a.width*a.height)[0];
    if (!c) return "";
    const ratio = c.width / c.height;
    const w = ratio >= 1 ? s : Math.round(s * ratio);
    const h = ratio >= 1 ? Math.round(s / ratio) : s;
    const t = document.createElement("canvas");
    t.width = w; t.height = h;
    const x = t.getContext("2d");
    x.imageSmoothingQuality = "high";
    try { x.drawImage(c, 0, 0, w, h);
      return t.toDataURL("image/png").split(",")[1];
    } catch { return ""; }
  }, {s:size, target});
}

let SEQ = 0;
export async function grabScreen(page, maxW = 720) {
  fs.mkdirSync("/tmp/team-game", { recursive: true });
  const n = SEQ++;
  const raw = `/tmp/team-game/.v2raw-${process.pid}-${n}.png`;
  const out = `/tmp/team-game/.v2shot-${process.pid}-${n}.jpg`;
  await page.screenshot({ path: raw });
  try {
    execFileSync("/usr/bin/sips", ["-Z", String(maxW), "-s", "format", "jpeg", raw, "--out", out], { stdio: "ignore" });
    return fs.readFileSync(out).toString("base64");
  } catch {
    return fs.readFileSync(raw).toString("base64");
  } finally {
    for (const file of [raw, out]) fs.rmSync(file, {force: true});
  }
}
