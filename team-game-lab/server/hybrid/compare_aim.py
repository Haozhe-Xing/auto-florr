#!/usr/bin/env python3
"""固定种子对照：确定性瞄准(detect) vs Lumine2 模型瞄准(model)。

在本地伪 3D FPS（testpage/fps3d.html?seed=N）上，同一布局各跑一遍，
读页面内 score/hits/shots 硬指标，避免随机布局导致的结论抖动。
零 token 侧（detect）不调用 /act；model 侧需要推理服务在 127.0.0.1:8909。

用法：python3 compare_aim.py [seed ...]     默认 seeds = 7 42 99
"""
import json, subprocess, sys, pathlib

HY = pathlib.Path(__file__).resolve().parent
BASE = {
    "lane": "fps", "timeoutSec": 600,
    "fps": {
        "url": "", "port": 8909, "runId": "", "warmupMs": 2000,
        "steps": 5, "historyFrames": 1, "maxTokens": 96,
        "blockRepeatMs": 1200, "autoFire": True, "autoMove": "none",
        "entry": {"preclickSteps": [], "ready": {"enabled": False}},
    },
}
SEEDS = [int(x) for x in sys.argv[1:]] or [7, 42, 99]


def run_one(mode: str, seed: int) -> dict:
    cfg = json.loads(json.dumps(BASE))
    f = cfg["fps"]
    f["url"] = f"file://{HY}/testpage/fps3d.html?seed={seed}"
    f["runId"] = f"aimcmp-{mode}-s{seed}"
    f["aim"] = {"mode": mode}
    cp = HY / f".aimcmp-{mode}-{seed}.json"
    cp.write_text(json.dumps(cfg, ensure_ascii=False), encoding="utf-8")
    p = subprocess.run(["python3", str(HY / "hybrid.py"), "run", str(cp)],
                       cwd=str(HY), capture_output=True, text=True, timeout=300)
    lines = [l for l in (p.stdout or "").splitlines() if l.startswith("SUMMARY ")]
    if not lines:
        return {"error": (p.stderr or p.stdout or "")[-200:]}
    return json.loads(lines[-1][8:])


def main():
    print(f"{'seed':>5} {'mode':>8} {'kills':>6} {'hits':>5} {'shots':>6} {'aimCalls':>9}")
    for seed in SEEDS:
        for mode in ("detect", "model"):
            s = run_one(mode, seed)
            g = s.get("gameState") or {}
            if "error" in s:
                print(f"{seed:>5} {mode:>8}  ERROR {s['error'][:80]}")
                continue
            print(f"{seed:>5} {mode:>8} {str(g.get('score')):>6} {str(g.get('hits')):>5} "
                  f"{str(g.get('shots')):>6} {s.get('totalAimCalls', 0):>9}")


if __name__ == "__main__":
    main()
