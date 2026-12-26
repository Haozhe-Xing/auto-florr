import unittest
from unittest.mock import Mock,patch
import mc_controller as mc
import qwen_planner as q
import desktop_play as dp

class FeedbackTests(unittest.TestCase):
    def test_planning_requires_opt_in(self):
        with patch.dict(q.os.environ, {}, clear=True), patch.object(q, "ask") as ask:
            planner = q.Planner({"id":"mc","name":"Minecraft"},{"id":"mlx:lumine2"},"wood")
            self.assertEqual(planner.update("frame"), "wood")
            ask.assert_not_called()

    def test_pickup_overrides_stale_dig(self):
        task=q.align_task("继续寻找树干并挖掘","当前阶段必须是：拾取附近掉落原木。")
        self.assertIn("自动拾取",task)
        self.assertNotIn("挖掘",task)

    def test_bad_key_retry(self):
        with patch.object(q,"_request_json",side_effect=[{"":"Minecraft"},{"game":"Minecraft","query":"wood","same":False}]) as ask:
            self.assertEqual(q.ask("启动目标 Minecraft","unused")["game"],"Minecraft")
            self.assertEqual(ask.call_count,2)

    def test_stale_task_not_reused_in_sync(self):
        planner=q.Planner({"id":"mc","name":"Minecraft"},{"id":"mlx:lumine2"},"wood")
        planner.enabled=True
        planner.profile={"game":"Minecraft","system":"rules"}
        planner.task="old"
        with patch.object(q,"ask",return_value={"task":"pickup"}) as ask:
            self.assertIn("pickup",planner.update("frame","logs=42",sync=True))
            self.assertIn("logs=42",ask.call_args.args[0])

    def test_wood_action_forwarded(self):
        ctrl=Mock()
        ctrl._request.return_value={"type":"woodResult","phase":"look","source":"lumine2"}
        action={"mouse":{"dx":15}}
        mc.Controller.harvest_wood(ctrl,action)
        ctrl._request.assert_called_once_with({"type":"wood","action":action},timeout=24)

    def test_failure_not_counted(self):
        ctrl=Mock()
        ctrl._request.return_value={"type":"woodResult","phase":"failed","reason":"offline"}
        with self.assertRaisesRegex(RuntimeError,"offline"):
            mc.Controller.harvest_wood(ctrl,{})

    def test_noop_is_not_key(self):
        row=dp._base_row(0,"frame",{},{"keys_33ms":[[]]*6})
        row["commands"]=[{"source":"idle-assist"}]
        self.assertEqual(dp._base_summary("r",{"name":"mc"},{"id":"mlx"},Mock(steps=1),[row])["withKeys"],0)
