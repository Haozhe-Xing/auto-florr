// 2048 适配器：canvas 观测 + 方向键操控
import { grabCanvas } from "../lib/obs.mjs";

export const id = "2048";
export const label = "2048（规划型：canvas 观测 + 键盘操控）";
export const url = "https://play2048.co/";
export const verify = true;   // 支持「动作是否落地」校验

export const intentHelp = `输出 JSON：{"grid":[[4个数],[4个数],[4个数],[4个数]],"move":"up|down|left|right","why":"不超过12字"}
grid 是你在图上真实看到的 4x4 数字，空位填 0。move 是你这一步的方向。`;

export const actionHelp = `输入是一个方向（up/down/left/right）。把它翻译成键盘动作，输出 JSON：{"key":"ArrowUp|ArrowDown|ArrowLeft|ArrowRight"}`;

export async function prepare(page) {
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(2200);
  // 1) 关欢迎弹窗：关闭按钮是 absolute right-0 top-0 的空文本按钮
  const closed = await page.evaluate(() => {
    const b = Array.from(document.querySelectorAll("button")).find((e) => /right-0\s+top-0/.test(String(e.className)));
    if (!b) return false;
    b.click();
    return true;
  }).catch(() => false);
  if (!closed) await page.keyboard.press("Escape").catch(() => {});
  await page.waitForTimeout(500);
  // 2) 新开一局（按 n 会弹确认框，必须点 Start New Game）
  await page.keyboard.press("n").catch(() => {});
  await page.waitForTimeout(600);
  const started = await page.evaluate(() => {
    const b = Array.from(document.querySelectorAll("button")).find((e) => /Start New Game/i.test(e.textContent || ""));
    if (!b) return false;
    b.click();
    return true;
  }).catch(() => false);
  await page.waitForTimeout(1200);
  // 3) 点棋盘中心拿焦点
  await page.mouse.click(540, 200, { label: "focus board" }).catch(() => {});
  await page.waitForTimeout(400);
  const txt = await page.evaluate(() => (document.body.innerText || "").replace(/\s+/g, " ")).catch(() => "");
  return { modalClosed: closed, newGameStarted: started, scoreAtStart: (String(txt).match(/SCORE\s+(\d+)/i) || [])[1] ?? "?" };
}

/** 若中途弹出确认框（新游戏/教程），先把它按掉再操作 */
export async function clearDialogs(page) {
  const hit = await page.evaluate(() => {
    const b = Array.from(document.querySelectorAll("button")).find((e) => /Start New Game|Play Tutorial|Cancel/i.test(e.textContent || ""));
    if (!b) return false;
    if (/^Cancel$/i.test((b.textContent || "").trim())) { b.click(); return true; }
    if (/Start New Game/i.test(b.textContent || "")) { b.click(); return true; }
    return false;
  }).catch(() => false);
  if (hit) await page.waitForTimeout(500);
  return hit;
}

export async function observe(page) {
  const [img, txt] = await Promise.all([
    grabCanvas(page, 448),
    page.evaluate(() => (document.body.innerText || "").replace(/\s+/g, " ")).catch(() => ""),
  ]);
  const m = String(txt).match(/SCORE\s+(\d+)/i);
  const over = /game over/i.test(txt);
  return { img, text: `当前分数 ${m ? m[1] : "?"}${over ? "（游戏结束）" : ""}`, meta: { score: m ? Number(m[1]) : null, over } };
}

const KEYMAP = { up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight" };

export async function act(page, action) {
  await clearDialogs(page); // 防止确认框挡住方向键
  const k = action?.key || KEYMAP[action?.move];
  if (!KEYMAP[String(action?.move)] && !Object.values(KEYMAP).includes(k)) return { applied: false, note: "未知按键 " + JSON.stringify(action) };
  await page.keyboard.press(k);
  await page.waitForTimeout(180);
  return { applied: true, note: k };
}

export async function score(page) {
  const txt = await page.evaluate(() => (document.body.innerText || "").replace(/\s+/g, " ")).catch(() => "");
  const m = String(txt).match(/SCORE\s+(\d+)/i);
  return { primary: m ? Number(m[1]) : 0, unit: "分", over: /game over/i.test(txt) };
}

export const done = (meta) => !!meta?.over;
