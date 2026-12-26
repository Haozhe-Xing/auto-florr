#!/usr/bin/env python3
"""Minecraft 后台玩（软件内置链路）契约单测。"""
import math
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import console_app as core
import mc_controller
import mc_server


class McAutoInstructionTests(unittest.TestCase):
    def test_legend_matches_schematic(self):
        s = core.MC_AUTO_INSTRUCTION
        for token in ("黄色=bot", "蓝色=水", "灰色=石头", "绿色=草地",
                      "棕色=泥土或树木", "红色=敌对生物", "紫色=其他实体",
                      "白色小方块", "STUCK", "上方=前方(W)"):
            self.assertIn(token, s)
        self.assertIn("溺水", s)
        self.assertIn("Space", s)


class WoodProtocolTests(unittest.TestCase):
    def test_harvest_records_inventory(self):
        from unittest.mock import Mock
        ctrl = Mock()
        reply = {"type": "woodResult", "phase": "dig", "before": 0, "logs": 1}
        ctrl._request.return_value = reply
        self.assertEqual(mc_controller.Controller.harvest_wood(ctrl), [reply])
        ctrl._request.assert_called_once_with({"type": "wood"}, timeout=24)

    def test_disconnect_does_not_count_as_harvest(self):
        from unittest.mock import Mock
        ctrl = Mock()
        ctrl._request.return_value = {"type": "error", "message": "offline"}
        with self.assertRaisesRegex(RuntimeError, "offline"):
            mc_controller.Controller.harvest_wood(ctrl)


