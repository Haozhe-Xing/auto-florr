#!/usr/bin/env python3
"""AutoPlay 引擎：自动挑一款游戏 → 自动玩 → 出结果。

GUI 只调一个入口（用户不需要关心游戏分类）：
    python3 autoplay.py auto [--steps N] [--mode team|solo|random]   # 自动轮转玩一回合
对于内部调试/高级区仍有：
    python3 autoplay.py list                    # 列出游戏库（JSON）
    python3 autoplay.py play <game_id> [--steps N] [--mode team|solo|random] [--seed N] [--url U]
    python3 autoplay.py serve                   # 确保本地静态服务器在 8899

内部按游戏类型自动选引擎：
    v2 通用探测引擎  —— 棋盘/网页小游戏（lights/mine/target/runner/coord，及自定义 URL）
    FPS 确定性引擎   —— 3D 射击（零 token 像素瞄准）
这是内部"性能细分"，不对外暴露。
"""

import argparse
import ego_driver
import json
import os
import shutil
import signal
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
STATIC_ROOT = ego_driver.ASSETS / "games-local"
RUN_LOG = ROOT / "app/runs/autoplay.log"
ROTATION = ROOT / "app/.rotation.json"

PY = sys.executable
NODE = shutil.which("node") or "/Users/claw/.workbuddy/binaries/node/platforms/darwin-arm64/versions/22.23.4-6/bin/node"
EGO = shutil.which("ego-browser") or str(Path.home() / ".local/bin/ego-browser")
ENV = os.environ.copy()
# 去掉沙箱注入的 sitecustomize 代理（子进程脱离宿主会话后会导致读文件失败/404）
ENV.pop("PYTHONPATH", None)
ENV.pop("PYTHONSTARTUP", None)
ENV["PATH"] = os.pathsep.join([str(Path(NODE).parent), str(Path(EGO).parent), "/opt/homebrew/bin", ENV.get("PATH", "")])

# 游戏库：单一数据源在 webgames.py（内置网页游戏 + 用户添加的网址）
sys.path.insert(0, str(Path(__file__).resolve().parent))
from webgames import list_games  # noqa: E402

GAMES = list_games()


def port_open(port, host="127.0.0.1"):
    try:
        with socket.create_connection((host, port), timeout=0.3):
            return True
    except Exception:
        return False


def static_ok(timeout=1.5):
    """端口在线不等于服务健康：必须真的能取到页面。"""
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{STATIC_PORT}/lights.html", timeout=timeout) as r:
            return r.status == 200
    except Exception:
        return False


def _pids_on_port(port):
    try:
        out = subprocess.run(["lsof", "-ti", f"-iTCP:{port}", "-sTCP:LISTEN"],
                             capture_output=True, text=True).stdout
        return [int(x) for x in out.split() if x.isdigit()]
    except Exception:
        return []


def _reclaim_static_port():
    """端口被占但拿不到页面时，回收我们自己的 static_server。"""
    for pid in _pids_on_port(STATIC_PORT):
        try:
            cmd = subprocess.run(["lsof", "-a", "-p", str(pid), "-d", "cwd", "-Fn"],
                                 capture_output=True, text=True).stdout
        except Exception:
            cmd = ""
        if str(STATIC_ROOT) in cmd:
            try:
                os.kill(pid, 15)
                print(f"[engine] 回收无响应的游戏服务 pid={pid}", flush=True)
            except Exception:
                pass
    for _ in range(10):
        if not port_open(STATIC_PORT):
            return
        time.sleep(0.2)


def ensure_static_server():
    """确保 8899 有健康的静态服务器；没有就后台起一个多线程的。"""
    if static_ok():
        print("[engine] 本地游戏服务已就绪", flush=True)
        return True
    if port_open(STATIC_PORT):
        _reclaim_static_port()
    if not STATIC_ROOT.exists():
        print("[engine] 缺少本地游戏目录", flush=True)
        return False
    server_py = Path(__file__).resolve().parent / "static_server.py"
    if not server_py.exists():
        server_py = Path.home() / ".dsh" / "team-game" / "app" / "static_server.py"
    RUN_LOG.parent.mkdir(parents=True, exist_ok=True)
    lf = open(RUN_LOG, "ab")
    # -S：不加载 site 注入（部分沙箱环境的 sitecustomize 会拦截 open，
    # 导致 http.server 的 mimetypes 读取失败、页面变 404）。静态服务只用标准库。
    subprocess.Popen([PY, "-S", str(server_py), str(STATIC_PORT), str(STATIC_ROOT)],
                     cwd=str(STATIC_ROOT), stdout=lf, stderr=subprocess.STDOUT,
                     env=ENV, start_new_session=True)
    for _ in range(40):
        if static_ok(timeout=0.8):
            print("[engine] 本地游戏服务已启动", flush=True)
            return True
        time.sleep(0.25)
    print("[engine] 本地游戏服务启动失败", flush=True)
    return False


