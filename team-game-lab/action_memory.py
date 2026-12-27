"""Optional retrieval prior for the local MLX actor. No game IDs or page state."""
import json
from itertools import islice
from pathlib import Path
import re

import cv2
import numpy as np

ALLOWED = {"LB", "Space", "Left", "Right", "Up", "Down", "W", "A", "S", "D"}
SEP = "<|action_sep|>"


def thumbnail(frame):
    return cv2.resize(frame, (80, 48), interpolation=cv2.INTER_AREA).astype("float32")


def patch(frame, point):
    x, y = point
    if not (28 <= x <= frame.shape[1] - 28 and 28 <= y <= frame.shape[0] - 28):
        return None
    roi = frame[y - 28 : y + 28, x - 28 : x + 28]
    if roi.std(axis=(0, 1)).max() < 10:
        if not (50 <= x <= frame.shape[1] - 50 and 50 <= y <= frame.shape[0] - 50):
            return None
        roi = frame[y - 50 : y + 50, x - 50 : x + 50]
        if roi.std(axis=(0, 1)).max() < 10:
            return None
    return roi.copy()


def locate(frame, ref):
    if ref is None:
        return None
    score = cv2.matchTemplate(frame, ref, cv2.TM_SQDIFF_NORMED)
    minimum, _, (x, y), _ = cv2.minMaxLoc(score)
    if minimum > 0.045:
        return None
    return (x + ref.shape[1] // 2, y + ref.shape[0] // 2)


class Memory:
    def __init__(self, root):
        self.entries = []
        root = Path(root).resolve()
        with (root / "train.jsonl").open(encoding="utf-8") as data:
            for line in islice(data, 1500):
                try:
                    self._add(root, line)
                except (
                    KeyError,
                    IndexError,
                    TypeError,
                    AttributeError,
                    ValueError,
                    OSError,
                    cv2.error,
                ):
                    # A malformed demonstration must not stop a worker.
                    continue
        if self.entries:
            self.features = np.stack([e[0] for e in self.entries])

    def _add(self, root, line):
        r = json.loads(line)
        name = (root / r["images"][0]).resolve()
        if not name.is_relative_to(root):
            return
        raw = r["messages"][-1]["content"]
        if not raw.startswith("<|action_start|>") or not raw.endswith("<|action_end|>"):
            return
        head, *keys = (
            raw.removeprefix("<|action_start|>")
            .removesuffix("<|action_end|>")
            .split(SEP)
        )
        if len(keys) != 6 or not set(" ".join(keys).split()) <= ALLOWED:
            return
        dx, dy, wheel = map(int, head.split())
        if wheel or not any(keys):
            return
        image = cv2.imread(str(name))
        if image is None:
            return
        start = end = None
        if "LB" in "".join(keys):
            goal = r["messages"][0]["content"].split("**当前目标**")[-1]
            pos = re.search(r"\[(\d+),\s*(\d+)\]", goal)
            if not pos:
                return
            x, y = map(int, pos.groups())
            end = patch(image, (x + dx, y + dy))
            if end is None:
                return
            if all(key.strip() == "LB" for key in keys):
                start = patch(image, (x, y))
                if start is None:
                    return
        elif dx or dy:
            return
        self.entries.append((thumbnail(image), image.shape[:2], keys, start, end))

    def retrieve(self, image, cursor):
        if not self.entries:
            return []
        dist = np.abs(self.features - thumbnail(image)).mean(axis=(1, 2, 3))
        choices = []
        for idx in np.argsort(dist)[:10]:
            if dist[idx] > min(3.5, dist.min() + 0.55):
                break
            _, shape, keys, start, end = self.entries[idx]
            if image.shape[:2] != shape:
                continue
            dx = dy = 0
            if end is not None:
                target = locate(image, end)
                if target is None:
                    continue
                if start is not None:
                    source = locate(image, start)
                    if source is None:
                        continue
                    if np.linalg.norm(np.subtract(cursor, source)) > 8:
                        target = source
                        keys = [""] * 6
                dx, dy = target[0] - cursor[0], target[1] - cursor[1]
            raw = (
                "<|action_start|>"
                + SEP.join([f"{dx} {dy} 0", *keys])
                + "<|action_end|>"
            )
            if raw not in choices:
                choices.append(raw)
            if len(choices) >= 3:
                break
        return choices


class Prior:
    """Soft action selection, then complete a selected non-idle path atomically.

    Before leaving the idle prefix, all tokens remain available. Once the
    model selects a matching movement/key, avoid splicing in arbitrary
    digits or dropping the click from the tail of a multi-token action.
    """

    def __init__(self, tokenizer, examples, strength):
        self.paths = [tokenizer.encode(x, add_special_tokens=False) for x in examples]
        idle = "<|action_start|>0 0 0" + SEP * 6 + "<|action_end|>"
        self.idle = tokenizer.encode(idle, add_special_tokens=False)
        self.strength = strength
        self.prefix = []
        self.initial = True
        self.trace = []

    def __call__(self, tokens, logits):
        import mlx.core as mx

        if not self.strength or not self.paths:
            return logits
        if not self.initial:
            self.prefix.append(int(tokens[-1].item()))
        self.initial = False
        i = len(self.prefix)
        weights = {}
        for rank, path in enumerate(self.paths):
            if len(path) > i and path[:i] == self.prefix:
                weights.setdefault(path[i], max(0.0, self.strength - rank * 0.5))
        if not weights:
            return logits
        best = int(mx.argmax(logits[0]).item())
        self.trace.append(
            round(float((logits[0, best] - mx.max(logits[0, list(weights)])).item()), 2)
        )
        committed = self.prefix != self.idle[:i]
        bonus = (
            mx.full_like(logits, -float("inf")) if committed else mx.zeros_like(logits)
        )
        for tok, value in weights.items():
            bonus[0, tok] = value
        return logits + bonus


def install(server, root):
    from PIL import Image
    from mlx_vlm import generate
    import mlx.core as mx
    from compact_act_server import check_memory

    base = server.infer
    bank = Memory(root)

    def infer(frames, instruction, history, max_tokens, mode, temperature):
        if mode != "VisualMemory":
            return base(frames, instruction, history, max_tokens, mode, temperature)
        check_memory()
        req = json.loads(instruction)
        frame = cv2.imread(frames[-1])
        cursor = req["cursor"]
        candidates = bank.retrieve(frame, cursor)
        prompt = server.default_prompt(req["goal"], "Instant")
        text = (
            "<|im_start|>system\n" + prompt + "<|im_end|>\n<|im_start|>user\n"
            "<|vision_start|><|image_pad|><|vision_end|><|im_end|>\n<|im_start|>assistant\n"
        )
        image = Image.fromarray(cv2.cvtColor(frame, cv2.COLOR_BGR2RGB))
        image.thumbnail((704, 448))
        prior = Prior(
            server.PROCESSOR.tokenizer,
            candidates,
            min(12.0, max(0.0, req.get("strength", 12.0))),
        )
        out = generate(
            server.MODEL,
            server.PROCESSOR,
            text,
            [image],
            max_tokens=48,
            temperature=0.0,
            logits_processors=[prior],
            verbose=False,
        )
        try:
            action = server.parse_action(out.text)
        except ValueError:
            action = None
        return dict(
            action=action,
            raw=out.text,
            parseError=None if action else "invalid",
            diagnostics=dict(
                count=len(candidates),
                gap=prior.trace,
                peak=round(mx.get_peak_memory() / 2**30, 2),
            ),
        )

    server.infer = infer
