#!/usr/bin/env python3
"""GUI 命令构造单测：argv list、MC 地址校验、mineflayer 不接管键鼠。不启动 GUI。"""
import sys
import unittest
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(APP_DIR))

import console_app  # noqa: E402


class BuildCmdTests(unittest.TestCase):
    def test_local_cmd_is_argv_list(self):
        cmd = console_app.build_local_cmd("/py/python3", "/app/desktop_play.py",
                                          "minecraft:26.4", 3, "model-1")
        self.assertIsInstance(cmd, list)
        self.assertEqual(cmd, ["/py/python3", "/app/desktop_play.py",
                               "--target", "minecraft:26.4", "--steps", "3",
                               "--model", "model-1"])

    def test_local_control_cmd_is_argv_list(self):
        cmd = console_app.build_local_cmd("/py", "/app/desktop_play.py", "game id", 5,
                                          "m", allow_control=True)
        self.assertEqual(cmd[-4:], ["--allow-control", "--launch", "--wait", "12"])
        self.assertIn("game id", cmd)  # 含空格的 id 仍是单个参数，不经过 shell

    def test_local_mineflayer_cmd_has_no_control_flags(self):
        cmd = console_app.build_local_cmd("/py", "/app/desktop_play.py", "minecraft:26.4", 3,
                                          "m", controller="mineflayer", host="::1", port=25565,
                                          allow_control=True)
        self.assertEqual(cmd[-6:], ["--controller", "mineflayer", "--mc-host", "::1",
                                    "--mc-port", "25565"])
        self.assertNotIn("--allow-control", cmd)
        self.assertNotIn("--launch", cmd)
        self.assertNotIn("--wait", cmd)
        self.assertTrue(console_app.cmd_has(cmd, "--controller", "mineflayer"))

    def test_web_cmd_is_argv_list(self):
        cmd = console_app.build_web_cmd("/py", "/app/autoplay.py", "web:3d", 7)
        self.assertEqual(cmd, ["/py", "/app/autoplay.py", "play", "web:3d",
                               "--steps", "7"])

    def test_cmd_display_and_cmd_has_compat(self):
        cmd = console_app.build_web_cmd("/py", "/app/autoplay.py", "web:3d", 7)
        self.assertEqual(console_app.cmd_display(cmd),
                         "/py /app/autoplay.py play web:3d --steps 7")
        legacy = '"/py" "/app/desktop_play.py" --controller mineflayer'
        self.assertTrue(console_app.cmd_has(legacy, "--controller", "mineflayer"))
        self.assertFalse(console_app.cmd_has(legacy, "--allow-control"))


class McHostValidationTests(unittest.TestCase):
    def test_valid_hosts(self):
        for host in ("127.0.0.1", "localhost", "::1", "mc.example.com", "my-server", "0.0.0.0"):
            with self.subTest(host=host):
                self.assertTrue(console_app.valid_mc_host(host))

    def test_invalid_hosts(self):
        for host in ("", "   ", "a b", "a'b", 'a"b', "a/b", "a;b", "host|id", "主机"):
            with self.subTest(host=host):
                self.assertFalse(console_app.valid_mc_host(host))


if __name__ == "__main__":
    unittest.main()
