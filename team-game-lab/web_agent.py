"""Drive a single isolated Ego Lite tab through the shared game loop."""
import json
import re
import signal
import subprocess
import tempfile
import uuid
import time
from contextlib import nullcontext
from pathlib import Path
from urllib.parse import urlsplit

import ego_driver as ego
import models
from adaptive_loop import AdaptiveLoop

DEFAULT_GOAL = "观察规则，完成当前关卡或提高得分。"
END = re.compile(r'game over|all clear|you win|you lose|time up|游戏结束|全部.{0,10}完成|踩到雷了|挑战成功', re.I)


def grounded_action(control):
    """Translate only the planner's small input vocabulary, never code or selectors."""
    fields = control.split()
    if not fields:
        raise ValueError("缺少操作")
    kind, *args = fields
    if kind == "native" and not args:
        return None
    if kind == "key" and 1 <= len(args) <= 4 and all(
        re.fullmatch(r"Arrow(?:Up|Down|Left|Right)|Space|Enter|[a-zA-Z0-9]", key) for key in args
    ):
        return {"keys_33ms": [[k] for k in args], "sequence": True}
    if kind in ("click", "drag") and len(args) == (2 if kind == "click" else 4):
        if all(re.fullmatch("[0-9]{1,3}", x) and 0 < int(x) < 1000 for x in args):
            points = list(map(int, args))
            return {"point":points[:2], "end":points[2:] or None}
    raise ValueError("规划操作格式无效或超出页面范围")


def browser_step(space, request, env):
    create = "createTaskSpace" if request.get("url") else "useTaskSpace"
    source = f"""
const task = await {create}({json.dumps(space)});
const engine = await import({json.dumps((ego.ASSETS / 'adaptive.mjs').as_uri())});
const data = await engine.perform(task.page('p1'), {json.dumps(request)});
console.log('OBS ' + JSON.stringify(data));
"""
    p = subprocess.run([ego.EGO, "nodejs"], input=source, capture_output=True,
                       text=True, env=env, timeout=65)
    lines = (p.stdout + "\n" + p.stderr).splitlines()
    obs = next((line[4:] for line in lines if line.startswith("OBS ")), "")
    if p.returncode or not obs:
        error = next((line for line in lines if "Error:" in line), "未收到页面状态")
        raise RuntimeError(error.split("http",1)[0][:160])
    return json.loads(obs)


def play(game, url, steps, goal, space, env, folder):
    parts = urlsplit(url)
    if parts.scheme not in ("http", "https") or not parts.hostname or parts.username is not None:
        raise ValueError("自主模式只支持 HTTP(S) 游戏页面")
    host = parts.hostname.encode("idna").decode()
    port = parts.port
    origin = parts.scheme + "://" + (f"[{host}]" if ":" in host else host)
    if port is not None and port != {"http": 80, "https": 443}[parts.scheme]:
        origin += f":{port}"
    model = {"id":"mlx:lumine2", "kind":"mlx", "name":"Lumine2"}
    loop = AdaptiveLoop(game, model, goal or DEFAULT_GOAL, "web", game["id"])
    if not loop.planner.enabled:
        raise RuntimeError("自主模式需要启用 Qwen 规划器")
    rows = []
    frame = folder / "0.png"
    state = browser_step(space, dict(url=url, origin=origin, frame=str(frame)), env)
    initial = state["hud"]
    stopped = "steps"
    for i in range(steps):
        obs = dict(state, controls="方向键、字母、数字、空格、Enter、相对移动、左键。points 为可见区域名称及千分制 x,y,宽,高。")
        decision = loop.observe(frame, obs, rows)
        if not decision.version or loop.planner.retry > time.monotonic():
            raise RuntimeError("未获得 Qwen 计划，请检查 describe-image 配置及模型服务")
        control = loop.planner.control
        if control == "done":
            stopped = "规划器判断已结束"
            break
        # Give the planner a chance to recover before cutting off a repeated no-op.
        if (control != "native" and len(rows) >= 2 and
                all(r["frameId"] == decision.frame_id and r["control"] == control for r in rows[-2:])):
            stopped = "重复操作后画面未变"
            break
        action = grounded_action(control)
        native = action is None
        result = {}
        if native:
            result = models.decide(model, decision.frames, decision.instruction, decision.history,
                                   mode="Instant", temperature=0.3)
            action = result.get("action") or {}
        print("[执行器] " + ("Lumine2" if native else "Qwen · " + control), flush=True)
        next_frame = folder / f"{i+1}.png"
        after = browser_step(space, dict(origin=origin, frame=str(next_frame),
            cursor=state["cursor"], action=action), env)
        sent = after["applied"]
        row = dict(decision.metadata(), shot=str(frame), modelKeys=sent, mouse=action.get("mouse"),
                   commands=[{"applied":sent}] if sent else [], ignored=after["ignored"],
                   native=native, control=control, parseOk=bool(action), raw=result.get("raw"))
        rows.append(row)
        frame, state = next_frame, after
        print(f"[自主] {i+1}/{steps} · v{decision.version} · 输入 {sent} · {' '.join(state['hud'].split())[:58]}",flush=True)
        match = END.search(state["hud"])
        if match:
            stopped = match.group()
            break
    metric = re.search(r'\b(SCORE|HITS|SAFE|DIST|LIT|POINTS)\s*:?\s*(\d+)',state["hud"],re.I)
    return dict(game=game["id"], channel="adaptive", steps=len(rows), stopped=stopped,
                inputs=sum(len(r["modelKeys"]) for r in rows), versions=loop.planner.version,
                nativeSteps=sum(r["native"] for r in rows), score=int(metric[2]) if metric else None,scoreLabel=metric[1] if metric else "得分",
                hudChanged=initial != state["hud"])


def run(game, steps, goal, env):
    if not ego.available():
        raise RuntimeError("未安装 Ego Lite")
    url = game["url"]
    local = ego.is_bundled(game["id"], url, "team")
    space = "AutoPlay-" + uuid.uuid4().hex
    def stop(signum, frame):
        raise SystemExit(128 + signum)
    previous = signal.signal(signal.SIGTERM, stop)
    try:
        with tempfile.TemporaryDirectory(prefix="ap-agent-") as folder:
            with ego.local_page(game["id"]) if local else nullcontext(url) as target:
                summary = play(game, target, steps, goal, space, env, Path(folder))
                print(ego.PREFIX + json.dumps(summary,ensure_ascii=False),flush=True)
                return 0
    finally:
        signal.signal(signal.SIGTERM,previous)
        ego.finish(space, env)