def play_v2(game, steps, mode, custom_url=None):
    url = custom_url or game["url"]
    if (not ego_driver.is_bundled(game["id"], url, mode) and
            url.startswith("http://127.0.0.1:8899/") and not ensure_static_server()):
        return 1
    print(f"[play] {game['name']} · Ego Lite · {steps} 步", flush=True)
    # SIGTERM from the stop button should still run the task-space cleanup.
    def stop_round(signum, frame):
        raise SystemExit(128 + signum)
    previous = signal.signal(signal.SIGTERM, stop_round)
    try:
        return ego_driver.run(game["id"], url, steps, mode, ENV)
    finally:
        signal.signal(signal.SIGTERM, previous)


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


def pick_next_game(v2_only=False):
    """内部轮转：每回合自动挑下一款，用户无需选择。只轮转内置网页游戏。

    v2_only=True 时排除 fps（3D 射击依赖 8909 推理服务，未启动会失败），
    只保留零依赖、可后台自动跑的 v2 网页游戏。后台自动玩默认走这条。
    """
    pool = [g for g in GAMES if not g.get("custom")]
    if v2_only:
        pool = [g for g in pool if g["id"] in ego_driver.LOCAL]
    idx, rounds = 0, 0
    if ROTATION.exists():
        try:
            state = json.loads(ROTATION.read_text(encoding="utf-8"))
            idx = int(state.get("index", 0))
            rounds = int(state.get("rounds", 0))
        except Exception:
            idx, rounds = 0, 0
    game = pool[idx % len(pool)]
    ROTATION.parent.mkdir(parents=True, exist_ok=True)
    ROTATION.write_text(json.dumps({"index": (idx + 1) % len(pool), "rounds": rounds + 1,
                                    "last": game["id"]}, ensure_ascii=False), encoding="utf-8")
    return game, rounds + 1


def play_adaptive(game, steps, goal, url=None):
    import web_agent
    try:
        if game["engine"] == "fps":
            raise ValueError("3D 射击请使用 Hybrid 引擎")
        if not 1 <= steps <= 100 or len(goal) > 240:
            raise ValueError("自主模式限 1-100 步，目标最多 240 字")
        return web_agent.run(dict(game, url=url or game["url"]), steps, goal.strip(), ENV)
    except (RuntimeError, OSError, ValueError, subprocess.TimeoutExpired) as exc:
        print(f"[error] {exc}", flush=True)
        return 1


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["list", "play", "serve", "auto"])
    ap.add_argument("game_id", nargs="?")
    ap.add_argument("--steps", type=int, default=None)
    ap.add_argument("--adaptive", action="store_true", help="使用视觉规划和动作反馈")
    ap.add_argument("--goal", default="", help="自主模式的游戏目标")
    ap.add_argument("--mode", default="team", choices=["team", "solo", "random"])
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--url", default=None, help="自定义游戏网址（game_id=url 时）")
    ap.add_argument("--v2-only", action="store_true", help="auto 轮转时只跑零依赖的 v2 网页游戏（排除需推理服务的 fps）")
    a = ap.parse_args()

    if a.action == "list":
        print(json.dumps(GAMES, ensure_ascii=False))
        return 0
    if a.action == "serve":
        return 0 if ensure_static_server() else 1

    if a.action == "auto":
        game, rounds = pick_next_game(v2_only=a.v2_only or a.adaptive)
        if a.adaptive:
            return play_adaptive(game, a.steps if a.steps is not None else 6, a.goal,
                                 a.url if a.action == "play" else None)
        steps = a.steps or game["steps"]
        print(f"[round] 第 {rounds} 回合", flush=True)
        if game["engine"] == "fps":
            return play_fps(game, steps, a.seed)
        return play_v2(game, steps, a.mode)

    if a.action == "play":
        # BackgroundGames supplies an isolated context even for a solo job.
        import game_context
        if (game_context.ENV in os.environ and a.game_id in ego_driver.LOCAL
                and not a.adaptive and not a.url):
            driver = Path(__file__).with_name('team_web.py')
            os.execv(sys.executable,[sys.executable,str(driver),a.game_id,
                                     '--roles','1','--steps',str(a.steps or 5)])
        game = next((g for g in GAMES if g["id"] == a.game_id), None)
        if not game and a.url:
            game = {"id": "custom", "name": "自定义网页", "icon": "🌐", "engine": "v2",
                    "steps": a.steps or 12, "url": a.url}
        if not game:
            print(f"[error] 未知游戏: {a.game_id}", flush=True)
            return 2
        if a.adaptive:
            return play_adaptive(game, a.steps if a.steps is not None else 6, a.goal,
                                 a.url if a.action == "play" else None)
        steps = a.steps or game["steps"]
        if game["engine"] == "v2":
            return play_v2(game, steps, a.mode, a.url or game.get("url"))
        elif game["engine"] == "fps":
            return play_fps(game, steps, a.seed)
    return 0


if __name__ == "__main__":
    sys.exit(main())
