# 10 个训练集以外的真实网页游戏 × 混合路由复测。
# 数据（URL 名单）放在这里；v2 逻辑层与 hybrid 逻辑层都保持与具体游戏无关。
#   - 非 FPS → lane=v2（team/random 两档，和 real10 基线可比）
#   - FPS    → lane=fps（Lumine2 视觉瞄准 + 宿主补齐；无 random 对照，用 real10 的 v2 FPS 作基线）
# 用法：python3 tests10.py [--modes team,random] [--steps 8]
import argparse, json, subprocess, shutil, glob, os, time, sys
from pathlib import Path

HY = Path("__HOME__/.dsh/team-game/hybrid")
V2 = Path("__HOME__/.dsh/team-game/v2")
EV = HY / "evidence" / "hybrid10"
EV.mkdir(parents=True, exist_ok=True)

GAMES = [
    ("rt-tetris",      "https://chvin.github.io/react-tetris/"),
    ("rt-tictactoe",   "https://playtictactoe.org/"),
    ("rt-sudoku",      "https://sudoku.game/"),
    ("rt-minesweeper", "https://cardgames.io/minesweeper/"),
    ("rt-solitaire",   "https://cardgames.io/solitaire/"),
    ("rt-checkers",    "https://cardgames.io/checkers/"),
    ("rt-reversi",     "https://cardgames.io/reversi/"),
    ("rt-mahjong",     "https://cardgames.io/mahjong/"),
    ("rt-zetamac",     "https://arithmetic.zetamac.com/"),
    ("rt-fps",         "https://shellshock.io/"),
]

FPS_CFG = {
    "url": "https://shellshock.io/", "port": 8909, "runId": "hybrid10-rt-fps",
    "warmupMs": 4000,
    "instruction": "你已在 Shell Shockers 对局中。用鼠标移动瞄准敌人，LB 是鼠标左键射击；持续瞄准并开火。",
    "steps": 6, "historyFrames": 4, "maxTokens": 96, "mode": "Adaptive Thinking",
    "blockRepeatMs": 3000, "aimScale": 0.25, "autoFire": True, "fireEveryMs": 160,
    "autoMove": "strafe",
    "entry": {
        "preclickSteps": [
            {"text": "开玩", "xy": [0.497, 0.908], "waitMs": 5000},
            {"text": "关闭教程X", "xy": [0.668, 0.154], "waitMs": 6000},
        ],
        "ready": {"enabled": True, "timeoutMs": 120000, "pollMs": 1200,
                  "minCanvas": 1, "textGone": ["正在[^。\\n]{0,12}[…\\.]", "loading|matchmaking|煎培根|装填"],
                  "textHas": [], "requireFrameChange": False, "stableFrames": 2},
    },
}


def latest(pattern_dir, pattern):
    hits = sorted(glob.glob(str(pattern_dir / pattern)), key=os.path.getmtime)
    return hits[-1] if hits else None


def run_v2(name, url, mode, steps, maxms):
    cfg = {"lane": "v2", "timeoutSec": maxms / 1000 + 260,
           "v2": {"url": url, "name": name, "mode": mode, "steps": steps,
                  "maxMs": maxms, "reuseSpec": False}}
    cp = HY / ".batch-config.json"
    cp.write_text(json.dumps(cfg, ensure_ascii=False))
    # 记录运行前已有的 summary，避免失败时捞到上一次的旧结果（冒烟里 tetris 就吃过这个亏）。
    before = set(glob.glob(str(V2 / "runs" / (name + "-" + mode + "-*.summary.json"))))
    t = time.time()
    rc = None
    try:
        p = subprocess.run(["python3", str(HY / "hybrid.py"), "run", str(cp)],
                           cwd=str(HY), capture_output=True, text=True,
                           timeout=maxms / 1000 + 280)
        rc = p.returncode
        if p.returncode != 0:
            print("  v2 stderr:", (p.stderr or "")[:300], flush=True)
    except subprocess.TimeoutExpired:
        rc = "timeout"
    after = set(glob.glob(str(V2 / "runs" / (name + "-" + mode + "-*.summary.json"))))
    fresh = sorted(after - before, key=os.path.getmtime)
    summ = fresh[-1] if fresh else None
    d = json.load(open(summ)) if summ else {}
    if not fresh:
        d["_note"] = "no fresh summary (run failed/timeout)"
    # 归档
    for pat in (name + "-" + mode + "-*.jsonl", name + "-" + mode + "-*.summary.json",
                name + "-" + mode + "-*.final.png"):
        for src in glob.glob(str(V2 / "runs" / pat)):
            shutil.copy(src, EV)
    keys = ["steps", "stopped", "channel", "genre", "validRate", "distinctStates",
            "score", "scoreLabel", "revived", "errCount", "wallSec"]
    row = {"name": name, "mode": mode, "lane": "v2", "rc": rc,
           "wall": round(time.time() - t)}
    row.update({k: d.get(k) for k in keys})
    row["finalText"] = (d.get("finalText") or "")[:110].replace("\n", " | ")
    return row