class McStuckEscapeTests(unittest.TestCase):
    def _controller(self):
        class _FakeProc:
            def poll(self):
                return None
        return mc_controller.Controller(_FakeProc())

    def test_to_local_aligns_facing_with_up(self):
        # yaw=0 朝 -Z：前方一格 (0,-1) → 局部前方 +1、右方 0
        self.assertEqual(mc_controller.to_local(0, -1, 0.0), (0.0, 1.0))
        # yaw=π/2 朝 +X：前方一格 (1,0) → 局部前方 +1；右手边 (0,1) → 局部右方 +1
        r, f = mc_controller.to_local(1, 0, math.pi / 2)
        self.assertAlmostEqual(r, 0.0, places=6)
        self.assertAlmostEqual(f, 1.0, places=6)
        r, f = mc_controller.to_local(0, 1, math.pi / 2)
        self.assertAlmostEqual(r, 1.0, places=6)
        self.assertAlmostEqual(f, 0.0, places=6)

    def test_escape_ladder_repath_jump_backoff(self):
        # 攻略阶梯：先重规划（不跳）→ 单次跳 → 后退转向，禁止连续瞎跳
        plans = [mc_controller.escape_commands(i) for i in range(3)]
        self.assertEqual([p[0]["step"] for p in plans], ["repath", "jump", "backoff"])
        self.assertFalse(plans[0][1]["state"]["jump"])
        self.assertTrue(plans[1][1]["state"]["jump"])
        self.assertTrue(plans[2][1]["state"]["back"])
        for cmds in plans:
            self.assertEqual([c["type"] for c in cmds], ["look", "control"])
            self.assertTrue(all(c.get("source") == "auto-escape" for c in cmds))

    def test_note_state_uses_net_progress_anchor(self):
        ctrl = self._controller()
        # 第一帧锚定基准位置，之后每帧相同位置计一次未取得净进展
        for _ in range(mc_controller.STUCK_THRESHOLD + 1):
            st = ctrl._note_state({"pos": {"x": 10.0, "y": 64.0, "z": 20.0}})
        self.assertEqual(st["stuckSteps"], mc_controller.STUCK_THRESHOLD)
        self.assertEqual(st["escapeCount"], 0)
        self.assertAlmostEqual(st["travel"], 0.0)
        # 原地来回抖动：帧间位移累加，但净进展仍为 0 → 照样判卡（攻略核心）
        st = ctrl._note_state({"pos": {"x": 10.3, "y": 64.0, "z": 20.0}})
        self.assertEqual(st["stuckSteps"], mc_controller.STUCK_THRESHOLD + 1)
        self.assertAlmostEqual(st["travel"], 0.3)
        self.assertAlmostEqual(st["netProgress"], 0.3)
        st = ctrl._note_state({"pos": {"x": 12.0, "y": 64.0, "z": 20.0}})
        self.assertEqual(st["stuckSteps"], 0)
        self.assertAlmostEqual(st["travel"], 2.0)

    def test_apply_injects_escape_when_stuck(self):
        ctrl = self._controller()
        sent = []
        ctrl._write = lambda obj: sent.append(obj)
        for _ in range(mc_controller.STUCK_THRESHOLD + 1):
            ctrl._note_state({"pos": {"x": 10.0, "y": 64.0, "z": 20.0}})
        cmds = ctrl.apply({"keys_33ms": ["w"]})
        self.assertGreaterEqual(len(cmds), 3)
        self.assertTrue(any(c.get("source") == "auto-escape" for c in cmds))
        self.assertEqual(ctrl._escape_count, 1)
        self.assertEqual(ctrl._stuck_steps, 0)
        self.assertEqual(len(sent), len(cmds))

    def test_apply_prefers_pathfinder_explore_and_repath(self):
        ctrl = self._controller()
        sent = []
        ctrl._write = lambda obj: sent.append(obj)
        ctrl._note_state({"pos": {"x": 10.0, "y": 64.0, "z": 20.0},
                          "pathfinder": {"enabled": True}})
        cmds = ctrl.apply({"keys_33ms": ["w"]})
        self.assertEqual(cmds[0]["type"], "explore")
        self.assertNotIn("control", [c["type"] for c in cmds])
        for _ in range(mc_controller.STUCK_THRESHOLD + 1):
            ctrl._note_state({"pos": {"x": 10.0, "y": 64.0, "z": 20.0},
                              "pathfinder": {"enabled": True}})
        cmds = ctrl.apply({"keys_33ms": ["w"]})
        self.assertIn("repath", [c["type"] for c in cmds])
        self.assertIn("explore", [c["type"] for c in cmds])
        self.assertEqual(ctrl._escape_count, 1)

    def test_ladder_exhaustion_marks_unreachable(self):
        ctrl = self._controller()
        ctrl._write = lambda obj: None
        ctrl._note_state({"pos": {"x": 10.0, "y": 64.0, "z": 20.0}})
        needed = mc_controller.MAX_LADDER_CYCLES * len(mc_controller.ESCAPE_ORDER)
        for _ in range(needed):
            for _ in range(mc_controller.STUCK_THRESHOLD + 1):
                ctrl._note_state({"pos": {"x": 10.0, "y": 64.0, "z": 20.0}})
            ctrl.apply({"keys_33ms": ["w"]})
        self.assertTrue(ctrl._unreachable)
        self.assertEqual(ctrl._ladder_phase, 0)

    def test_draw_schematic_writes_png_with_wall_marker(self):
        import tempfile
        state = {
            "pos": {"x": 1.0, "y": 64.0, "z": 1.0}, "yaw": 0.0,
            "health": 20, "food": 20, "stuckSteps": 3, "escapeCount": 1, "travel": 4.5,
            "blocks": [{"x": 0, "y": 0, "z": -1, "name": "grass"},
                       {"x": 0, "y": 1, "z": -1, "name": "dirt"}],
            "entities": [],
        }
        with tempfile.TemporaryDirectory() as d:
            p = mc_controller._draw_schematic(state, Path(d) / "map.png")
            self.assertTrue(p.read_bytes().startswith(b"\x89PNG\r\n\x1a\n"))


