"""Independent, bounded Ego Lite rounds. No desktop input or shared rotation file."""
import json
import os
import signal
import subprocess
import threading
import time
import uuid
from pathlib import Path

import ego_driver
import florr_status
from webgames import BUILTIN

GAMES = {g["id"]: g for g in BUILTIN if g["id"] in ego_driver.LOCAL}
LIMIT = 3
TERMINAL = {"failed", "stopped"}


class BackgroundGames:
    def __init__(self, python, script, cwd, env, delay=4):
        self.command = [str(python), str(script), "play"]
        self.cwd, self.env, self.delay = cwd, env, delay
        self.lock = threading.Condition()
        self.jobs = {}
        self.closed = False

    def snapshot(self):
        with self.lock:
            jobs = [{k: v for k, v in j.items() if not k.startswith("_")}
                    for j in self.jobs.values()]
            return dict(limit=LIMIT, jobs=jobs, florr=florr_status.snapshot(), games=[
                dict(id=k, name=g["name"], steps=g["steps"]) for k, g in GAMES.items()])

    def control(self, data):
        if not isinstance(data, dict):
            return dict(ok=False, error="请求格式无效")
        action, key = data.get("action"), data.get("game")
        with self.lock:
            if self.closed:
                return dict(ok=False, error="正在退出")
            if action == "stopAll":
                for j in self.jobs.values():
                    self._stop(j)
                return dict(ok=True)
            if not isinstance(key, str) or key not in GAMES:
                return dict(ok=False, error="并行任务仅支持内置网页游戏")
            j = self.jobs.get(key)
            if action == "start":
                if j and j["state"] not in TERMINAL:
                    return dict(ok=False, error="该游戏已在队列中")
                if sum(x["state"] not in TERMINAL for x in self.jobs.values()) >= LIMIT:
                    return dict(ok=False, error=f"最多同时挂 {LIMIT} 款，请先停止一款")
                if not ego_driver.available():
                    return dict(ok=False, error="找不到 Ego Lite")
                roles = data.get("roles", 1)
                if type(roles) is not int or not 1 <= roles <= 6:
                    return dict(ok=False, error="角色数应为 1–6")
                steps = data.get("steps", GAMES[key]["steps"] if roles == 1 else 5)
                if type(steps) is not int or not 1 <= steps <= 100:
                    return dict(ok=False, error="步数需为 1–100 的整数")
                j = dict(game=key, roles=roles, id=uuid.uuid4().hex, name=GAMES[key]["name"],
                         state="waiting", rounds=0, steps=steps, inputs=0, result=None,
                         started=time.time(), error="", _proc=None, _pause=False)
                j["_thread"] = threading.Thread(target=self._loop, args=(j,), daemon=True)
                self.jobs[key] = j
                j["_thread"].start()
                return dict(ok=True, id=j["id"])
            if not j or j["id"] != data.get("id"):
                return dict(ok=False, error="任务已变更，请刷新")
            if action == "stop":
                self._stop(j)
            elif action == "dismiss" and j["state"] in TERMINAL:
                del self.jobs[key]
            elif action in ("pause", "resume") and j["state"] not in TERMINAL | {"stopping"}:
                j["_pause"] = action == "pause"
                if j["_proc"] is not None:
                    j["state"] = "pausing" if j["_pause"] else "running"
                else:
                    j["state"] = "paused" if j["_pause"] else "waiting"
                self.lock.notify_all()
            else:
                return dict(ok=False, error="当前状态不可操作")
            return dict(ok=True)

    def _stop(self, job):
        if job["state"] in TERMINAL | {"stopping"}:
            return
        job["state"] = "stopping"
        proc = job["_proc"]
        if proc is not None and proc.poll() is None:
            # Let autoplay.py finish its own browser space before forcing exit.
            proc.terminate()
            timer = threading.Timer(16, self._kill, args=(proc,))
            timer.daemon = True
            timer.start()
        self.lock.notify_all()

    @staticmethod
    def _kill(proc):
        if proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass

    def _loop(self, j):
        cmd = self.command + [j["game"], "--steps", str(j["steps"])]
        if j["roles"] > 1:
            cmd = [self.command[0], str(Path(self.command[1]).with_name('team_web.py')), j['game'],
                   '--roles', str(j['roles']), '--steps', str(j['steps'])]
        try:
            while True:
                with self.lock:
                    self.lock.wait_for(lambda: not j["_pause"] or j["state"] == "stopping")
                    if j["state"] == "stopping":
                        break
                    proc = subprocess.Popen(cmd, cwd=self.cwd, env=self.env,
                        start_new_session=True, stdout=subprocess.PIPE,
                        stderr=subprocess.STDOUT, text=True)
                    j.update(_proc=proc, state="running")
                output, _ = proc.communicate()
                with self.lock:
                    j["_proc"] = None
                    if j["state"] == "stopping":
                        break
                    result = next((line[len(ego_driver.PREFIX):] for line in output.splitlines()
                                   if line.startswith(ego_driver.PREFIX)), "")
                    if proc.returncode or not result:
                        j["error"] = next((s[:140] for s in output.splitlines()
                                           if s.startswith("[error]")), "未收到本局结果")
                        break
                    score = json.loads(result)
                    if not isinstance(score, dict) or score.get("game") != j["game"]:
                        raise ValueError("回合结果不匹配")
                    j["inputs"] += int(score.get("inputs", 0))
                    j.update(rounds=j["rounds"] + 1, result=score,
                             state="paused" if j["_pause"] else "waiting")
                    self.lock.wait_for(lambda: j["_pause"] or j["state"] == "stopping", self.delay)
        except (OSError, ValueError, TypeError, subprocess.SubprocessError) as exc:
            j["error"] = str(exc)[:140]
        finally:
            with self.lock:
                j.update(_proc=None, state="stopped" if j["state"] == "stopping" else "failed")
                self.lock.notify_all()

    def shutdown(self):
        with self.lock:
            self.closed = True
            threads = []
            for j in self.jobs.values():
                self._stop(j)
                threads.append(j["_thread"])
        deadline = time.monotonic() + 18
        for thread in threads:
            thread.join(max(0, deadline - time.monotonic()))
