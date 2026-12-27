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
import game_context
from compact_act_server import resource_issue
from webgames import BUILTIN

GAMES = {g["id"]: g for g in BUILTIN if g["id"] in ego_driver.LOCAL}
GAMES = {'minecraft':dict(name='Minecraft',steps=3), **GAMES}
LIMIT = 3
TERMINAL = {"failed", "stopped"}


class BackgroundGames:
    def __init__(self, python, script, cwd, env, delay=4):
        self.command = [str(python), str(script), "play"]
        self.cwd, self.env, self.delay = cwd, env, delay
        self.lock = threading.Condition()
        self.jobs = {}
        self.mc_port = 25565
        self.closed = False
        self.watcher = self.latest = self.watch_thread = None
        self.watch_error = ''
        self.stopping = False
        self.watch_roles = 2

    def _monitor(self):
        worker = self.watcher
        if worker is None:
            return
        try:
            for line in worker.stdout:
                update = json.loads(line)
                with self.lock:
                    if update.get('error'):
                        self.watch_error = update['error']
                    else:
                        self.latest = update
            worker.wait()
        except (ValueError, OSError) as exc:
            with self.lock:
                self.watch_error = str(exc)[:120]
        finally:
            worker.stdout.close()
            with self.lock:
                if not worker.stdin.closed:
                    worker.stdin.close()
                if not self.stopping and not self.watch_error:
                    self.watch_error = '监控进程退出，请检查 Ego Lite 和 OpenCV'
                self.watcher = None
                self.stopping = False

    def _start_watch(self,roles=2):
        if self.watcher:
            return dict(ok=False,error='已有监控任务')
        python = Path.home()/'modelscope-env/bin/python'
        script = Path(self.command[1]).with_name('team_ego.py')
        if not python.exists() or not script.exists() or not ego_driver.available():
            return dict(ok=False,error='未找到监控脚本、OpenCV 环境或 Ego Lite')
        try:
            self.watcher = subprocess.Popen([str(python),str(script),'--watch','--roles',str(roles)],
                cwd=self.cwd,env=self.env,stdin=subprocess.PIPE,stdout=subprocess.PIPE,
                text=True,start_new_session=True)
        except OSError as exc:
            return dict(ok=False,error=str(exc)[:120])
        self.watch_roles = roles
        self.latest = None
        self.watch_error = ''
        self.watch_thread = threading.Thread(target=self._monitor,daemon=True)
        self.watch_thread.start()
        return dict(ok=True)

    def _stop_watch(self):
        if self.watcher and not self.stopping:
            self.stopping = True
            self.watcher.stdin.close()

    def _florr(self):
        data = self.latest
        if not self.watcher:
            saved = florr_status.snapshot()
            if saved and (not data or saved['updated'] > data['updated']):
                data = saved
        info = dict(data or dict(states={},updated=0))
        if self.watch_error:
            mode, msg = 'error', self.watch_error
        elif self.stopping:
            mode, msg = 'stopping', '正在交还两个游戏页面'
        elif not self.watcher:
            mode, msg = 'off', info.get('message','监控已停止')
        elif not data:
            mode, msg = 'starting', '正在连接 Florr 各角色页面'
        elif time.time()-data['updated'] > 15:
            mode, msg = 'stale', '超过 15 秒未收到新画面'
        else:
            mode, msg = 'live', info.get('phase','只读监控')
        if mode in ('off','error'):
            info.update(hunting=False,workers={},players={})
        return dict(info, mode=mode, roles=self.watch_roles, message=msg)

    def snapshot(self):
        with self.lock:
            jobs = [{k: v for k, v in j.items() if not k.startswith("_")}
                    for j in self.jobs.values()]
            return dict(limit=LIMIT, jobs=jobs, florr=self._florr(), games=[
                dict(id=k, name=g["name"], steps=g["steps"]) for k, g in GAMES.items()])

    def control(self, data):
        if not isinstance(data, dict):
            return dict(ok=False, error="请求格式无效")
        action, key = data.get("action"), data.get("game")
        with self.lock:
            if self.closed:
                return dict(ok=False, error="正在退出")
            roles = data.get('roles',self.watch_roles)
            if action in ('watchFlorr','huntFlorr'):
                if type(roles)!=int or not 2<=roles<=6:
                    return dict(ok=False,error='Florr 需要 2–6 个角色')
                if self.watcher and roles!=self.watch_roles:
                    return dict(ok=False,error='更改角色数前请停止当前监控')
            if action in ('huntFlorr','pauseFlorr'):
                if self.stopping:
                    return dict(ok=False,error='正在交还游戏页面')
                if not self.watcher:
                    if action=='pauseFlorr':
                        return dict(ok=True)
                    result = self._start_watch(roles)
                    if not result['ok']:
                        return result
                try:
                    self.watcher.stdin.write('hunt\n' if action=='huntFlorr' else 'pause\n')
                    self.watcher.stdin.flush()
                except (OSError,ValueError):
                    return dict(ok=False,error='监控连接已中断')
                return dict(ok=True)
            if action == 'watchFlorr':
                return self._start_watch(roles)
            if action in ('unwatchFlorr','stopAll'):
                self._stop_watch()
                if action == 'unwatchFlorr':
                    return dict(ok=True)
            if action == "stopAll":
                for j in self.jobs.values():
                    self._stop(j)
                return dict(ok=True)
            if not isinstance(key, str) or key not in GAMES:
                return dict(ok=False, error="未支持的并行游戏")
            j = self.jobs.get(key)
            if action == "start":
                if j and j["state"] not in TERMINAL:
                    return dict(ok=False, error="该游戏已在队列中")
                if sum(x["state"] not in TERMINAL for x in self.jobs.values()) >= LIMIT:
                    return dict(ok=False, error=f"最多同时挂 {LIMIT} 款，请先停止一款")
                if key!="minecraft" and not ego_driver.available():
                    return dict(ok=False, error="找不到 Ego Lite")
                roles = data.get("roles", 1)
                if type(roles) is not int or not 1 <= roles <= 6:
                    return dict(ok=False, error="角色数应为 1–6")
                steps = data.get("steps", GAMES[key]["steps"] if roles == 1 or key=="minecraft" else 5)
                if type(steps) is not int or not 1 <= steps <= 100:
                    return dict(ok=False, error="步数需为 1–100 的整数")
                j = dict(game=key, roles=roles, id=uuid.uuid4().hex, name=GAMES[key]["name"],
                         state="waiting", rounds=0, steps=steps, inputs=0, result=None,
                         started=time.time(), error="", _proc=None, _pause=False)
                j["_context"] = game_context.GameContext(key)
                j["_port"] = self.mc_port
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

    def minecraft_active(self):
        with self.lock:
            return self.jobs.get('minecraft',{}).get('state','stopped') not in TERMINAL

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

    def _resource_wait(self,j,reason):
        j.update(state='paused' if j['_pause'] else 'resource',error=reason+' · 10 秒后复查')
        self.lock.wait_for(lambda: j['_pause'] or j['state']=='stopping',10)

    def _loop(self, j):
        cmd = self.command + [j["game"], "--steps", str(j["steps"])]
        if j['game']=='minecraft':
            cmd = [self.command[0],str(Path(self.command[1]).with_name('team_mc.py')),
                   '--roles',str(j['roles']),'--steps',str(j['steps']),'--port',str(j['_port'])]
        elif j["roles"] > 1:
            cmd = [self.command[0], str(Path(self.command[1]).with_name('team_web.py')), j['game'],
                   '--roles', str(j['roles']), '--steps', str(j['steps'])]
        try:
            while True:
                reason=resource_issue()
                with self.lock:
                    self.lock.wait_for(lambda: not j["_pause"] or j["state"] == "stopping")
                    if j["state"] == "stopping":
                        break
                    if reason:
                        self._resource_wait(j,reason)
                        continue
                    j['error']=''
                    proc = subprocess.Popen(cmd, cwd=self.cwd, env=j["_context"].environment(self.env),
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
                        blocked=next((s for s in output.splitlines() if s.startswith('[error] 资源等待 · ')),None)
                        if blocked:
                            self._resource_wait(j,blocked[8:][:120])
                            continue
                        j["error"] = next((s[:140] for s in output.splitlines()
                                           if s.startswith("[error]")), "未收到本局结果")
                        break
                    score = json.loads(result)
                    if not isinstance(score, dict) or score.get("game") != j["game"]:
                        raise ValueError("回合结果不匹配")
                    j["_context"].remember(score)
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
            self._stop_watch()
            threads = [self.watch_thread] if self.watch_thread else []
            for j in self.jobs.values():
                self._stop(j)
                threads.append(j["_thread"])
        deadline = time.monotonic() + 18
        for thread in threads:
            thread.join(max(0, deadline - time.monotonic()))
