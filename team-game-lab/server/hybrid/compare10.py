# 混合路由复测 vs v2 基线（real10 run2）对照表。
# 读数诚实原则：validRate/distinctStates 只是仪器，终局文本/截图才是主证据。
import json
from pathlib import Path

HY = Path("__HOME__/.dsh/team-game/hybrid")
BASE = Path("__HOME__/.dsh/team-game/v2/evidence/real10/all.json")
NEW = HY / "evidence" / "hybrid10" / "all.json"

base = json.load(open(BASE)) if BASE.exists() else []
new = json.load(open(NEW)) if NEW.exists() else []
bmap = {(r.get("name"), r.get("mode")): r for r in base}

print("== 混合路由复测 vs v2 基线（team 档）==")
print(f"{'游戏':<16}{'基线 valid/dist':>18}{'新 valid/dist':>18}{'基线 score':>14}{'新 score':>14}  备注")
for r in new:
    if r.get("mode") != "team":
        continue
    b = bmap.get((r.get("name"), "team"), {})
    def fmt(x):
        v, d = x.get("validRate"), x.get("distinctStates")
        return f"{v}/{d}" if v is not None or d is not None else "-"
    note = []
    if b.get("_note") or r.get("_note"):
        note.append("无新summary")
    if r.get("rc") not in (0, None):
        note.append(f"rc={r.get('rc')}")
    print(f"{r.get('name',''):<16}{fmt(b):>18}{fmt(r):>18}"
          f"{str(b.get('score')):>14}{str(r.get('score')):>14}  {' '.join(note)}")

fps = [r for r in new if r.get("lane") == "fps"]
if fps:
    f = fps[0]
    print("\n== FPS：v2 基线 vs hybrid lane ==")
    b = bmap.get(("rt-fps", "team"), {})
    print("v2  基线:", {k: b.get(k) for k in ("stopped", "steps", "score", "finalText")})
    print("hybrid  :", {k: f.get(k) for k in (
        "stopped", "steps", "parseOk", "stepsWithMouse", "modelKeySteps",
        "totalAimCalls", "totalFire", "totalMove", "finalText")})

print("\n== 场次覆盖 ==")
print("基线", len(base), "场 / 新", len(new), "场")
print("新 lane 分布:", {l: sum(1 for r in new if r.get("lane") == l) for l in ("v2", "fps")})