def run_fps(steps):
    cfg = json.loads(json.dumps(FPS_CFG))
    cfg["steps"] = steps
    cfg["runId"] = "hybrid10-rt-fps"
    full = {"lane": "fps", "timeoutSec": 600, "fps": cfg}
    cp = HY / ".batch-config.json"
    cp.write_text(json.dumps(full, ensure_ascii=False))
    t = time.time()
    rc = None
    try:
        p = subprocess.run(["python3", str(HY / "hybrid.py"), "run", str(cp)],
                           cwd=str(HY), capture_output=True, text=True, timeout=620)
        rc = p.returncode
        if rc != 0:
            print("  fps stderr:", (p.stderr or "")[:300], flush=True)
    except subprocess.TimeoutExpired:
        rc = "timeout"
    # 从 JSONL 的 summary 事件取证（stdout 捕获在嵌套 subprocess 里不可靠）。
    src_dir = HY / "runs" / "hybrid10-rt-fps"
    d = {}
    if src_dir.exists():
        logf = src_dir / "steps.jsonl"
        if logf.exists():
            for line in logf.read_text().splitlines():
                try:
                    obj = json.loads(line)
                    if obj.get("event") == "summary":
                        d = obj
                except Exception:
                    pass
        for f in src_dir.iterdir():
            shutil.copy(str(f), EV / ("fps-" + f.name))
    row = {"name": "rt-fps", "mode": "hybrid-fps", "lane": "fps", "rc": rc,
           "wall": round(time.time() - t), "steps": d.get("steps"),
           "stopped": d.get("stopped"), "parseOk": d.get("parseOk"),
           "stepsWithMouse": d.get("stepsWithMouse"), "modelKeySteps": d.get("modelKeySteps"),
           "totalAimCalls": d.get("totalAimCalls"), "totalFire": d.get("totalFire"),
           "totalMove": d.get("totalMove"),
           "finalText": (d.get("finalText") or "")[:110].replace("\n", " | ")}
    return row


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--modes", default="team,random")
    ap.add_argument("--steps", type=int, default=8)
    a = ap.parse_args()
    modes = [m.strip() for m in a.modes.split(",") if m.strip()]
    results = []
    for name, url in GAMES:
        if name == "rt-fps":
            if "team" in modes:
                row = run_fps(a.steps)
                results.append(row)
                print(json.dumps(row, ensure_ascii=False), flush=True)
                with open(EV / "progress.jsonl", "a") as f:
                    f.write(json.dumps(row, ensure_ascii=False) + "\n")
            continue
        for mode in modes:
            maxms = 240000 if mode == "team" else 120000
            try:
                row = run_v2(name, url, mode, a.steps, maxms)
            except Exception as e:
                row = {"name": name, "mode": mode, "lane": "v2", "error": str(e)[:120]}
            results.append(row)
            print(json.dumps(row, ensure_ascii=False), flush=True)
            with open(EV / "progress.jsonl", "a") as f:
                f.write(json.dumps(row, ensure_ascii=False) + "\n")
    with open(EV / "all.json", "w") as f:
        json.dump(results, f, ensure_ascii=False, indent=1)
    print("DONE", len(results), flush=True)


if __name__ == "__main__":
    main()
