import unittest
from adaptive_loop import InventoryGoal

class TestInventory(unittest.TestCase):
    def test_plain(self):
        self.assertIsNone(InventoryGoal.parse("自由探索"))
    def test_accumulation(self):
        goal = InventoryGoal.parse("收集 [inventory:sample=3]")
        self.assertEqual(goal.measure({"inventory":[["sample",1],["other",10]]})["remaining"],2)
        self.assertTrue(goal.measure({"inventory":[["sample",1],["sample",2]]})["complete"])
        self.assertFalse(goal.measure({"inventory":[]})["complete"])
    def test_invalid(self):
        with self.assertRaises(ValueError):
            InventoryGoal.parse("[inventory:sample=-2]")
        with self.assertRaises(ValueError):
            InventoryGoal("sample",1).measure({})

    def test_stop_before_next_decision(self):
        import json, tempfile, desktop_play
        from pathlib import Path
        from unittest.mock import patch
        from test_round2 import FakeBridge, MC_GAME, MC_MODEL, _mc_args
        class Snapshot(FakeBridge):
            def render_view(self, path):
                return dict(super().render_view(path),state={"inventory":[["sample",self.start]]})
            def _request(self, request, timeout):
                assert request == {"type":"state"}
                return {"data":{"inventory":[["sample",3]]}}
        for initial, expected in [(1,1),(3,0)]:
            bridge = Snapshot()
            bridge.start = initial
            with tempfile.TemporaryDirectory() as td, patch.object(desktop_play.mc_controller, "available",return_value={"ok":True}), patch.object(desktop_play.mc_controller,"start",return_value=bridge), patch.object(desktop_play.models,"decide",return_value={"action":{"keys_33ms":[["W"]]}}) as decide:
                out = Path(td)
                rc = desktop_play.run_mineflayer(MC_GAME, MC_MODEL, _mc_args(),out,out/"steps.jsonl","[inventory:sample=3]","mock")
                self.assertEqual(rc,0)
                self.assertEqual(decide.call_count,expected)
                self.assertEqual(len(bridge.applied),expected)
                self.assertTrue(json.loads((out/"progress.json").read_text())["complete"])
