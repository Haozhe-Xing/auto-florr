import tempfile
from pathlib import Path
import unittest
from unittest.mock import Mock, patch

import florr_status as status


class StatusTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        for p in [patch.object(status,'STATUS',Path(tmp.name)/'duo.json'),
                  patch.object(status,'classify',side_effect=lambda path:path),
                  patch('time.sleep')]:
            p.start()
            self.addCleanup(p.stop)
        self.start = Mock()

    def monitor(self, *states):
        return status.Monitor(Mock(side_effect=[dict(A='playing',B=v) for v in states]), self.start)

    @patch('florr_status.approve',return_value=True)
    def test_only_lobby_user_reenters(self,approve):
        m = self.monitor('afk','afk','lobby','lobby','playing','lobby')
        self.assertEqual(m.check()['B'],'playing')
        self.assertIn('重进',status.snapshot()['message'])
        with self.assertRaises(status.Stopped):
            m.check()
        self.start.assert_called_once_with(['B'])
        approve.assert_called_once()

    @patch('florr_status.approve',return_value=True)
    def test_change_before_click(self,approve):
        for screen in ['offline','unknown','afk','playing']:
            with self.assertRaises(status.Stopped):
                self.monitor('lobby',screen).check()
        self.start.assert_not_called()

    @patch('florr_status.approve',return_value=False)
    def test_no_input_on_refusal_timeout_or_disconnect(self,approve):
        for screen in ['lobby','offline','unknown','afk']:
            m = self.monitor(screen)
            m.deadline = -1
            with self.assertRaises(status.Stopped):
                m.check()
            self.assertEqual(status.snapshot()['states']['B'],screen)
        self.start.assert_not_called()

    def test_manual_resume(self):
        m = self.monitor('afk','playing')
        self.assertEqual(m.check()['B'],'playing')
        self.assertEqual(m.generation,1)
        self.start.assert_not_called()

    @patch('florr_status.panel_bytes',return_value=b'same')
    @patch('florr_status.read_disconnect')
    @patch('florr_status.approve',return_value=True)
    def test_idle_acknowledgement(self,approve,read,panel):
        read.return_value = dict(title='连接已断开',reason='你太久没有操作。',button='确定')
        m = self.monitor('offline','offline','lobby','lobby','playing','offline')
        self.assertEqual(m.check()['B'],'playing')
        self.assertIn('弹窗已关闭',m.feedback['B'])
        with self.assertRaises(status.Stopped):
            m.check()
        self.assertEqual(self.start.call_args_list,[unittest.mock.call(['B'],reconnect=True),
                                                    unittest.mock.call(['B'])])

    @patch('florr_status.panel_bytes',side_effect=[b'a',b'a',b'b'])
    @patch('florr_status.read_disconnect')
    def test_refuse_other_disconnect_or_changed_panel(self,read,panel):
        for reason in ('重复登录','你太久没有操作。'):
            read.return_value = dict(title='连接已断开',reason=reason,button='确定')
            with self.assertRaises(status.Stopped):
                self.monitor('offline','offline').check()
        self.start.assert_not_called()

    @patch('florr_status.panel_bytes',return_value=b'same')
    @patch('florr_status.read_disconnect',return_value=dict(
        title='连接已断开',reason='你太久没有操作。',button='确定'))
    @patch('florr_status.approve',return_value=True)
    @patch('florr_status.time.monotonic')
    def test_rearm_after_stable_gameplay(self,clock,approve,read,panel):
        outage = ['offline','offline','lobby','lobby','playing']
        m = self.monitor(*outage,'playing','playing',*outage)
        clock.return_value = 100
        m.check()
        clock.return_value = 159
        m.check()
        self.assertIn('B',m.recovered)
        clock.return_value = 160
        m.check()
        self.assertFalse(m.recovered | m.attempted)
        self.assertEqual(m.check()['B'],'playing')
        self.assertEqual(read.call_count,2)
        self.assertEqual(approve.call_count,2)
        self.assertEqual(self.start.call_count,4)

    @patch('florr_status.time.monotonic')
    def test_time_offline_does_not_rearm(self,clock):
        m = self.monitor('playing','offline')
        m.recovered.add('B')
        clock.return_value = 1
        m.check()
        clock.return_value = 300
        with self.assertRaisesRegex(status.Stopped,'暂停重试'):
            m.check()
        self.start.assert_not_called()
