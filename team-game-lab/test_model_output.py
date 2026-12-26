#!/usr/bin/env python3
"""离线单元测试：模型输出的解析/校验/归一化/重试与协议兼容。

不联网、不起推理服务、不截图、不调用 cliclick、不启动游戏；
HTTP 一律用 mock 拦截。运行：python3 -m unittest app/test_model_output.py
"""
import os
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import models  # noqa: E402


VISION = {"name": "fake-vision", "kind": "ollama", "vision": True}


def fake_chat(contents):
    """按序返回 Ollama /api/chat 的假响应，content 为模型文本。"""
    seq = iter(contents)

    def fake(url, payload=None, timeout=8):
        return {"message": {"content": next(seq)}}

    return fake


class ParseJsonTests(unittest.TestCase):
    def test_fenced_json(self):
        raw = ('好的，这是动作：\n```json\n'
               '{"thought":"go","mouse":{"dx":1,"dy":2,"wheel":0},"keys":["W"]}\n'
               '```\n以上。')
        obj = models._parse_json(raw)
        self.assertIsInstance(obj, dict)
        self.assertEqual(obj["mouse"]["dx"], 1)
        self.assertEqual(obj["keys"], ["W"])

    def test_plain_text_between_json(self):
        raw = ('元数据 {"status":"ok","note":"hi"} 之后是动作 '
               '{"thought":"go","mouse":{"dx":5,"dy":0,"wheel":0},"keys":["A"]} 结束')
        obj = models._parse_json(raw)
        self.assertIsInstance(obj, dict)
        self.assertIn("mouse", obj)          # 选中了最像动作的候选

    def test_trailing_commas(self):
        raw = '{"thought":"go","mouse":{"dx":0,"dy":0,"wheel":0,},"keys":["W",],}'
        obj = models._parse_json(raw)
        self.assertIsInstance(obj, dict)
        self.assertEqual(obj["keys"], ["W"])

    def test_garbage_rejected(self):
        self.assertIsNone(models._parse_json("这不是 JSON，只是一句话。"))
        self.assertIsNone(models._parse_json(""))
        self.assertIsNone(models._parse_json("{" + '"foo"' + ":" + "1" + "}"))  # 无动作字段

    def test_garbage_action_rejected(self):
        # 解析成 dict 但没有任何动作字段 -> _norm_intent 必须拒绝
        self.assertIsNone(models._norm_intent({"foo": 1}))
        self.assertIsNone(models._norm_intent("纯文本"))


class NormIntentTests(unittest.TestCase):
    def test_illegal_keys_filtered(self):
        action = models._norm_intent({
            "thought": "x", "mouse": {}, "keys": ["W", "JUNK", "LB", "<<>>", "D"],
        })
        keys = [k for chunk in action["keys_33ms"] for k in chunk]
        self.assertIn("w", keys)
        self.assertIn("d", keys)
        self.assertIn("LB", keys)            # 鼠标键保留
        self.assertNotIn("JUNK", keys)
        self.assertNotIn("<<>>", keys)

    def test_named_and_arrow_keys(self):
        action = models._norm_intent({
            "thought": "x", "mouse": {}, "keys": ["shift", "Left", "ctrl", "Escape"],
        })
        keys = [k for chunk in action["keys_33ms"] for k in chunk]
        self.assertIn("Shift", keys)
        self.assertIn("Left", keys)
        self.assertIn("Ctrl", keys)
        self.assertIn("Escape", keys)

    def test_clamp_dxdy_wheel(self):
        action = models._norm_intent({
            "thought": "x", "mouse": {"dx": 9999, "dy": -9999, "wheel": 999}, "keys": [],
        })
        self.assertEqual(action["mouse"]["dx"], models.DXDY_LIMIT)
        self.assertEqual(action["mouse"]["dy"], -models.DXDY_LIMIT)
        self.assertEqual(action["mouse"]["wheel"], models.WHEEL_LIMIT)

    def test_empty_keys_not_fabricated(self):
        action = models._norm_intent({"thought": "x", "mouse": {"dx": 0, "dy": 0, "wheel": 0}})
        self.assertEqual(action["keys_33ms"], [])

    def test_second_norm_keeps_keys33ms(self):
        first = models._norm_intent({"thought": "go", "mouse": {}, "keys": ["W", "A"]})
        second = models._norm_intent(first)
        self.assertEqual(first["keys_33ms"], [["w"], ["a"]])
        self.assertEqual(second["keys_33ms"], first["keys_33ms"])  # 幂等，不被抹掉

    def test_thought_truncated_and_escaped(self):
        action = models._norm_intent({"thought": "x\n" * 400, "mouse": {}})
        self.assertLessEqual(len(action["thought"]), 200)
        self.assertNotIn("\n", action["thought"])


