"""模拟 bridge，覆盖独占直控、请求回执与空地图。"""
import shutil
import subprocess
import unittest
from pathlib import Path
from unittest import mock

import mc_controller


class ModelControlTests(unittest.TestCase):
    def setUp(self):
        self.ctrl = mc_controller.Controller(mock.Mock())
        self.ctrl._pathfinder_available = True
        self.ctrl._stuck_steps = 99
        self.ctrl._request = mock.Mock(return_value={"ok": True, "issues": ["MB"]})

    def test_direct_preserves_slices_and_feedback(self):
        action = {"keys_33ms": [["W", "Space"], [], ["RB", "MB"], ["LB"], [], ["A"]],
                  "mouse": {"dx": -2, "dy": 31, "wheel": 1}}
        result, = self.ctrl.apply_model(action)
        self.assertEqual(result["type"], "model")
        self.assertEqual(result["keys"], [["w", "space"], [], ["rb", "mb"], ["lb"], [], ["a"]])
        self.assertEqual(result["result"]["issues"], ["MB"])
        self.assertEqual(self.ctrl._request.call_count, 1)

    def test_empty_or_malformed_pauses(self):
        command, = self.ctrl.apply_model({"keys_33ms": [[], []]})
        self.assertEqual(command["type"], "pause")
        for bad in ({"keys_33ms": [["w"]] * 7}, {"mouse": {"dx": float("nan")}},
                    {"mouse": {"dy": 151}}, {"keys_33ms": [[{"code": "w"}]]}):
            with self.assertRaises(ValueError):
                self.ctrl.apply_model(bad)
        self.assertEqual(self.ctrl._request.call_count, 5)
        self.assertTrue(all(c.args[0]["type"] == "pause" for c in self.ctrl._request.call_args_list))

    def test_failed_ack_and_empty_map_stop(self):
        self.ctrl._request.return_value = {"ok": False, "reason": "aborted"}
        with self.assertRaisesRegex(RuntimeError, "aborted"):
            self.ctrl.apply_model({"keys_33ms": [["w"]]})
        self.ctrl._request.side_effect = [{"ok": False}, {"ok": True, "data": {"blocks": []}}]
        with self.assertRaisesRegex(RuntimeError, "world_not_ready"):
            self.ctrl.render_view("should-not-write.png")

    def test_request_consumes_buffered_lines_and_checks_matching_errors(self):
        ctrl = mc_controller.Controller(mock.Mock())
        ctrl._write = mock.Mock()
        ctrl._buf = '{"type":"warn"}\n{"id":1,"ok":true}\n{"type":"error","id":2,"message":"offline"}\n'
        self.assertTrue(ctrl._request({})["ok"])
        with self.assertRaisesRegex(RuntimeError, "offline"):
            ctrl._request({})

    @unittest.skipUnless(shutil.which("node"), "需 Node.js 执行模拟 bridge")
    def test_bridge(self):
        subprocess.run(["node", str(Path(__file__).with_name("test_mc_model_control.js"))],
                       check=True, timeout=10)


if __name__ == "__main__":
    unittest.main()