class McAutoCommandTests(unittest.TestCase):
    def test_argv_list_and_flags(self):
        cmd = core.build_mc_auto_cmd("/py", "/desktop_play.py", "minecraft:26.4", 20,
                                     "ollama:gemma4:latest", host="127.0.0.1", port=25565)
        self.assertIsInstance(cmd, list)
        self.assertEqual(cmd[0], "/py")
        self.assertEqual(cmd[1], "/desktop_play.py")
        for token in ("--target", "minecraft:26.4", "--steps", "20",
                      "--model", "ollama:gemma4:latest",
                      "--controller", "mineflayer",
                      "--mc-host", "127.0.0.1", "--mc-port", "25565",
                      "--mc-username", "AutoPlayBot",
                      "--instruction", core.MC_AUTO_INSTRUCTION):
            self.assertIn(token, cmd)
        # 零物理键鼠 / 零桌面：绝不传入启动或授权接管参数
        self.assertNotIn("--allow-control", cmd)
        self.assertNotIn("--launch", cmd)

    def test_instruction_is_single_argv(self):
        cmd = core.build_mc_auto_cmd("py", "script", "t", 3, "m")
        self.assertEqual(cmd.count(core.MC_AUTO_INSTRUCTION), 1)
        self.assertEqual(cmd[cmd.index("--instruction") + 1], core.MC_AUTO_INSTRUCTION)

    def test_display_uses_shlex(self):
        cmd = core.build_mc_auto_cmd("py", "script", "minecraft:26.4", 3, "m")
        shown = core.cmd_display(cmd)
        self.assertIn("--controller mineflayer", shown)
        self.assertIn("--instruction", shown)
        self.assertIn("keys_33ms", shown)


class McServerModuleTests(unittest.TestCase):
    def test_status_shape(self):
        s = mc_server.status()
        self.assertTrue(s["ok"])
        for k in ("version", "port", "dir", "log", "running", "managed", "pid", "hint"):
            self.assertIn(k, s)
        self.assertEqual(s["version"], "26.1")

    def test_port_open_false_on_closed_port(self):
        # 选一个高位冷门端口，验证探测失败路径不抛异常
        self.assertFalse(mc_server.port_open(59997, timeout=0.2))


class McInferenceRetryTests(unittest.TestCase):
    def test_recovers_from_transient_ollama_drop(self):
        from unittest import mock
        import desktop_play
        calls = {"n": 0}
        sleeps = []

        def fake_decide(*args, **kwargs):
            calls["n"] += 1
            if calls["n"] < 3:
                raise OSError("Remote end closed connection without response")
            return {"action": {"keys_33ms": ["w"]}}

        with mock.patch.object(desktop_play.models, "decide", side_effect=fake_decide):
            r = desktop_play.decide_with_retry(
                {}, ["frame.png"], "inst", [], attempts=3, sleep=sleeps.append)
        self.assertEqual(r["action"]["keys_33ms"], ["w"])
        self.assertEqual(calls["n"], 3)
        self.assertEqual(len(sleeps), 2)

    def test_raises_after_all_attempts(self):
        from unittest import mock
        import desktop_play

        def always_fail(*args, **kwargs):
            raise OSError("Remote end closed connection without response")

        with mock.patch.object(desktop_play.models, "decide", side_effect=always_fail):
            with self.assertRaises(OSError):
                desktop_play.decide_with_retry(
                    {}, ["frame.png"], "inst", [], attempts=2, sleep=lambda _: None)


class McRoundStatsTests(unittest.TestCase):
    def test_record_persists_and_restores_totals(self):
        import tempfile
        import mc_stats
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "rounds.jsonl"
            stats = {"rounds": 0, "steps": 20, "parseOk": 20, "commandsSent": 25,
                     "escapes": 3, "travel": 4.25, "totalEscapes": 0, "totalTravel": 0.0}
            mc_stats.record(p, stats, "20:00:00", 0)
            stats["rounds"] += 1
            stats["escapes"], stats["travel"] = 2, 1.75
            mc_stats.record(p, stats, "20:00:30", 0)
            self.assertEqual(stats["totalEscapes"], 5)
            self.assertAlmostEqual(stats["totalTravel"], 6.0)
            restored = mc_stats.load(p, {"rounds": 0, "totalEscapes": 0, "totalTravel": 0.0})
            self.assertEqual(restored["rounds"], 2)
            self.assertEqual(restored["totalEscapes"], 5)
            self.assertAlmostEqual(restored["totalTravel"], 6.0)
            self.assertEqual(len(mc_stats.recent(p, 1)), 1)
            self.assertEqual(mc_stats.recent(p, 10)[0]["rc"], 0)


