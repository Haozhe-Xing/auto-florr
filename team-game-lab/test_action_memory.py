import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import team_web
import team_runtime as rt

try:
    import action_memory as am
    import numpy as np
    import mlx.core as mx
except ImportError:
    mx = None


class RoutingTests(unittest.TestCase):
    @patch("team_runtime.infer")
    def test_wait_keeps_control(self, infer):
        result = team_web.actor_step(
            "A",
            "image",
            dict(task="wait", text="pause"),
            dict(cursor=[40, 20], size=[100, 80]),
            {},
            "",
            True,
        )
        self.assertIsNone(result["action"])
        infer.assert_not_called()

    @patch("team_runtime.listener", return_value=123)
    @patch("models.decide_mlx", return_value={"action": None})
    def test_only_pass_goal_and_cursor(self, decide, listener):
        token = rt._active.set({"A": dict(port=8920, pid=123, visual_memory=True)})
        try:
            team_web.actor_step(
                "A",
                "image",
                dict(task="play", text="move"),
                dict(cursor=[40, 20], score=10, lit=[3]),
                {},
                "",
                True,
            )
            self.assertEqual(
                json.loads(decide.call_args.args[1]), dict(goal="move", cursor=[40, 20])
            )
            self.assertEqual(decide.call_args.kwargs["mode"], "VisualMemory")
        finally:
            rt._active.reset(token)


@unittest.skipUnless(mx, "Requires the Apple MLX actor environment")
class MemoryTests(unittest.TestCase):
    def test_constrained_only_after_choice(self):
        class Tokens:
            def encode(self, text, **kwargs):
                return [1, 2, 3] if text == "candidate" else [1, 0, 0]

        prior = am.Prior(Tokens(), ["candidate"], 12)
        logits = mx.array([[20.0, 0.0, 0.0, 0.0]])
        prior(mx.array([0]), logits)
        self.assertEqual(mx.argmax(prior(mx.array([1]), logits)).item(), 0)
        self.assertEqual(mx.argmax(prior(mx.array([2]), logits)).item(), 3)
        for choices, strength in [([], 12), (["candidate"], 0)]:
            prior = am.Prior(Tokens(), choices, strength)
            self.assertIs(prior(mx.array([0]), logits), logits)

    def test_relative_click_and_unknown_screen(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)
            image = np.zeros((160, 240, 3), dtype=np.uint8)
            image[65:95, 110:130] = 255
            am.cv2.imwrite(str(path / "ref.png"), image)
            raw = "<|action_start|>20 10 0" + am.SEP * 6 + " LB<|action_end|>"
            record = dict(
                images=["ref.png"],
                messages=[dict(content="**当前目标** [100,70]"), dict(content=raw)],
            )
            (path / "train.jsonl").write_text(json.dumps(record))
            memory = am.Memory(path)
            self.assertIn("40 20 0", memory.retrieve(image, [80, 60])[0])
            self.assertFalse(memory.retrieve(255 - image, [80, 60]))
            self.assertFalse(memory.retrieve(image[:-1], [80, 60]))
