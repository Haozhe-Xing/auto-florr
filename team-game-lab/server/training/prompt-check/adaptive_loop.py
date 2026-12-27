"""Observation, planning and short action history shared by all game surfaces."""
import hashlib
import json
from dataclasses import dataclass
from pathlib import Path

from qwen_planner import Planner


@dataclass
class Decision:
    version: int
    instruction: str
    frames: list
    history: list
    frame_id: str
    observation: dict

    def metadata(self):
        return dict(frameId=self.frame_id, contextFrames=len(self.frames),
                    taskVersion=self.version, observation=self.observation,
                    qwenTask=self.instruction.rpartition("当前目标：")[2] or self.instruction)


class AdaptiveLoop:
    def __init__(self, game, model, goal, surface, identity=""):
        self.surface = surface
        self.goal = goal
        view = identity if surface == "minecraft" else f"adaptive:{surface}:{identity}"
        self.planner = Planner(game, model, goal, view)
        self.stalled = 0

    def observe(self, frame, state, rows):
        frame = str(frame)
        frame_id = hashlib.sha256(Path(frame).read_bytes()).hexdigest()[:16]
        recent = [r for r in rows[-4:] if r.get("frameId")]
        prev = recent[-1] if recent else None
        same = frame_id == prev["frameId"] if prev else None
        stalled = prev and (same or not prev.get("commands") or prev.get("ignored"))
        self.stalled = self.stalled + 1 if stalled else 0
        obs = dict(state, surface=self.surface, sameFrame=same, stalled=self.stalled,
                   recentDistinctFrames=len({r["frameId"] for r in recent} | {frame_id}),
                   recent=[dict(input=r.get("modelKeys", []), mouse=r.get("mouse"),
                                idle=not r.get("commands"), ignored=r.get("ignored", []),
                                effect=[c.get("applied", [])[:2] for c in r.get("commands", [])],
                                cursor=r["observation"].get("cursor"),
                                position=r["observation"].get("pos"),
                                hud=r["observation"].get("hud"), task=r["taskVersion"])
                           for r in recent])
        self.planner.update(frame, json.dumps(obs, ensure_ascii=False))
        version, instruction = self.planner.snapshot
        frames, history = [frame], []
        # Only pair real, accepted native actions with the frame that generated them.
        if (prev and self.planner.enabled and prev["taskVersion"] == version
                and prev.get("commands") and not prev.get("ignored") and not same
                and prev.get("parseOk") and prev.get("raw") and prev.get("native", True)):
            frames.insert(0, prev["shot"])
            history.append(prev["raw"])
        return Decision(version, instruction, frames, history, frame_id, obs)
