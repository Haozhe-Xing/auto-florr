#!/usr/bin/env python3
"""AutoPlay 引擎：选一款游戏 → 自动玩 → 出结果。

GUI 只跟这个脚本对话：
    python3 autoplay.py list                    # 列出游戏库（JSON）
    python3 autoplay.py play <game_id> [--steps N] [--mode team|solo|random] [--seed N]
    python3 autoplay.py serve                   # 确保本地静态服务器在 8899

内部按游戏类型自动选引擎：
    v2 通用探测引擎  —— 棋盘/网页小游戏（lights/mine/target/runner/coord，及自定义 URL）
    FPS 确定性引擎   —— 3D 射击（零 token 像素瞄准）
这不是给用户的研发选项，只是内部的"性能细分"。
"""

import argparse
import json
import os
import shutil
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path.home() / ".dsh" / "team-game"
V2 = ROOT / "v2"
HYBRID = ROOT / "hybrid"
STATIC_PORT = 8899
STATIC_ROOT = V2 / "games-local"
RUN_LOG = ROOT / "app/runs/autoplay.log"

PY = sys.executable
NODE = shutil.which("node") or "/Users/claw/.workbuddy/binaries/node/platforms/darwin-arm64/versions/22.23.4-6/bin/node"
EGO = shutil.which("ego-browser") or str(Path.home() / ".local/bin/ego-browser")
ENV = os.environ.copy()
ENV["PATH"] = os.pathsep.join([str(Path(NODE).parent), str(Path(EGO).parent), "/opt/homebrew/bin", ENV.get("PATH", "")])

# 游戏库：用户看到的就是这些。engine 是内部分工，不对外强调。
GAMES = [
    {"id": "lights",   "name": "灭灯",       "icon": "💡", "kind": "益智", "engine": "v2",
     "desc": "5×5 点亮/熄灭，目标全灭。考验推演与规划。", "steps": 16, "url": f"http://127.0.0.1:{STATIC_PORT}/lights.html"},
    {"id": "mine",     "name": "扫雷",       "icon": "💣", "kind": "益智", "engine": "v2",
     "desc": "经典扫雷，翻开所有安全格。", "steps": 16, "url": f"http://127.0.0.1:{STATIC_PORT}/mine.html"},
    {"id": "target",   "name": "精准点击",   "icon": "🎯", "kind": "精准", "engine": "v2",
     "desc": "按提示点击移动目标，考验指针定位精度。", "steps": 8, "url": f"http://127.0.0.1:{STATIC_PORT}/target.html"},
    {"id": "runner",   "name": "跑酷",       "icon": "🏃", "kind": "实时", "engine": "v2",
     "desc": "实时躲避障碍，考验反应速度。", "steps": 12, "url": f"http://127.0.0.1:{STATIC_PORT}/runner.html"},
    {"id": "coord",    "name": "坐标归位",   "icon": "➕", "kind": "控制", "engine": "v2",
     "desc": "把三点移到目标位置，含执行延迟。", "steps": 12, "url": f"http://127.0.0.1:{STATIC_PORT}/coord.html"},
    {"id": "fps",      "name": "3D 射击",    "icon": "🔫", "kind": "射击", "engine": "fps",
     "desc": "第一人称射击，自动瞄准+开火（零模型开销）。", "steps": 8, "url": ""},
    {"id": "url",      "name": "自定义网址", "icon": "🌐", "kind": "网页", "engine": "v2",
     "desc": "输入任意网页游戏网址，自动探测玩法并开玩。", "steps": 12, "url": ""},
]


def port_open(port, host="127.0.0.1"):
    try:
        with socket.create_connection((host, port), timeout=0.3):
            return True
    except Exception:
        return False


