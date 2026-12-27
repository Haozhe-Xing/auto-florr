import json, tempfile, unittest
from pathlib import Path
from unittest.mock import patch
import qwen_planner as q

class Planning(unittest.TestCase):
    def test_no_lost_progress_on_same_task(self):
        with tempfile.TemporaryDirectory() as d, patch.object(q,"CACHE",Path(d)):
            planner=q.Planner(dict(id="test",name="test"),dict(id="mlx:lumine2"),"play","agent-v1.2:test")
            planner.profile={"game":"test","system":"brief"}
            frame = q.CACHE / "frame"
            frame.write_bytes(b"fixture")
            if planner.stages: planner.stages.bind(planner, {})
            answer=dict(task="goal",mission="mission",assessment="observed",evidence="visible")
            with patch.object(q,"ask",return_value=answer) as ask:
                for count in [1,3,3]:
                    planner._refresh(frame,json.dumps(dict(inventory=[["thing",count]])))
                self.assertEqual(planner.version,1)
                self.assertEqual(planner.baseline,[["thing",3]])
                self.assertIn("无变化",ask.call_args.args[0])
                self.assertEqual(json.loads(planner.task_file.read_text())["evidence"],"visible")
                self.assertIn("goal",planner.snapshot[1])
                self.assertNotIn("observed",planner.snapshot[1])
                self.assertNotIn("visible",planner.snapshot[1])

    def test_retain_plan_if_unavailable(self):
        with tempfile.TemporaryDirectory() as d, patch.object(q,"CACHE",Path(d)):
            planner=q.Planner(dict(id="test",name="test"),dict(id="mlx:lumine2"),"play","agent-v1.2:test")
            planner.profile={"game":"test","system":"brief"}
            with patch.object(q,"ask",return_value=dict(task="keep")):
                planner._refresh("frame","{}")
            old=planner.snapshot
            with patch.object(q,"ask",side_effect=TimeoutError):
                planner._refresh("frame","{}")
            self.assertEqual(planner.snapshot,old)
