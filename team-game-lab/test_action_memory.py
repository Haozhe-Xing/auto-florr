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


class ProgressTests(unittest.TestCase):
    def test_only_static_active_views_are_stalled(self):
        state = dict(done=False, cursor=[2, 1], score=1)
        self.assertEqual(team_web.stalled_steps(1, state, state, True), 2)
        self.assertEqual(team_web.stalled_steps(1, state, state, False), 0)
        for change in [
            dict(score=0),
            dict(cursor=[2, 2]),
            dict(done=True),
            dict(lane=2),
            dict(cell=3),
        ]:
            self.assertEqual(
                team_web.stalled_steps(1, state, dict(state, **change), True), 0
            )

    def test_descent_needs_clearance_and_known_support(self):
        import team_mc as mc

        def exits(block="stone", head="air"):
            cells = [
                dict(x=0, y=y, z=-1, name=value)
                for y, value in [(-2, block), (-1, "air"), (0, "air"), (1, head)]
                if value
            ]
            return list(mc.routes_for(dict(blocks=cells, yaw=0)))

        self.assertEqual(exits(), ["前方低一格平台"])
        for material in [None, "lava", "water", "air", "cactus"]:
            self.assertFalse(exits(material))
        self.assertFalse(exits(head="stone"))

    @unittest.skipUnless(mx, "Requires the Apple MLX actor environment")
    def test_feedback_is_per_actor_and_resets_on_change(self):
        frame = np.zeros((30, 40, 3), dtype=np.uint8)
        first = am.Feedback()
        self.assertFalse(first.prepare(frame, [1, 1]))
        first.observe(dict(keys_33ms=[[]] * 6), "idle")
        self.assertTrue(first.prepare(frame, [1, 1]))
        self.assertFalse(am.Feedback().prepare(frame, [1, 1]))
        first.observe(dict(keys_33ms=[["Right"]]), "move")
        self.assertTrue(first.prepare(frame, [1, 1]))
        self.assertIn("move", first.failed)
        self.assertFalse(first.prepare(frame, [2, 1]))
        self.assertFalse(first.failed)
        first.observe(dict(keys_33ms=[[]] * 6), "idle")
        self.assertFalse(first.prepare(frame + 1, [2, 1]))

    @unittest.skipUnless(mx, "Requires the Apple MLX actor environment")
    def test_learn_marker_without_game_or_fixed_color(self):
        first = np.zeros((100, 130, 3), dtype=np.uint8)
        second = first.copy()
        color = (59, 177, 80)
        first[30:41, 25:36] = color
        second[30:41, 57:68] = color
        self.assertEqual(am.moving_marker(first, second), color)
        self.assertIsNone(am.moving_marker(first, first))
        self.assertIsNone(am.neighborhood(first, (255, 255, 255)))
