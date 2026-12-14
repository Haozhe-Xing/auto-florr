#!/usr/bin/env python3
"""本地游戏视觉驱动：截图 → 所选模型决策 → 键鼠执行 → 下一帧。

和网页游戏的区别：网页游戏有结构化 DOM，走 v2 通用引擎；
本地游戏只有画面，所以只能用视觉模型（MLX 原生动作协议 / Ollama 视觉意图）。

用法：
  python3 desktop_play.py --target "minecraft:26.4" --steps 3                 # 只观察，不动键鼠
  python3 desktop_play.py --target "..." --steps 3 --allow-control            # 显式允许接管键鼠
  python3 desktop_play.py --target ... --dry-run                              # 等价于默认观察模式

安全：**默认只判读画面，不移动鼠标、不按键、不启动游戏**。
只有显式传 --allow-control 才会真实操作；--launch 也只在接管模式下由界面传。
"""
import argparse
import json
import re
import subprocess
import sys
import time
from pathlib import Path

SRC = Path(__file__).resolve().parent
ROOT = Path.home() / ".dsh" / "team-game"
sys.path.insert(0, str(SRC))

import localgames  # noqa: E402
import models  # noqa: E402

SHOT_W, SHOT_H = 1280, 720
RUNS = ROOT / "app" / "runs"

KEYMAP = {
    "Left": "left", "Right": "right", "Up": "up", "Down": "down",
    "Space": "space", "Esc": "escape", "Escape": "escape", "Enter": "return",
    "Return": "return", "Tab": "tab", "Backspace": "delete",
    "Ctrl": "ctrl", "Alt": "alt", "Shift": "shift", "Cmd": "command",
    "W": "w", "A": "a", "S": "s", "D": "d", "E": "e", "Q": "q", "F": "f", "R": "r",
}
KEYMAP.update({c: c for c in "abcdefghijklmnopqrstuvwxyz"})
KEYMAP.update({str(i): str(i) for i in range(10)})


def screen_size():
    try:
        import tkinter as tk
        r = tk.Tk()
        r.withdraw()
        w, h = r.winfo_screenwidth(), r.winfo_screenheight()
        r.destroy()
        return w, h
    except Exception:
        return 1920, 1080


def capture(path):
    subprocess.run(["screencapture", "-x", str(path)], check=True)
    subprocess.run(["sips", "-z", str(SHOT_H), str(SHOT_W), str(path), "--out", str(path)],
                   check=True, capture_output=True)
    return path


