# 10 个训练集以外的真实网页游戏 × team/random 两档对照。
# 数据（URL 名单）放在这里，逻辑层（run.mjs / lib/）保持与具体游戏无关。
import json, subprocess, shutil, glob, os, time, sys

ROOT = "__HOME__/.dsh/team-game/v2"
EV = os.path.join(ROOT, "evidence", "real10")
os.makedirs(EV, exist_ok=True)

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

def run(name, url, mode, steps, maxms):
    json.dump({"url": url, "name": name, "mode": mode, "steps": steps,
               "maxMs": maxms, "reuseSpec": False}, open(ROOT + "/run.json", "w"))
    t = time.time()
    rc = None
    with open(ROOT + "/run.mjs", "rb") as f:
        try:
            p = subprocess.run(["ego-browser", "nodejs"], stdin=f, cwd=ROOT,
                               capture_output=True, text=True, timeout=maxms / 1000 + 260)
            rc = p.returncode
        except subprocess.TimeoutExpired:
            rc = "timeout"
    wall = time.time() - t
    summ = sorted(glob.glob(ROOT + "/runs/" + name + "-" + mode + "-*.summary.json"), key=os.path.getmtime)
    d = json.load(open(summ[-1])) if summ else {}
    # 归档
    for pat in (name + "-" + mode + "-*.jsonl", name + "-" + mode + "-*.summary.json", name + "-" + mode + "-*.final.png"):
        for src in glob.glob(ROOT + "/runs/" + pat):
            shutil.copy(src, EV)
    keys = ["steps", "stopped", "channel", "genre", "validRate", "distinctStates",
            "score", "scoreLabel", "revived", "errCount", "wallSec"]
    row = {"name": name, "mode": mode, "rc": rc, "wall": round(wall)}
    row.update({k: d.get(k) for k in keys})
    row["finalText"] = (d.get("finalText") or "")[:110].replace("\n", " | ")
    return row

results = []
for name, url in GAMES:
    for mode, steps, maxms in (("team", 8, 240000), ("random", 8, 120000)):
        try:
            row = run(name, url, mode, steps, maxms)
        except Exception as e:
            row = {"name": name, "mode": mode, "error": str(e)[:120]}
        results.append(row)
        print(json.dumps(row, ensure_ascii=False), flush=True)
        with open(os.path.join(EV, "progress.jsonl"), "a") as f:
            f.write(json.dumps(row, ensure_ascii=False) + "\n")

with open(os.path.join(EV, "all.json"), "w") as f:
    json.dump(results, f, ensure_ascii=False, indent=1)
print("DONE", len(results))
