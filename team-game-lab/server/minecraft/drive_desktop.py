#!/usr/bin/env python3
"""Lumine2 桌面版驱动（零 API token，本地 MLX /act 服务）。

截图(screencapture) → 缩放 → Lumine2 /act 推理 → 解析动作 → cliclick 执行键鼠 → 下一帧。
用于测 Lumine2 对桌面 3D 游戏（Minecraft）的视觉判读与动作建议。
保留完整 thought 与原始 action 供归因；可在 --dry-run 下只判读不执行。

用法：
  python3 drive_desktop.py --image runs/mc-shot.png --instruction "..." [--dry-run]
  python3 drive_desktop.py --capture --steps 3 --instruction "..."   # 实时截图循环
"""
import argparse, json, os, pathlib, re, subprocess, sys, time, urllib.request

ROOT = pathlib.Path(__file__).resolve().parent
RUNS = ROOT / "runs"
ACT_URL = "http://127.0.0.1:8909/act"
# 截图物理 3840x2160，送模型缩放到 1280x720；cliclick 用逻辑坐标 1920x1080。
SHOT_W, SHOT_H = 1280, 720
LOGICAL_W, LOGICAL_H = 1920, 1080
KEYMAP = {
    "Left": "left", "Right": "right", "Up": "up", "Down": "down",
    "Space": "space", "Esc": "escape", "Escape": "escape",
    "Enter": "return", "Tab": "tab", "Backspace": "delete",
    "Ctrl": "ctrl", "Alt": "alt", "Shift": "shift",
}
KEYMAP.update({c: c for c in "abcdefghijklmnopqrstuvwxyz"})
KEYMAP.update({str(i): str(i) for i in range(10)})


def act(frames, instruction, history, max_tokens=96, mode="Adaptive Thinking"):
    payload = {"frames": frames, "instruction": instruction, "history": history,
               "maxTokens": max_tokens, "mode": mode}
    req = urllib.request.Request(ACT_URL, data=json.dumps(payload).encode(),
                                 headers={"Content-Type": "application/json"})
    t0 = time.time()
    with urllib.request.urlopen(req, timeout=240) as r:
        d = json.loads(r.read())
    d["inferSec"] = round(time.time() - t0, 2)
    return d


def parse(raw):
    """解析 <|thought_start|>..<|action_start|>dx dy wheel<|action_sep|>..<|action_end|>"""
    thought = ""
    m = re.search(r"<\|thought_start\|>(.*?)<\|thought_end\|>", raw, re.S)
    if m:
        thought = m.group(1).strip()
    m = re.search(r"<\|action_start\|>(.*?)<\|action_end\|>", raw, re.S)
    if not m:
        return None
    parts = [p.strip() for p in m.group(1).split("<|action_sep|>")]
    head = parts[0].split()
    if len(head) < 3:
        return None
    try:
        dx, dy, wheel = int(head[0]), int(head[1]), int(head[2])
    except ValueError:
        return None
    slices = [[k for k in p.split() if k] for p in parts[1:7]]
    return {"thought": thought, "mouse": {"dx": dx, "dy": dy, "wheel": wheel},
            "keys_33ms": slices}


def capture(path):
    subprocess.run(["screencapture", "-x", str(path)], check=True)
    # 缩放到模型输入尺寸（sips 是 macOS 自带）
    subprocess.run(["sips", "-z", str(SHOT_H), str(SHOT_W), str(path), "--out", str(path)],
                   check=True, capture_output=True)
    return path


