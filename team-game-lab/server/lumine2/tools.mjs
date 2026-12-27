// Lumine2 模型动作 → 网页操控工具调用（零 token，纯本地代码）
// 工具清单由 build_tools.py 从 config.json + 官方 action_protocol.py 生成。
// 用法：import { decodeAction, createExecutor, TOOLS } from "./tools.mjs";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
export const TOOLS = JSON.parse(fs.readFileSync(path.join(ROOT, "tools.json"), "utf8"));
export const KEYS = new Set(TOOLS.keys.allowed);
export const CHUNK = TOOLS.protocol.numChunk;

/** 官方 split_evenly：总量精确分摊，余数逐个给前面的切片（含负数）。 */
export function splitEvenly(total, n) {
  const base = Math.floor(Math.abs(total) / n);
  const rem = Math.abs(total) % n;
  const sign = total >= 0 ? 1 : -1;
  return Array.from({ length: n }, (_, i) => sign * (base + (i < rem ? 1 : 0)));
}

/** 把解析后的模型动作解码为工具调用序列（按切片排序，键名已在白名单内）。 */
export function decodeAction(action) {
  const mouse = action?.mouse || {};
  const dx = Math.trunc(Number(mouse.dx) || 0);
  const dy = Math.trunc(Number(mouse.dy) || 0);
  const wheel = Math.trunc(Number(mouse.wheel) || 0);
  const lim = TOOLS.protocol;
  if (Math.abs(dx) > lim.maxMouseDelta || Math.abs(dy) > lim.maxMouseDelta) throw new Error("mouse delta out of range");
  if (Math.abs(wheel) > lim.maxWheelDelta) throw new Error("wheel out of range");

  const raw = Array.isArray(action.keys_33ms) ? action.keys_33ms.slice(0, CHUNK) : [];
  const slices = Array.from({ length: CHUNK }, (_, i) => raw[i] || []);
  for (const keys of slices) {
    const bad = keys.filter((k) => !KEYS.has(k));
    if (bad.length) throw new Error("unknown keys: " + bad.join(","));
  }
  const xs = splitEvenly(dx, CHUNK), ys = splitEvenly(dy, CHUNK);
  const wheels = splitEvenly(wheel, slices.length).concat(Array(CHUNK - slices.length).fill(0));

  const calls = [];
  for (let i = 0; i < CHUNK; i++) {
    if (xs[i] || ys[i]) calls.push({ tool: "mouse_delta", dx: xs[i], dy: ys[i], slice: i });
    if (wheels[i]) calls.push({ tool: "mouse_wheel", clicks: wheels[i], slice: i });
    for (const k of slices[i]) {
      if (k === "LB" || k === "RB" || k === "MB") calls.push({ tool: "mouse_button", button: k, slice: i });
      else calls.push({ tool: "key_tap", key: k, slice: i });
    }
  }
  return calls;
}

const PKEY = {
  Zero: "0", One: "1", Two: "2", Three: "3", Four: "4",
  Five: "5", Six: "6", Seven: "7", Eight: "8", Nine: "9",
  Left: "ArrowLeft", Right: "ArrowRight", Up: "ArrowUp", Down: "ArrowDown",
  Esc: "Escape", Caps: "CapsLock", Ctrl: "Control", RCtrl: "Control",
  RAlt: "Alt", RShift: "Shift", LALT: "Alt", LCTRL: "Control", LSHIFT: "Shift",
  Space: "Space",
};
const pkey = (k) => PKEY[k] || k;
const BTN = { LB: "left", RB: "right", MB: "middle" };

/**
 * 在 ego-browser page 上执行工具调用。
 * 关键点：模型 dx/dy 是相对位移；浏览器是绝对坐标，所以执行器维护虚拟 cursor 并 clamp。
 */
