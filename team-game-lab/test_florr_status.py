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