def execute(action, cursor, scale=1.0, dry=False):
    """把模型输出的相对位移按 scale 换算后经 cliclick 执行；返回新光标与调用记录。"""
    m = action.get("mouse") or {}
    dx = int(m.get("dx") or 0)
    dy = int(m.get("dy") or 0)
    cx = max(1, min(LOGICAL_W - 1, cursor[0] + int(dx * scale)))
    cy = max(1, min(LOGICAL_H - 1, cursor[1] + int(dy * scale)))
    calls = []
    if not dry and (dx or dy):
        subprocess.run(["cliclick", f"m:{cx},{cy}"], capture_output=True)
    calls.append({"tool": "mouse_delta", "dx": dx, "dy": dy, "at": [cx, cy]})
    if m.get("wheel"):
        clicks = int(m["wheel"])
        if not dry:
            subprocess.run(["cliclick", f"w:{clicks}"], capture_output=True)
        calls.append({"tool": "mouse_wheel", "clicks": clicks})
    keys = []
    for s in action.get("keys_33ms", []):
        for k in s:
            if k in ("LB", "RB", "MB"):
                btn = {"LB": "left", "RB": "right", "MB": "middle"}[k]
                if not dry:
                    subprocess.run(["cliclick", f"c:{btn}"], capture_output=True)
                calls.append({"tool": "mouse_button", "button": btn})
            elif k in KEYMAP:
                key = KEYMAP[k]
                if not dry:
                    subprocess.run(["cliclick", f"kp:{key}"], capture_output=True)
                calls.append({"tool": "key_tap", "key": k, "mapped": key})
                keys.append(key)
    return [cx, cy], calls


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--image", help="已有截图路径（单次判读）")
    ap.add_argument("--capture", action="store_true", help="每步实时截图")
    ap.add_argument("--instruction", required=True)
    ap.add_argument("--steps", type=int, default=1)
    ap.add_argument("--mode", default="Adaptive Thinking")
    ap.add_argument("--max-tokens", type=int, default=96)
    ap.add_argument("--dry-run", action="store_true", help="只判读不执行键鼠")
    ap.add_argument("--scale", type=float, default=1.5, help="模型坐标→逻辑坐标倍率")
    ap.add_argument("--run-id", default="mc-desktop")
    args = ap.parse_args()

    out = RUNS / args.run_id
    out.mkdir(parents=True, exist_ok=True)
    log = out / "steps.jsonl"
    cursor = [LOGICAL_W // 2, LOGICAL_H // 2]
    history = []
    print(f"[{args.run_id}] image={args.image or '--capture'} steps={args.steps} "
          f"dry={args.dry_run} scale={args.scale}", flush=True)

    for i in range(args.steps):
        if args.capture or not args.image:
            shot = capture(out / f"frame-{i:02d}.png")
        else:
            shot = pathlib.Path(args.image).expanduser().resolve()
            if not shot.exists():
                raise SystemExit(f"截图不存在: {shot}")
        r = act([str(shot)], args.instruction, history, args.max_tokens, args.mode)
        raw = str(r.get("raw") or "")
        a = parse(raw)
        row = {"step": i, "shot": str(shot), "inferSec": r.get("inferSec"),
               "raw": raw[:600], "parseOk": bool(a)}
        if a:
            row["thought"] = a["thought"]
            row["mouse"] = a["mouse"]
            row["keys"] = [k for s in a["keys_33ms"] for k in s]
            cursor, calls = execute(a, cursor, args.scale, args.dry_run)
            row["cursor"] = cursor
            row["calls"] = calls
        else:
            row["error"] = "parse-failed"
        history.append(raw)
        with open(log, "a", encoding="utf-8") as f:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")
        print(f"step {i} infer={r.get('inferSec')}s parse={bool(a)} "
              f"thought={row.get('thought', '')[:60]!r} "
              f"mouse={row.get('mouse')} keys={row.get('keys')}", flush=True)

    # 从日志汇总（避免内存里没存 rows）
    rows = [json.loads(l) for l in open(log, encoding="utf-8")]
    summary = {"runId": args.run_id, "steps": args.steps, "dryRun": args.dry_run}
    summary.update({"parseOk": sum(1 for x in rows if x.get("parseOk")),
                    "withMouse": sum(1 for x in rows if x.get("mouse") and
                                     (x["mouse"].get("dx") or x["mouse"].get("dy"))),
                    "withKeys": sum(1 for x in rows if x.get("keys")),
                    "thoughtNonEmpty": sum(1 for x in rows if x.get("thought"))})
    print("SUMMARY " + json.dumps(summary, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