export function createExecutor(page, viewport, opts = {}) {
  const vp = viewport || { w: 1280, h: 720 };
  const state = {
    cursor: {
      x: Number.isFinite(opts.startX) ? opts.startX : Math.round(vp.w / 2),
      y: Number.isFinite(opts.startY) ? opts.startY : Math.round(vp.h / 2),
    },
    log: [],
  };
  const out = (tool, detail, error) => {
    state.log.push({ tool, ...detail, ...(error ? { error: String(error).slice(0, 160) } : {}) });
  };

  async function call(c) {
    try {
      switch (c.tool) {
        case "mouse_delta": {
          const nx = Math.max(1, Math.min(vp.w - 1, state.cursor.x + Number(c.dx || 0)));
          const ny = Math.max(1, Math.min(vp.h - 1, state.cursor.y + Number(c.dy || 0)));
          if (nx !== state.cursor.x || ny !== state.cursor.y) {
            await page.mouse.move(Math.round(nx), Math.round(ny), { label: "tool:mouse_delta" });
          }
          state.cursor = { x: nx, y: ny };
          out("mouse_delta", { dx: c.dx, dy: c.dy, at: [Math.round(nx), Math.round(ny)], slice: c.slice });
          return true;
        }
        case "mouse_wheel":
          await page.mouse.wheel(0, Number(c.clicks || 0));
          out("mouse_wheel", { clicks: c.clicks, slice: c.slice });
          return true;
        case "mouse_button": {
          const btn = BTN[c.button];
          if (!btn) throw new Error("unknown mouse button " + c.button);
          await page.mouse.click(Math.round(state.cursor.x), Math.round(state.cursor.y),
                                 { button: btn, label: "tool:" + c.button });
          out("mouse_button", { button: c.button, at: [Math.round(state.cursor.x), Math.round(state.cursor.y)], slice: c.slice });
          return true;
        }
        case "key_tap": {
          if (!KEYS.has(c.key)) throw new Error("key not in model whitelist: " + c.key);
          const k = pkey(c.key);
          await page.keyboard.down(k);
          await page.waitForTimeout(TOOLS.protocol.chunkMs);
          await page.keyboard.up(k);
          out("key_tap", { key: c.key, mapped: k, slice: c.slice });
          return true;
        }
        case "click_at": {
          const x = Math.round(Number(c.x)), y = Math.round(Number(c.y));
          await page.mouse.move(x, y, { label: "tool:click_at:move" });
          await page.mouse.click(x, y, { label: "tool:click_at:" + (c.label || "") });
          state.cursor = { x, y };
          out("click_at", { at: [x, y], label: c.label || "" });
          return true;
        }
        case "key_press":
          await page.keyboard.press(String(c.key));
          out("key_press", { key: c.key });
          return true;
        case "hold": {
          const x = Math.round(Number(c.x)), y = Math.round(Number(c.y));
          await page.mouse.move(x, y);
          await page.mouse.down();
          await page.waitForTimeout(Number(c.ms || 300));
          await page.mouse.up();
          state.cursor = { x, y };
          out("hold", { at: [x, y], ms: c.ms || 300 });
          return true;
        }
        case "drag": {
          const a = c.from || {}, b = c.to || {};
          const x0 = Math.round(Number(a.x)), y0 = Math.round(Number(a.y));
          const x1 = Math.round(Number(b.x)), y1 = Math.round(Number(b.y));
          const steps = Number(c.steps || 12);
          await page.mouse.move(x0, y0, { label: "tool:drag:from" });
          await page.mouse.down();
          await page.waitForTimeout(120);
          for (let i = 1; i <= steps; i++) {
            await page.mouse.move(Math.round(x0 + ((x1 - x0) * i) / steps),
                                  Math.round(y0 + ((y1 - y0) * i) / steps));
            await page.waitForTimeout(16);
          }
          await page.waitForTimeout(260);
          await page.mouse.up();
          state.cursor = { x: x1, y: y1 };
          out("drag", { from: [x0, y0], to: [x1, y1], steps });
          return true;
        }
        case "type":
          await page.keyboard.type(String(c.text || "").slice(0, 64));
          out("type", { text: String(c.text || "").slice(0, 64) });
          return true;
        default:
          throw new Error("unknown tool " + c.tool);
      }
    } catch (e) {
      out(c.tool, { ...c }, e.message);
      return false;
    }
  }

  async function apply(calls) {
    const results = [];
    for (const c of calls || []) results.push({ call: c, ok: await call(c) });
    // 保持 6 切片 × 33ms 的节奏（页面 API 延迟会让实际墙钟更长，这是已知限制）。
    await page.waitForTimeout(TOOLS.protocol.chunkMs);
    return results;
  }
  return { state, call, apply };
}

/** 给宿主/决策层看的紧凑工具说明（不是给 Lumine2 的 prompt，它有自己的动作协议）。 */
export function toolBrief() {
  return TOOLS.tools.map((t) => `${t.name}[${t.source}]: ${t.description}`).join("\n");
}
