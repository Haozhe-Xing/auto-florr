"""One Ego Lite task per game. The browser runs JS outside the caller's cwd."""
from contextlib import contextmanager, nullcontext
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import threading
import os
from pathlib import Path
import shutil
import subprocess
import uuid

ASSETS = Path(__file__).resolve().parent / "ego"
EGO = shutil.which("ego-browser") or str(Path.home() / ".local/bin/ego-browser")
LOCAL = {"lights", "mine", "target", "runner", "coord", "dock"}
PREFIX = "WEB_RESULT "


def available():
    return os.path.isfile(EGO) and os.access(EGO, os.X_OK)


def is_bundled(game, url, mode):
    return (game in LOCAL and url == f"http://127.0.0.1:8899/{game}.html"
            and mode == "team")


class QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, fmt, *args):
        pass


@contextmanager
def local_page(game):
    """Serve this bundle on a free loopback port. Older 8899 servers may lack new games."""
    if game not in LOCAL:
        raise ValueError("Unknown bundled game")
    handler = partial(QuietHandler, directory=str(ASSETS / "games-local"))
    with ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        worker = threading.Thread(target=server.serve_forever, args=(0.1,), daemon=True)
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/{game}.html"
        finally:
            server.shutdown()
            worker.join()


def script(game, url, steps, mode, space, local=False):
    config = {"name": game, "url": url, "steps": steps, "mode": mode,
              "root": str(Path.home() / ".dsh/team-game/v2"), "maxMs": 300000}
    module = ASSETS / ("local.mjs" if local else "run.mjs")
    return f"""
const task = await createTaskSpace({json.dumps(space)});
const page = task.page('p1');
const engine = await import({json.dumps(module.as_uri())});
const result = await engine.play(page, {json.dumps(config)});
console.log('WEB_RESULT ' + JSON.stringify(result));
"""


def run(game, url, steps, mode, env):
    if not available():
        print("[error] 未找到 Ego Lite，请安装 ego-browser 或检查 PATH")
        return 2
    space = "AutoPlay-" + uuid.uuid4().hex
    local = is_bundled(game, url, mode)
    try:
        with local_page(game) if local else nullcontext(url) as target:
            source = script(game, target, steps, mode, space, local)
            proc = subprocess.run([EGO, "nodejs"], input=source, text=True,
                                  capture_output=True, timeout=330, env=env)
        # Ego Lite 0.6.5 writes console.log to stderr, including successful results.
        lines = (proc.stdout + "\n" + proc.stderr).splitlines()
        result = next((line for line in lines if line.startswith(PREFIX)), "")
        if proc.returncode or not result:
            reason = next((line for line in lines if "Error" in line), "未收到回合结果")
            print("[error] Ego Lite · " + reason.replace(url, "游戏页面")[:240])
            return proc.returncode or 1
        summary = json.loads(result[len(PREFIX):])
        print(result, flush=True)
        if summary.get("errCount") and summary.get("fallbackRate") == 1:
            print("[error] 模型未返回有效操作，请检查网页模型网关")
            return 1
        return 0
    except (OSError, subprocess.TimeoutExpired, ValueError) as exc:
        print(f"[error] Ego Lite 执行失败 · {type(exc).__name__}")
        return 1
    finally:
        finish(space, env)


def finish(space, env):
    # A separate round releases only our own pages, never a user-owned space.
    cleanup = f"""
const name = {json.dumps(space)};
const entry = (await listTaskSpaces()).find(s => s.name === name);
if (entry?.ownership === "agent") {{
  const task = await useTaskSpace(name);
  await task.finish({{keep: []}});
}}
"""
    try:
        closed = subprocess.run([EGO, "nodejs"], input=cleanup, text=True,
                                capture_output=True, timeout=12, env=env)
        if closed.returncode:
            print("[warn] Ego Lite 未能确认页面已关闭")
    except (OSError, subprocess.TimeoutExpired):
        print("[warn] Ego Lite 清理超时或不可用")
