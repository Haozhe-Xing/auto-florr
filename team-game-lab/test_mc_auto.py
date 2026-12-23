#!/usr/bin/env python3
"""Minecraft 后台玩（软件内置链路）契约单测。"""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import console_app as core
import mc_server


class McAutoInstructionTests(unittest.TestCase):
    def test_legend_matches_schematic(self):
        s = core.MC_AUTO_INSTRUCTION
        for token in ("黄色=bot", "蓝色=水", "灰色=石头", "绿色=草地",
                      "棕色=泥土或树木", "红色=敌对生物", "紫色=其他实体"):
            self.assertIn(token, s)
        self.assertIn("溺水", s)
        self.assertIn("Space", s)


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


if __name__ == "__main__":
    unittest.main()
