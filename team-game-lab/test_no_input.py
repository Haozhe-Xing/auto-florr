#!/usr/bin/env python3
"""零占用链路单测：不启动游戏、不发真实键鼠、不截屏、不连 MC 服务器。"""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

APP_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(APP_DIR))

import desktop_play  # noqa: E402
import mc_controller  # noqa: E402


class FakeBridge:
    def __init__(self):
        self.applied = []
        self.stopped = False
        self.rendered = []

    def render_view(self, path):
        p = Path(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(b"\x89PNG\r\n\x1a\n")
        self.rendered.append(str(p))
        return {"mode": "schematic", "path": str(p), "reason": "test fallback"}

    def apply(self, action):
        self.applied.append(action)
        return mc_controller.action_to_commands(action)

    def stop(self):
        self.stopped = True


class WindowCaptureTests(unittest.TestCase):
    def test_capture_window_uses_window_id(self):
        with mock.patch.object(desktop_play.subprocess, "run") as run:
            desktop_play.capture_window(4321, "/tmp/no-input-frame.png")
        args = run.call_args_list[0].args[0]
        self.assertEqual(args, ["screencapture", "-x", "-l", "4321", "/tmp/no-input-frame.png"])
        self.assertEqual(run.call_args_list[1].args[0][0], "sips")

    def test_capture_window_fallback_when_missing_id(self):
        with mock.patch.object(desktop_play, "capture", return_value="fallback") as cap:
            with mock.patch.object(desktop_play.subprocess, "run") as run:
                self.assertEqual(desktop_play.capture_window(None, "/tmp/x.png"), "fallback")
        cap.assert_called_once_with("/tmp/x.png")
        run.assert_not_called()

    def test_capture_window_fallback_on_error(self):
        err = subprocess.CalledProcessError(1, "screencapture")
        with mock.patch.object(desktop_play.subprocess, "run", side_effect=err) as run:
            with mock.patch.object(desktop_play, "capture", return_value="fallback") as cap:
                self.assertEqual(desktop_play.capture_window(99, "/tmp/x.png"), "fallback")
        cap.assert_called_once_with("/tmp/x.png")
        run.assert_called_once()

    def test_list_windows_degrades_without_frameworks(self):
        with mock.patch.object(desktop_play, "_frameworks", return_value=(None, None)):
            self.assertEqual(desktop_play.list_windows(), [])

    def test_find_window_id_minecraft(self):
        wins = [
            {"id": 7, "pid": 1, "owner": "Finder", "name": "Desktop", "layer": 0, "bounds": {}},
            {"id": 91, "pid": 2, "owner": "java", "name": "Minecraft 26.4", "layer": 0,
             "bounds": {"Width": 800, "Height": 600}},
            {"id": 92, "pid": 2, "owner": "java", "name": "Minecraft overlay", "layer": 3,
             "bounds": {"Width": 10, "Height": 10}},
        ]
        with mock.patch.object(desktop_play, "list_windows", return_value=wins):
            self.assertEqual(desktop_play.find_window_id({"kind": "minecraft", "name": "Minecraft 26.4"}), 91)

    def test_find_window_id_by_game_name(self):
        wins = [
            {"id": 11, "pid": 3, "owner": "Other", "name": "Notes", "layer": 0, "bounds": {}},
            {"id": 12, "pid": 4, "owner": "Game Center", "name": "NTE Client", "layer": 0,
             "bounds": {"Width": 640, "Height": 480}},
        ]
        with mock.patch.object(desktop_play, "list_windows", return_value=wins):
            self.assertEqual(desktop_play.find_window_id({"kind": "app", "name": "NTE"}), 12)
            self.assertIsNone(desktop_play.find_window_id({"kind": "app", "name": "Absent"}))

    def test_find_window_id_none_on_no_layer0(self):
        wins = [{"id": 1, "owner": "java", "name": "Minecraft", "layer": 8, "bounds": {}}]
        with mock.patch.object(desktop_play, "list_windows", return_value=wins):
            self.assertIsNone(desktop_play.find_window_id({"kind": "minecraft"}))


class ActionMappingTests(unittest.TestCase):
    def test_all_supported_keys_and_mouse(self):
        action = {
            "mouse": {"dx": 40, "dy": -20, "wheel": 3},
            "keys_33ms": [["W", "A", "Space"], ["S", "D", "Shift", "Ctrl", "Bogus", "LB"]],
        }
        cmds = mc_controller.action_to_commands(action)
        self.assertEqual([c["type"] for c in cmds], ["control", "look", "jump"])
        self.assertEqual(cmds[0]["state"], {
            "forward": True, "back": True, "left": True, "right": True,
            "jump": False, "sneak": True, "sprint": True,
        })
        self.assertEqual(cmds[1], {"type": "look", "yaw": 6.0, "pitch": 3.0})
        self.assertEqual(cmds[2], {"type": "jump"})
        self.assertFalse(any(c.get("key") in ("Bogus", "LB") for c in cmds))

    def test_invalid_keys_do_not_create_commands(self):
        cmds = mc_controller.action_to_commands(
            {"mouse": {"dx": 0, "dy": 0, "wheel": 2},
             "keys_33ms": [["Bogus", "LB", "RB", "MB", "F1"]]})
        self.assertEqual(len(cmds), 1)
        self.assertTrue(all(v is False for v in cmds[0]["state"].values()))

    def test_lowercase_keys_from_models_are_supported(self):
        cmds = mc_controller.action_to_commands({"keys_33ms": [["w"], ["ctrl"]]})
        self.assertTrue(cmds[0]["state"]["forward"])
        self.assertTrue(cmds[0]["state"]["sprint"])


class DependencyTests(unittest.TestCase):
    def test_available_hint_when_deps_missing(self):
        with tempfile.TemporaryDirectory() as td:
            with mock.patch.object(mc_controller, "BRIDGE_DIR", Path(td) / "missing"):
                with mock.patch.object(mc_controller.shutil, "which", return_value=None):
                    with mock.patch.object(mc_controller, "NODE_CANDIDATES", ()):
                        res = mc_controller.available()
        self.assertFalse(res["ok"])
        self.assertIn("npm install mineflayer", res["hint"])


class SchematicFallbackTests(unittest.TestCase):
    def test_render_failure_uses_state_schematic_without_screen(self):
        state = {"pos": {"x": 1.0, "y": 64.0, "z": -2.0}, "health": 13, "food": 17,
                 "blocks": [{"x": 1, "y": 0, "z": 0, "name": "grass_block"}],
                 "entities": [{"name": "Zombie", "x": 2, "y": 0, "z": 1}]}
        answers = [
            {"type": "renderResult", "id": 1, "ok": False, "reason": "no headless renderer"},
            {"type": "stateResult", "id": 2, "ok": True, "data": state},
        ]
        ctrl = object.__new__(mc_controller.Controller)
        ctrl._id = 0
        ctrl._stderr_file = None
        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / "frame.png"
            with mock.patch.object(mc_controller.Controller, "_request", side_effect=answers):
                with mock.patch.object(mc_controller.subprocess, "run",
                                       side_effect=AssertionError("不得截屏")):
                    view = ctrl.render_view(out)
            self.assertEqual(view["mode"], "schematic")
            self.assertEqual(view["reason"], "no headless renderer")
            png = out.read_bytes()
            self.assertTrue(png.startswith(b"\x89PNG\r\n\x1a\n"))
            self.assertEqual(tuple(int.from_bytes(png[16 + i:20 + i], "big") for i in (0, 4)),
                             (1280, 720))
            self.assertGreater(len(png), 2000)


class MineflayerModeTests(unittest.TestCase):
    def test_no_screen_no_cliclick_no_execute(self):
        fake = FakeBridge()
        games = [{"id": "minecraft:test", "name": "Minecraft Test",
                  "source": "Minecraft", "kind": "minecraft"}]
        model = {"kind": "mlx", "id": "test-model", "name": "Test Model", "vision": True}
        decision = {"action": {"thought": "move", "mouse": {"dx": 3, "dy": 0, "wheel": 0},
                               "keys_33ms": [["W"]]},
                    "sec": 0.1, "provider": "test"}
        with tempfile.TemporaryDirectory() as td:
            argv = ["desktop_play.py", "--target", "minecraft:test", "--controller", "mineflayer",
                    "--steps", "1", "--run-id", "no-input-test", "--allow-control", "--launch"]
            with mock.patch.object(sys, "argv", argv), \
                 mock.patch.object(desktop_play.localgames, "scan", return_value=games), \
                 mock.patch.object(desktop_play.models, "current", return_value=model), \
                 mock.patch.object(desktop_play.models, "decide", return_value=decision), \
                 mock.patch.object(desktop_play.mc_controller, "available",
                                   return_value={"ok": True}), \
                 mock.patch.object(desktop_play.mc_controller, "start", return_value=fake), \
                 mock.patch.object(desktop_play, "RUNS", Path(td)), \
                 mock.patch.object(desktop_play, "execute",
                                   side_effect=AssertionError("不得调用 execute")), \
                 mock.patch.object(desktop_play, "capture",
                                   side_effect=AssertionError("不得截屏")), \
                 mock.patch.object(desktop_play, "capture_window",
                                   side_effect=AssertionError("不得抓窗口")), \
                 mock.patch.object(desktop_play.subprocess, "run") as run:
                rc = desktop_play.main()
            self.assertEqual(rc, 0)
            self.assertTrue(fake.stopped)
            self.assertEqual(len(fake.applied), 1)
            run.assert_not_called()
            rows = [json.loads(x) for x in (Path(td) / "no-input-test" / "steps.jsonl").read_text().splitlines()]
            self.assertEqual(rows[0]["controller"], "mineflayer")
            self.assertIsNone(rows[0]["windowId"])
            self.assertEqual(rows[0]["viewMode"], "schematic")
            self.assertEqual(rows[0]["commands"][0]["type"], "control")

    def test_missing_dependency_exits_before_any_game_start(self):
        games = [{"id": "minecraft:test", "name": "Minecraft Test",
                  "source": "Minecraft", "kind": "minecraft"}]
        model = {"kind": "mlx", "id": "test-model", "name": "Test Model"}
        argv = ["desktop_play.py", "--target", "minecraft:test", "--controller", "mineflayer"]
        with mock.patch.object(sys, "argv", argv), \
             mock.patch.object(desktop_play.localgames, "scan", return_value=games), \
             mock.patch.object(desktop_play.models, "current", return_value=model), \
             mock.patch.object(desktop_play.mc_controller, "available",
                               return_value={"ok": False, "hint": "npm install mineflayer"}), \
             mock.patch.object(desktop_play.mc_controller, "start",
                               side_effect=AssertionError("依赖缺失不得启动 bridge")), \
             mock.patch.object(desktop_play.localgames, "launch",
                               side_effect=AssertionError("不得启动游戏")), \
             mock.patch.object(desktop_play.subprocess, "run") as run:
            self.assertEqual(desktop_play.main(), 2)
        run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
