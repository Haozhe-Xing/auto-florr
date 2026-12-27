// 观测原语：canvas 直出（快、无 I/O）与整屏截图（经 sips 缩放后转 base64）
import fs from "node:fs";
import { execFileSync } from "node:child_process";

export async function grabCanvas(page, size = 448) {
  return page.evaluate((s) => {
    const c = document.querySelector("canvas");
    if (!c) return "";
    const ratio = c.width / c.height;
    const w = ratio >= 1 ? s : Math.round(s * ratio);
    const h = ratio >= 1 ? Math.round(s / ratio) : s;
    const t = document.createElement("canvas");
    t.width = w; t.height = h;
    const x = t.getContext("2d");
    x.imageSmoothingQuality = "high";
    x.drawImage(c, 0, 0, w, h);
    return t.toDataURL("image/png").split(",")[1];
  }, size);
}

export async function grabScreen(page, name = "shot", maxW = 720) {
  const raw = `/tmp/team-game/.${name}-raw.png`;
  const out = `/tmp/team-game/.${name}.png`;
  await page.screenshot({ path: raw });
  try {
    execFileSync("/usr/bin/sips", ["-Z", String(maxW), raw, "--out", out], { stdio: "ignore" });
    return fs.readFileSync(out).toString("base64");
  } catch {
    return fs.readFileSync(raw).toString("base64");
  }
}