def ensure_static_server():
    """确保 8899 静态服务器在跑；没有就后台起一个。"""
    if port_open(STATIC_PORT):
        print("[engine] 本地游戏服务已就绪", flush=True)
        return True
    if not STATIC_ROOT.exists():
        print("[engine] 缺少本地游戏目录", flush=True)
        return False
    RUN_LOG.parent.mkdir(parents=True, exist_ok=True)
    lf = open(RUN_LOG, "ab")
    subprocess.Popen([PY, "-m", "http.server", str(STATIC_PORT), "--bind", "127.0.0.1"],
                     cwd=str(STATIC_ROOT), stdout=lf, stderr=subprocess.STDOUT,
                     env=ENV, start_new_session=True)
    for _ in range(30):
        if port_open(STATIC_PORT):
            print("[engine] 本地游戏服务已启动", flush=True)
            return True
        time.sleep(0.2)
    print("[engine] 本地游戏服务启动失败", flush=True)
    return False


def play_v2(game, steps, mode, custom_url=None):
    url = custom_url or game["url"]
    cfg = {"url": url, "name": game["id"], "mode": mode, "steps": steps, "maxMs": 300000}
    (V2 / "run.json").write_text(json.dumps(cfg, ensure_ascii=False), encoding="utf-8")
    print(f"[play] {game['name']} · {mode} · {steps} 步", flush=True)
    print(f"[play] {url}", flush=True)
    p = subprocess.run([EGO, "nodejs"], cwd=str(V2), input=(V2 / "run.mjs").read_text(encoding="utf-8"),
                       text=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=ENV)
    for line in (p.stdout or "").splitlines():
        line = line.strip()
        if any(k in line for k in ('"score"', '"steps"', '"stopped"', '"channel"', '"genre"', '"error"', '"validRate"', '"avgStepMs"')):
            print(line, flush=True)
    print(f"[done] 退出码 {p.returncode}", flush=True)
    return p.returncode


def play_fps(game, steps, seed):
    cfg = {
        "lane": "fps", "timeoutSec": 300,
        "fps": {
            "url": f"file://{HYBRID / 'testpage/fps3d.html'}?seed={seed}",
            "port": 8909, "runId": f"autoplay-fps-{int(time.time())}",
            "warmupMs": 2000, "steps": steps, "blockRepeatMs": 1200,
            "autoFire": True, "autoMove": "none",
            "aim": {"mode": "deterministic", "sampleStep": 4, "maxStep": 46,
                    "minClusterPixels": 6, "excludeRadius": 52},
            "entry": {"preclickSteps": [], "ready": {"enabled": False}},
        },
    }
    cfg_path = HYBRID / ".autoplay-fps.json"
    cfg_path.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[play] 3D 射击 · 确定性瞄准 · seed={seed} · {steps} 步", flush=True)
    p = subprocess.run([PY, "hybrid.py", "run", str(cfg_path)], cwd=str(HYBRID),
                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, env=ENV)
    for line in (p.stdout or "").splitlines():
        line = line.strip()
        if any(k in line.lower() for k in ("kill", "hit", "shot", "score", "step", "stopped", "error", "gameState")):
            print(line, flush=True)
    print(f"[done] 退出码 {p.returncode}", flush=True)
    return p.returncode


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["list", "play", "serve"])
    ap.add_argument("game_id", nargs="?")
    ap.add_argument("--steps", type=int, default=None)
    ap.add_argument("--mode", default="team", choices=["team", "solo", "random"])
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--url", default=None, help="自定义游戏网址（game_id=url 时）")
    a = ap.parse_args()

    if a.action == "list":
        print(json.dumps(GAMES, ensure_ascii=False))
        return 0
    if a.action == "serve":
        return 0 if ensure_static_server() else 1
    if a.action == "play":
        game = next((g for g in GAMES if g["id"] == a.game_id), None)
        if not game:
            print(f"[error] 未知游戏: {a.game_id}", flush=True)
            return 2
        steps = a.steps or game["steps"]
        if game["engine"] == "v2":
            if game["id"] == "url" and not a.url:
                print("[error] 自定义游戏需要提供网址", flush=True)
                return 2
            ensure_static_server()
            return play_v2(game, steps, a.mode, a.url)
        elif game["engine"] == "fps":
            return play_fps(game, steps, a.seed)
    return 0


if __name__ == "__main__":
    sys.exit(main())
