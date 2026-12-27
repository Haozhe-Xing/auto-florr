// Mouse Accuracy 适配器：整屏截图观测 + 鼠标点击。用于测「操控层」的坐标精度。
import { grabScreen } from "../lib/obs.mjs";

export const id = "aim";
export const label = "Mouse Accuracy（操控型：canvas 观测 + 鼠标点击）";
export const url = "https://mouseaccuracy.com/";

export const intentHelp = `输出 JSON：{"target":"一句话描述你要点的目标的位置与外观","x":0-1000 的整数,"y":0-1000 的整数}
x/y 是归一化坐标：0 表示最左侧/最上方，1000 表示最右侧/最下方。`;

export const actionHelp = `输入是一个归一化坐标（0-1000）。把它落成真实点击坐标，输出 JSON：{"x":整数,"y":整数,"why":"不超过10字"}，坐标同样是 0-1000 归一化。`;

async function clickStart(page) {
  const pos = await page.evaluate(() => {
    const b = Array.from(document.querySelectorAll("button,a")).find((e) => /^\s*START\s*$/i.test(e.textContent || ""));
    if (!b) return null;
    const r = b.getBoundingClientRect();
    if (r.width < 2) return null;
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }).catch(() => null);
  if (!pos) return false;
  await page.mouse.click(pos.x, pos.y, { label: "start" });
  return true;
}

export async function prepare(page) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(2500);
  // 关掉可能的欢迎/成就弹窗
  const closed = await page.evaluate(() => {
    const b = Array.from(document.querySelectorAll("button")).find((e) => /^\s*Close\s*$/i.test(e.textContent || ""));
    if (!b) return false;
    const r = b.getBoundingClientRect();
    if (r.width < 2) return false;
    b.click();
    return true;
  }).catch(() => false);
  if (closed) await page.waitForTimeout(600);
  const ok = await clickStart(page);
  await page.waitForTimeout(1800);
  const vp = await page.evaluate(() => ({ w: innerWidth, h: innerHeight })).catch(() => ({ w: 0, h: 0 }));
  return { started: ok, viewport: vp };
}

export async function observe(page) {
  const img = await grabScreen(page, "aim", 720);
  return { img, text: "屏幕上随即出现若干目标（圆点）。点中得分，未点中扣准确率。", meta: {} };
}

export async function act(page, action, ctx) {
  const vp = ctx?.viewport ?? (await page.evaluate(() => ({ w: innerWidth, h: innerHeight })));
  const nx = Number(action?.x), ny = Number(action?.y);
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) return { applied: false, note: "缺坐标 " + JSON.stringify(action) };
  const x = Math.round((Math.max(0, Math.min(1000, nx)) / 1000) * vp.w);
  const y = Math.round((Math.max(0, Math.min(1000, ny)) / 1000) * vp.h);
  await page.mouse.click(x, y, { label: "aim" });
  await page.waitForTimeout(120);
  return { applied: true, note: `${x},${y}`, px: { x, y } };
}

export async function score(page) {
  const txt = await page.evaluate(() => (document.body.innerText || "").replace(/\s+/g, " ")).catch(() => "");
  const s = String(txt);
  const hits = s.match(/SCORE\s+(\d+)/i);
  const time = s.match(/TIME\s+(\d+)/i);
  const acc = s.match(/(\d+(?:\.\d+)?)\s*%/);
  const over = /PLAY AGAIN|RESULTS|SESSION (OVER|ENDED)/i.test(s) || (time && Number(time[1]) === 0);
  return {
    primary: hits ? Number(hits[1]) : 0,
    unit: "分",
    extra: { timeLeft: time ? Number(time[1]) : null, accuracy: acc ? Number(acc[1]) : null },
    over: !!over,
  };
}

export const done = (meta) => !!meta?.over;
