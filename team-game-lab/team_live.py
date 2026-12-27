"""One Ego Lite owner. Camera and model work share the same pair of pages."""
import base64
from concurrent.futures import ThreadPoolExecutor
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


def experience_width(img):
    """Locate the fill edge, including dimmed fills, ignoring the level text."""
    import cv2
    import numpy as np
    hsv=cv2.cvtColor(img[106:116,90:227],cv2.COLOR_BGR2HSV)
    mask=cv2.inRange(hsv,(30,85,140),(49,190,255))
    filled=np.flatnonzero((mask>0).sum(axis=0)>=3)
    return int(filled[-1]+1) if len(filled) else 0


def telemetry(path, state):
    import cv2
    if state != 'playing':
        return {}
    img = cv2.imread(path)
    width = experience_width(img)
    return dict(hud=picture(img[60:122,15:242],'.png'),
                scene=picture(cv2.resize(img,(256,158),interpolation=cv2.INTER_AREA),'.jpg'),
                xp=width)


def can_continue(plan,frames):
    """Only an uninterrupted gameplay objective can span two planning frames."""
    return bool(plan and frames and set(plan['roles'])==set(frames) and
                all(plan['roles'][k]['task']=='play' and
                    florr_status.classify(path)=='playing' for k,path in frames.items()))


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
        self.resource_wait = ''
        self.basis = ''
        self.deep = False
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
            players = {k:dict({key:val for key,val in self.stats[k].items() if not key.startswith("_")}, **telemetry(paths[k], states[k])) for k in self.roster}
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
                    resourceWait=self.resource_wait,basis=self.basis,deep=self.deep,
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
        while not self.cancel.is_set():
            try:
                team_runtime.check_memory()
                self.resource_wait=''
                self._play_session()
                return
            except team_runtime.ResourceBusy as exc:
                self.resource_wait=str(exc)
                self.phase=str(exc)+' · 10 秒后复查'
                self.pending.clear()
                self.receipts.clear()
                for stats in self.stats.values():
                    stats.pop('_scene',None)
                self.cancel.wait(10)
        self.resource_wait=''
        self.phase='挂机已停止，继续监控'

    def _play_session(self):
        try:
            self.phase = '读取 Florr 训练场攻略'
            reader = team_plan.qwen.BackgroundGuide(team_plan.live_guide)
            self.guard()
            with tempfile.TemporaryDirectory() as folder, team_runtime.session(self.roster,compact=True) as workers:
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

                plan = None
                while not self.cancel.is_set():
                    team_runtime.check_memory()
                    self.phase = 'Qwen 读取各角色画面与提示'
                    latest = reader.read('florr',ttl=180 if self.guide else 45)
                    if latest and latest!=self.guide:
                        self.guide=latest
                        team_vision.log(dict(game='florr',sources=latest['source'],hits=len(latest['notes'])))
                    frames = capture('plan')
                    # One planner per game. Keep each local actor working on fresh
                    # observations while the next strategy is in flight.
                    try:
                        with ThreadPoolExecutor(max_workers=1) as planner:
                            pending = planner.submit(team_plan.live_decision,frames,
                                                     self.guide,self.context.payload())
                            started = time.monotonic()
                            # Run each field objective once, during the next visual scan.
                            # The actor checks every slot against current and pre-input frames.
                            if plan is not None:
                                current = capture('actor')
                                report = florr_actor.turn(self,current,plan,capture,move)
                                self.context.remember(report)
                                self.guard()
                                plan = None
                            plan = pending.result()
                    except (ValueError,KeyError,TypeError,OSError) as exc:
                        plan = None
                        self.phase='规划未完成，等待新画面 · '+type(exc).__name__
                        team_vision.log(dict(game='florr',error=self.phase))
                        self.cancel.wait(1.5)
                        continue
                    self.guard()
                    self.plans += 1
                    team_vision.log(dict(game='florr',plannerSeconds=round(time.monotonic()-started,2),
                                         guideChoice=plan['guide'],basis=plan.get('basis'),deep=plan.get('deep'),brief=plan['brief'][:120]))
                    self.guide_sent = bool(self.guide)
                    self.choice = plan['guide']
                    self.deep = plan.get('deep',False)
                    self.basis = str(plan.get('basis',''))[:140]
                    if self.choice:
                        note=self.guide['notes'][self.choice-1]
                        for role in plan['roles'].values():
                            if role['task']=='play':
                                role['guideNote']=note
                    if any(r['task'] not in ('play','wait') for r in plan['roles'].values()):
                        # Revalidate a menu action before starting another decision.
                        report = florr_actor.turn(self,capture('actor'),plan,capture,move)
                        self.context.remember(report)
                        plan = None
                    self.cancel.wait(.05)
        except team_runtime.ResourceBusy:
            raise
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