class McGuidePolicyTests(unittest.TestCase):
    def test_default_policy_and_guide_hint(self):
        import mc_guide
        p = mc_guide.load_policy("/nonexistent/policy.json")
        self.assertEqual(p["escapeLadder"]["order"], ["repath", "jump", "backoff"])
        self.assertEqual(p["progressAnchor"]["basis"], "net_progress")
        self.assertIn("净进展", mc_guide.guide_hint())
        self.assertIn("瞎跳", mc_guide.guide_hint())

    def test_policy_file_maps_guide_rules(self):
        import mc_guide
        p = mc_guide.load_policy()
        self.assertIn("repath", mc_guide.escape_order(p))
        self.assertGreaterEqual(mc_guide.max_ladder_cycles(p), 1)
        self.assertTrue(p["escapeRepath"]["trueStop"])
        self.assertTrue(p["escapeRepath"]["reuseGoal"])
        self.assertTrue(p["pathfinderPatch"]["diagonalJumpReturn"])
        self.assertGreaterEqual(p["movements"]["placeCost"], 4)
        self.assertGreaterEqual(p["progressAnchor"]["threshold"], 5)

    def test_hot_reload_by_mtime(self):
        import json
        import tempfile
        import mc_guide
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "policy.json"
            p.write_text(json.dumps({"rules": [{"name": "progressAnchor",
                                                "config": {"threshold": 9}}]}), encoding="utf-8")
            self.assertEqual(mc_guide.load_policy(p)["progressAnchor"]["threshold"], 9)
            p.write_text(json.dumps({"rules": [{"name": "progressAnchor",
                                                "config": {"threshold": 4}}]}), encoding="utf-8")
            self.assertEqual(mc_guide.load_policy(p)["progressAnchor"]["threshold"], 4)

    def test_guide_refresh_diagnose_and_merge(self):
        import json
        import tempfile
        import mc_guide_refresh as gr
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / "rounds.jsonl"
            with p.open("a", encoding="utf-8") as f:
                for i in range(6):
                    f.write(json.dumps({"escapes": 4, "travel": 1.5, "rc": 0}) + "\n")
            diag = gr.diagnose(p)
            self.assertEqual(diag["symptoms"], ["high_escapes", "low_travel"])
            self.assertTrue(diag["needsRefresh"])
            qs = gr.choose_questions(diag)
            self.assertGreaterEqual(len(qs), 3)
            merged = gr._merge_policy(
                {"rules": [{"name": "movements", "config": {"liquidCost": 4}}]},
                {"rules": [{"name": "movements", "config": {"digCost": 4}},
                           {"name": "escapeRepath", "config": {"trueStop": True}}]})
            cfg = {r["name"]: r["config"] for r in merged["rules"]}
            self.assertEqual(cfg["movements"], {"liquidCost": 4, "digCost": 4})
            self.assertTrue(cfg["escapeRepath"]["trueStop"])

    def test_pathfinder_patch_is_idempotent(self):
        import mc_controller
        self.assertFalse(mc_controller.ensure_pathfinder_patch(
            {"pathfinderPatch": {"diagonalJumpReturn": False}}))
        # 首次可能打补丁（True）或已是补丁态（False），重复调用必须幂等为 False
        mc_controller.ensure_pathfinder_patch({"pathfinderPatch": {"diagonalJumpReturn": True}})
        self.assertFalse(mc_controller.ensure_pathfinder_patch(
            {"pathfinderPatch": {"diagonalJumpReturn": True}}))


if __name__ == "__main__":
    unittest.main()