def execute(action, cursor, scale, logical, dry=False):
    m = action.get("mouse") or {}
    dx = int(m.get("dx") or 0)
    dy = int(m.get("dy") or 0)
    cx = max(1, min(logical[0] - 1, cursor[0] + int(dx * scale)))
    cy = max(1, min(logical[1] - 1, cursor[1] + int(dy * scale)))
    calls = []
    if not dry and (dx or dy):
        subprocess.run(["cliclick", f"m:{cx},{cy}"], capture_output=True)
        calls.append({"tool": "mouse_move", "to": [cx, cy]})
    if m.get("wheel"):
        clicks = int(m["wheel"])
        if not dry:
            subprocess.run(["cliclick", f"w:{clicks}"], capture_output=True)
        calls.append({"tool": "wheel", "clicks": clicks})
    pressed = []
    for chunk in action.get("keys_33ms", []):
        for k in chunk:
            if k in ("LB", "RB", "MB"):
                btn = {"LB": "left", "RB": "right", "MB": "middle"}[k]
                if not dry:
                    subprocess.run(["cliclick", f"c:{btn}"], capture_output=True)
                calls.append({"tool": "click", "button": btn})
                continue
            key = KEYMAP.get(k) or KEYMAP.get(k.capitalize())
            if not key:
                continue
            if not dry:
                subprocess.run(["cliclick", f"kp:{key}"], capture_output=True)
            pressed.append(k)
            calls.append({"tool": "key", "key": k})
    return [cx, cy], calls, pressed


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--target", required=True, help="本地游戏 id（localgames.py scan 的 id）")
    ap.add_argument("--steps", type=int, default=3)
    ap.add_argument("--model", default=None, help="模型 id；默认用当前选择的模型")
    ap.add_argument("--instruction", default=None)
    ap.add_argument("--launch", action="store_true", help="先启动游戏（界面仅在接管模式下传）")
    ap.add_argument("--wait", type=float, default=10.0, help="启动后等待秒数")
    ap.add_argument("--allow-control", action="store_true",
                    help="显式允许接管键鼠；不传则只观察画面、不操作")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--run-id", default=None)
    a = ap.parse_args()

    games = localgames.scan()
    game = next((g for g in games if g["id"] == a.target), None)
    if not game:
        print(f"[error] 未检测到本地游戏: {a.target}", flush=True)
        return 2
    model = models.get(a.model) if a.model else models.current()
    if not model:
        print("[error] 没有可用模型", flush=True)
        return 2
    if not (model["kind"] == "mlx" or model.get("vision")):
        print(f"[error] {model['name']} 不能看图，无法玩本地游戏", flush=True)
        return 2

    instruction = a.instruction or f"你正在玩 {game['name']}。观察画面，判断当前局面并给出下一步操作。"
    # 默认只观察：不接管键鼠，也不启动游戏
    observe = a.dry_run or not a.allow_control
    if a.launch and observe:
        print("[safe] 观察模式不会启动游戏（需要 --allow-control）", flush=True)
    run_id = a.run_id or f"local-{re.sub(r'[^A-Za-z0-9]+', '-', game['id'])}-{int(time.time())}"
    out = RUNS / run_id
    out.mkdir(parents=True, exist_ok=True)
    log = out / "steps.jsonl"

    print(f"[local] {game['name']}（{game['source']}）· 模型 {model['name']} · {a.steps} 步 · "
          f"{'仅观察（不动键鼠）' if observe else '接管键鼠'}", flush=True)
    if a.launch and not observe:
        print(f"[local] 启动: {localgames.launch(game)}", flush=True)
        time.sleep(max(2.0, a.wait))

    logical = screen_size()
    scale = logical[0] / SHOT_W
    cursor = [logical[0] // 2, logical[1] // 2]
    history = []
    rows = []
    print(f"[local] 屏幕逻辑 {logical[0]}x{logical[1]}，坐标倍率 {scale:.2f}，"
          f"{'仅判读：不移动鼠标、不按键' if observe else '真实键鼠：会移动鼠标并按键'}", flush=True)

    for i in range(a.steps):
        shot = capture(out / f"frame-{i:02d}.png")
        try:
            r = models.decide(model, [str(shot)], instruction, history, max_tokens=96)
        except Exception as e:
            print(f"[error] 第 {i} 步推理失败: {str(e)[:200]}", flush=True)
            return 1
        # models.decide() 返回的 action 已经是规范结构（mlx 来自动作协议，ollama 已归一到
        # mouse + keys_33ms）。再归一化一次会把 ollama 的 keys_33ms 丢掉，导致永远不出按键。
        action = r.get("action")
        # 只新增诊断字段，不删改原有键；attempts/rawLen/validationIssues 便于观测解析质量。
        row = {"step": i, "shot": str(shot), "sec": r.get("sec"),
               "provider": r.get("provider"), "parseOk": bool(action),
               "raw": str(r.get("raw", ""))[:400],
               "rawLen": r.get("rawLen"), "attempts": r.get("attempts"),
               "validationIssues": r.get("validationIssues")}
        if action:
            row["thought"] = action.get("thought")
            row["mouse"] = action.get("mouse")
            cursor, calls, pressed = execute(action, cursor, scale, logical, observe)
            row["cursor"] = cursor
            row["keys"] = pressed
            row["calls"] = calls
            print(f"step {i} {r.get('sec')}s thought={str(action.get('thought'))[:50]!r} "
                  f"dxdy=({action['mouse']['dx']},{action['mouse']['dy']}) keys={pressed}", flush=True)
        else:
            row["error"] = r.get("parseError") or "无动作"
            print(f"step {i} {r.get('sec')}s 无可执行动作: {row['error']}", flush=True)
        rows.append(row)
        history.append(str(action or ""))
        with open(log, "a", encoding="utf-8") as f:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")

    summary = {
        "runId": run_id, "game": game["name"], "model": model["id"],
        "steps": a.steps, "dryRun": observe, "control": not observe,
        "parseOk": sum(1 for x in rows if x["parseOk"]),
        "withKeys": sum(1 for x in rows if x.get("keys")),
        "withMouse": sum(1 for x in rows if x.get("mouse") and
                         (x["mouse"].get("dx") or x["mouse"].get("dy"))),
        # 新增：失败步数与触发重试的次数，用于衡量解析健壮性（原键全部保留）
        "parseFail": sum(1 for x in rows if not x["parseOk"]),
        "retries": sum(1 for x in rows if (x.get("attempts") or 1) > 1),
    }
    print("SUMMARY " + json.dumps(summary, ensure_ascii=False), flush=True)
    print(f"[done] 退出码 0", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
