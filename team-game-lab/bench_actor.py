"""Paired Ego Lite smoke test. Only the test pages' random seed is fixed."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import uuid

import ego_driver as ego
import models
import team_runtime
import team_vision
import team_web as web


def guard():
    pressure = subprocess.check_output(
        ["sysctl", "-n", "kern.memorystatus_vm_pressure_level"], text=True
    )
    if int(pressure) != 1 or shutil.disk_usage(".").free < 45 * 2**30:
        raise RuntimeError("Resource limit")


def play(root, game, steps, seed, strength, port):
    name = "Compare-" + uuid.uuid4().hex
    folder = (root / game).resolve()
    folder.mkdir(parents=True, exist_ok=False)
    with tempfile.TemporaryDirectory() as tmp:
        original = ego.ASSETS
        bundle = Path(tmp) / "games-local"
        bundle.mkdir()
        html = (original / "games-local" / (game + ".html")).read_text()
        rng = (
            "<script>{let s="
            + str(seed)
            + ";Math.random=()=>((s=(Math.imul(s,1664525)+1013904223)>>>0)/4294967296);}</script>"
        )
        (bundle / (game + ".html")).write_text(
            html.replace("<script>", rng + "<script>", 1)
        )
        ego.ASSETS = Path(tmp)
        try:
            with ego.local_page(game) as url, (folder / "results.jsonl").open(
                "x"
            ) as output:
                data = dict(
                    game=game,
                    spaces={"A": name},
                    url=url,
                    start=True,
                    cursors={},
                    commands={},
                    frames={"A": str(folder / "0.png")},
                    module=(original / "local.mjs").as_uri(),
                )
                state = web.turn(data)["A"]
                for i in range(steps):
                    if state["done"]:
                        break
                    guard()
                    prev = dict(sent=state["sent"])
                    if "A" in data["cursors"]:
                        x, y = data["cursors"]["A"]
                        prev.update(
                            dx=state["cursor"][0] - x, dy=state["cursor"][1] - y
                        )
                    goal = web.GOALS[game]
                    t = time.monotonic()
                    if strength == "owned":
                        response = web.actor_step(
                            "A",
                            data["frames"]["A"],
                            dict(task="play", text=goal),
                            state,
                            prev,
                            goal,
                            True,
                        )
                    elif strength is not None:
                        request = json.dumps(
                            dict(cursor=state["cursor"], goal=goal, strength=strength)
                        )
                        response = models.decide_mlx(
                            [data["frames"]["A"]],
                            request,
                            mode="VisualMemory",
                            endpoint=f"http://127.0.0.1:{port}/act",
                            timeout=60,
                        )
                    else:
                        response = team_vision.predict(
                            "A",
                            data["frames"]["A"],
                            dict(task="play", text=goal),
                            pointer=state["cursor"],
                            size=state["size"],
                            previous=prev,
                            controls=goal,
                        )
                    sec = round(time.monotonic() - t, 2)
                    cmd = web.command(game, response)
                    data.update(
                        start=False,
                        cursors={"A": state["cursor"]},
                        commands={"A": cmd},
                        frames={"A": str(folder / f"{i+1}.png")},
                    )
                    post = web.turn(data)["A"]
                    row = dict(
                        game=game,
                        seed=seed,
                        i=i,
                        sec=sec,
                        before=state,
                        after=post,
                        command=cmd,
                        raw=response.get("raw"),
                        valid=team_vision.packet(response.get("action")) is not None,
                        diagnostics=response.get("diagnostics"),
                    )
                    print(json.dumps(row), file=output, flush=True)
                    print(
                        game,
                        i,
                        sec,
                        cmd,
                        state["score"],
                        post["score"],
                        post["done"],
                        flush=True,
                    )
                    state = post
        finally:
            ego.ASSETS = original
            ego.finish(name, os.environ)


if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("root", type=Path)
    cli.add_argument("--steps", default=2, type=int)
    cli.add_argument("--seed", default=8347, type=int)
    mode = cli.add_mutually_exclusive_group()
    mode.add_argument("--strength", type=float)
    mode.add_argument(
        "--memory",
        type=Path,
        help="Start an owned worker with this demonstration directory",
    )
    cli.add_argument("--port", type=int, default=8939)
    args = cli.parse_args()
    if args.memory:
        guard()
        with team_runtime.session("A", memory=args.memory.resolve()):
            for game in sorted(ego.LOCAL):
                play(args.root, game, args.steps, args.seed, "owned", args.port)
    else:
        for game in sorted(ego.LOCAL):
            play(args.root, game, args.steps, args.seed, args.strength, args.port)
