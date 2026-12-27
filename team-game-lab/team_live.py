"""One Ego Lite owner. Camera and model work share the same pair of pages."""
import base64
import json
import math
import select
import sys
import tempfile
import threading
import time
from pathlib import Path

import florr_status
import game_context
import team_hunt
import team_plan
import team_runtime
import team_vision
import florr_actor


def picture(img, fmt):
    import cv2
    ok, buf = cv2.imencode(fmt, img, [cv2.IMWRITE_JPEG_QUALITY, 65] if fmt=='.jpg' else [])
    return base64.b64encode(buf).decode() if ok else ''


def telemetry(path, state):
    import cv2
    if state != 'playing':
        return {}
    img = cv2.imread(path)
    xp = cv2.inRange(img[106:116,90:227],(92,225,198),(130,255,247))
    width = int((xp>0).sum(axis=1).max())
    return dict(hud=picture(img[60:122,15:242],'.png'),
                scene=picture(cv2.resize(img,(256,158),interpolation=cv2.INTER_AREA),'.jpg'),
                xp=width)


class Cancelled(Exception):
    pass


class Live:
    def __init__(self, monitor, move, start, roster):
        self.roster = roster
        self.camera = monitor
        self.move = move
        self.start = start
        self.io = threading.Lock()
        self.cancel = threading.Event()
        self.thread = None
        self.phase = '只读监控'
        self.workers = {}
        self.reset()

    def reset(self):
        self.stats = {k:dict(attacks=0,moves=0,calls=0) for k in self.roster}
        self.context = game_context.GameContext('florr')
        self.baseline = {}
        self.feedback = {}
        self.receipts = {}
        self.pending = {}
        self.pointers = getattr(self,'pointers',{})
        # Retain the last acknowledged cursor on a short watcher reload.
        if not self.pointers:
            path=Path.home()/'.dsh/team-game/logs/actor-turns.jsonl'
            try:
                for line in reversed(path.read_text().splitlines()):
                    row=json.loads(line)
                    if time.time()-row['time']>1800:break
                    if row.get('game')!='florr':continue
                    for k,point in row.get('pointers',{}).items():
                        if k in self.roster:
                            self.pointers.setdefault(k,point)
                    for k,v in row.get('inputs',{}).items():
                        if k in self.roster and isinstance(v,dict) and 'cursor' in v:
                            self.pointers.setdefault(k,v['cursor'])
                    if len(self.pointers)==len(self.roster):break
            except (OSError,ValueError,TypeError,KeyError):
                pass
        self.plans = 0
        self.guide = {}
        self.guide_sent = False
        self.choice = 0
        self.strategy = None
        self.started = None

    def running(self):
        return self.thread is not None and self.thread.is_alive()

    def guard(self):
        if self.cancel.is_set():
            raise Cancelled()

    def read(self):
        with self.io:
            paths = self.camera.read()
            states = dict(self.camera.states)
            players = {k:dict(self.stats[k], **telemetry(paths[k], states[k])) for k in self.roster}
            for k,player in players.items():
                self.stats[k]['xp'] = player.get('xp')
                if k in self.feedback:
                    player['dialog'] = self.feedback[k]
                if player.get('xp') is not None:
                    player['delta'] = player['xp']-self.baseline.setdefault(k,player['xp'])
                else:
                    self.baseline.pop(k,None)
            views = team_hunt.match(paths) if len(paths)==2 and all(v=='playing' for v in states.values()) else None
            distance = round(math.hypot(*views['A']['delta'])) if views else None
        return dict(roles=len(self.roster),states=states,updated=int(time.time()),players=players,distance=distance,
                    hunting=self.running(),phase=self.phase,workers=self.workers,plans=self.plans,
                    strategy=self.strategy,started=self.started,
                    choice=self.choice,guide=self.guide.get('source') if self.guide_sent else None)

    def begin(self):
        if self.running():
            return
        self.reset()
        self.cancel.clear()
        self.started = int(time.time())
        self.phase = '正在分配两个 Lumine2 进程'
        self.thread = threading.Thread(target=self.play,daemon=True)
        self.thread.start()

    def play(self):
        try:
            self.phase = '读取 Florr 训练场攻略'
            self.guide = team_plan.training_guide()
            self.guard()
            with tempfile.TemporaryDirectory() as folder, team_runtime.session(self.roster) as workers:
                self.workers = workers
                def capture(prefix="check"):
                    with self.io:
                        self.guard()
                        frames = self.camera.read()
                        # Keep inference files immutable while the UI takes newer pictures.
                        copies = {}
                        for k,path in frames.items():
                            dest = Path(folder)/(prefix+k+'.png')
                            dest.write_bytes(Path(path).read_bytes())
                            copies[k] = str(dest)
                        return copies

                def move(actions,sizes):
                    with self.io:
                        self.guard()
                        return self.move(actions,sizes)

                while not self.cancel.is_set():
                    self.phase = 'Qwen 读取各角色画面与提示'
                    frames = capture('plan')
                    try:
                        plan = team_plan.live_decision(frames,self.guide,self.context.payload())
                    except (ValueError,KeyError,TypeError,OSError) as exc:
                        self.phase='规划未完成，等待新画面 · '+type(exc).__name__
                        team_vision.log(dict(game='florr',error=self.phase))
                        self.cancel.wait(4)
                        continue
                    self.guard()
                    self.plans += 1
                    self.guide_sent = bool(self.guide)
                    self.choice = plan['guide']
                    report = florr_actor.turn(self,frames,plan,capture,move)
                    self.context.remember(report)
                    self.cancel.wait(.5)
        except Cancelled:
            pass
        except florr_status.Stopped as exc:
            self.phase = str(exc)
        except Exception as exc:
            self.phase = '挂机停止 · '+str(exc)[:100]
        finally:
            self.workers = {}
            if self.cancel.is_set():
                self.phase = '挂机已停止，继续监控'

    def run(self):
        try:
            while True:
                print(json.dumps(self.read()),flush=True)
                if select.select([sys.stdin],[],[],2)[0]:
                    command = sys.stdin.readline()
                    if not command:
                        break
                    if command.strip()=='hunt':
                        self.begin()
                    elif command.strip()=='pause':
                        self.phase = '正在停止挂机'
                        self.cancel.set()
        finally:
            self.cancel.set()
            if self.thread:
                self.thread.join(3)
