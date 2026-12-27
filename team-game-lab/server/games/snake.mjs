// 贪吃蛇适配器：整屏截图观测 + 方向键操控。用于测「实时性」上限。
import { grabScreen } from "../lib/obs.mjs";

export const id = "snake";
export const label = "Snake（实时型：整屏观测 + 键盘操控）";
export const url = "https://playsnake.org/";

export const intentHelp = `输出 JSON：{"move":"up|down|left|right","why":"不超过12字"}
只选一个方向。绝不能选与当前前进方向相反的 180 度转向。`;

export const actionHelp = `输入是一个方向。输出键盘动作 JSON：{"key":"ArrowUp|ArrowDown|ArrowLeft|ArrowRight"}`;

const KEYMAP = { up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight" };

export async function prepare(page) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(2500);
  // 选最慢关卡 SLUG（文字节点，选择器要覆盖 span）
  const pos = await page.evaluate(() => {
    const b = Array.from(document.querySelectorAll(".level, p, button, a"))
      .find((e) => /^\s*SLUG\s*$/i.test((e.textContent || "").trim()));
    if (!b) return null;
    const r = b.getBoundingClientRect();
    if (r.width < 2) return null;
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  }).catch(() => null);
  if (pos) await page.mouse.click(pos.x, pos.y, { label: "level" });
  await page.waitForTimeout(1200);
  await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(500);
  return { levelClicked: !!pos };
}

export async function observe(page) {
  const [img, meta] = await Promise.all([
    grabScreen(page, "snake", 640),
    page.evaluate(() => {
      const s = document.querySelector(".score");
      const e = document.querySelector("strong.ended, .ended");
      const over = !!e && getComputedStyle(e).display !== "none" && e.getBoundingClientRect().width > 0;
      return { score: s ? Number(String(s.textContent).trim()) || 0 : null, over };
    }).catch(() => ({ score: null, over: false })),
  ]);
  return { img, text: `当前得分 ${meta.score ?? "?"}${meta.over ? "（已结束）" : ""}`, meta };
}

export async function act(page, action) {
  const k = action?.key || KEYMAP[action?.move];
  if (!Object.values(KEYMAP).includes(k)) return { applied: false, note: "未知按键 " + JSON.stringify(action) };
  await page.keyboard.press(k);
  await page.waitForTimeout(60);
  return { applied: true, note: k };
}

export async function score(page) {
  const meta = await page.evaluate(() => {
    const s = document.querySelector(".score");
    const e = document.querySelector("strong.ended, .ended");
    const over = !!e && getComputedStyle(e).display !== "none" && e.getBoundingClientRect().width > 0;
    return { score: s ? Number(String(s.textContent).trim()) || 0 : 0, over };
  }).catch(() => ({ score: 0, over: false }));
  return { primary: meta.score, unit: "分", over: meta.over };
}

export const done = (meta) => !!meta?.over;