class DecideTests(unittest.TestCase):
    def test_ollama_keys_preserved(self):
        raw = '{"thought":"move","mouse":{"dx":1,"dy":2,"wheel":0},"keys":["W","A"]}'
        with mock.patch.object(models, "http_json", side_effect=fake_chat([raw])):
            r = models.decide_ollama(VISION, [], "go")
        self.assertIsNotNone(r["action"])
        self.assertEqual(r["action"]["keys_33ms"], [["w"], ["a"]])  # 键不被丢
        self.assertEqual(r["attempts"], 1)
        self.assertIsNone(r["parseError"])
        self.assertIsInstance(r["rawLen"], int)
        self.assertIsInstance(r["validationIssues"], list)

    def test_ollama_retry_on_parse_failure(self):
        bad = "抱歉，我只能输出纯文本，不能给动作"
        good = '{"thought":"ok","mouse":{"dx":0,"dy":0,"wheel":0},"keys":["D"]}'
        with mock.patch.object(models, "http_json", side_effect=fake_chat([bad, good])):
            r = models.decide_ollama(VISION, [], "go")
        self.assertEqual(r["attempts"], 2)
        self.assertIsNotNone(r["action"])
        self.assertEqual(r["action"]["keys_33ms"], [["d"]])
        self.assertIsNone(r["parseError"])

    def test_ollama_no_action_still_reports_error(self):
        bad = "无法给出动作"
        with mock.patch.object(models, "http_json", side_effect=fake_chat([bad, bad])):
            r = models.decide_ollama(VISION, [], "go")
        self.assertEqual(r["attempts"], 2)
        self.assertIsNone(r["action"])
        self.assertIsNotNone(r["parseError"])

    def test_mlx_action_compatible(self):
        def fake(url, payload=None, timeout=8):
            return {"action": {"thought": "x", "mouse": {"dx": 3, "dy": 0},
                               "keys_33ms": [["W"]]}, "extra": 1}

        with mock.patch.object(models, "http_json", side_effect=fake):
            r = models.decide_mlx([], "go")
        self.assertEqual(r["provider"], "mlx")
        self.assertEqual(r["action"]["mouse"]["wheel"], 0)     # 缺字段补齐
        self.assertEqual(r["action"]["keys_33ms"], [["W"]])     # 语义不变
        self.assertEqual(r["extra"], 1)                          # 原生字段保留
        self.assertEqual(r["attempts"], 1)

    def test_mlx_history_clipped_to_frames(self):
        """单帧滚动调用不得把累积历史发给 act_server（否则 500 history/frames mismatch）。"""
        seen = []

        def fake(url, payload=None, timeout=8):
            seen.append(payload)
            return {"action": {"thought": "x", "mouse": {"dx": 0, "dy": 0}}}

        with mock.patch.object(models, "http_json", side_effect=fake):
            models.decide_mlx(["f0"], "go", ["a0", "a1"])
            models.decide_mlx(["f0", "f1"], "go", ["a0", "a1"])
            models.decide_mlx(["f0"], "go", [])
        self.assertEqual(seen[0]["history"], [])          # 1 帧 → 0 条历史
        self.assertEqual(seen[1]["history"], ["a0"])      # 2 帧 → 最多 1 条历史
        self.assertEqual(seen[2]["history"], [])

    def test_text_model_refused(self):
        text_model = {"name": "text-only", "kind": "ollama", "vision": False}
        with self.assertRaises(ValueError):
            models.decide(text_model, [], "go")


if __name__ == "__main__":
    unittest.main(verbosity=2)
