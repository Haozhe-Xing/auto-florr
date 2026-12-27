import unittest
from unittest.mock import Mock, patch
import team_vision as vision


class VisionTests(unittest.TestCase):
    def test_click_requires_actor_and_stays_in_button(self):
        box = (200,180,80,24)
        self.assertIsNone(vision.click_point({},box))
        self.assertIsNone(vision.click_point(dict(keys_33ms=[['RB']]),box))
        action = dict(keys_33ms=[['LB']],mouse=dict(dx=12,dy=2))
        self.assertEqual(vision.click_point(action,box),(206,181))
        action['mouse']['dy'] = 70
        self.assertIsNone(vision.click_point(action,box))

    @patch('team_vision.button')
    @patch('team_vision.propose')
    def test_only_assigned_actor_can_enter(self,propose,button):
        frames = dict(A='arena',B='lobby')
        plan = dict(strategy='hold',brief='等待 B 进场',roles=dict(
            A=dict(task='play',text='在场'),B=dict(task='enter',text='开始',focus='wide')))
        live = Mock(feedback={},stats={k:dict(calls=0,moves=0) for k in frames})
        click,move = Mock(),Mock()
        box = (200,180,80,24)
        for point,now in [(None,box),((200,180),None),((200,180),(201,180,81,25))]:
            propose.return_value = point
            button.side_effect = [box,now]
            vision.turn(live,frames,plan,lambda:frames,click,move)
            propose.assert_called_with('B','lobby','enter',box,'wide')
        click.assert_called_once_with(dict(B=(200,180)))
        move.assert_not_called()
        self.assertEqual(live.stats['A']['calls'],0)

    def test_wait_does_not_click(self):
        live = Mock(feedback={},stats=dict(A=dict(moves=0)))
        click,move = Mock(),Mock()
        vision.turn(live,dict(A='unknown'),dict(strategy='hold',brief='观察',
            roles=dict(A=dict(task='wait',text='加载中'))),Mock(),click,move)
        click.assert_not_called()
        move.assert_not_called()
