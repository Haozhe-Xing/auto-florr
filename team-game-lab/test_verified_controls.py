import unittest
from unittest.mock import patch

import florr_actor
import team_live
import team_vision


class ControlTests(unittest.TestCase):
    def test_recompute_from_fresh_bounds(self):
        first=('start',100,130,100,30)
        fresh=('start',101,131,100,30)
        self.assertEqual(team_vision.verified_click(first,fresh,[151,150]),
                         dict(dx=0,dy=-4,keys=[['LB'],[]]))
        for other in [None,('cancel',100,130,100,30),('start',120,130,100,30)]:
            self.assertIsNone(team_vision.verified_click(first,other,[151,150]))

    @patch('team_live.florr_status.classify',return_value='playing')
    def test_no_continuation_on_modal_or_wait(self, classify):
        frames={'A':'frameA','B':'frameB'}
        plan=dict(roles={k:dict(task='play') for k in frames})
        self.assertTrue(team_live.can_continue(plan,frames))
        for state in ['afk','lobby','offline','unknown']:
            classify.side_effect=['playing',state]
            self.assertFalse(team_live.can_continue(plan,frames))
        classify.side_effect=None
        for task in ['wait','recover','ack','enter']:
            plan['roles']['A']['task']=task
            self.assertFalse(team_live.can_continue(plan,frames))

    def test_label_required_and_no_check_input(self):
        try:
            import cv2
            import numpy as np
        except ImportError:
            self.skipTest('actor requires OpenCV')
        import florr_status
        img=np.zeros((853,1384,3),dtype=np.uint8)
        img[440:485,620:765]=(70,190,80)
        self.assertIsNone(florr_actor.named_control(img,'enter','lobby','开始'))
        glyph=florr_status.labels()['start']
        h,w=glyph.shape
        img[445:445+h,640:640+w][glyph>0]=255
        self.assertIsNotNone(florr_actor.named_control(img,'enter','lobby','开始'))
        for state in ['offline','afk','unknown','playing']:
            self.assertIsNone(florr_actor.named_control(img,'enter',state,'开始'))
        self.assertIsNone(florr_actor.named_control(img,'enter','lobby','不要开始'))

    def test_experience_fill_under_overlay(self):
        try:
            import cv2
            import numpy as np
        except ImportError:
            self.skipTest('actor requires OpenCV')
        frame=np.zeros((160,250,3),dtype=np.uint8)
        for color in [(95,210,184),(107,239,211)]:
            frame[106:116,90:135]=color
            frame[106:116,110:117]=255
            self.assertEqual(team_live.experience_width(frame),45)

    @patch("florr_actor.log")
    @patch("florr_actor.named_control")
    @patch("florr_status.classify")
    @patch("team_runtime.infer")
    def test_click_only_for_reverified_control(self, infer, classify, control, log):
        from unittest.mock import MagicMock
        import sys
        button=('开始',620,441,145,46)
        live=MagicMock(pending={},feedback={},stats={'A':dict(calls=0,moves=0,attacks=0)},
                       plans=1,pointers={'A':[735,490]})
        plan=dict(strategy='solo',brief='进图',roles={'A':dict(task='enter',text='点击开始')})
        move=MagicMock(return_value={'A':dict(sent=True,cursor=[692,464])})
        image=MagicMock()
        image.imread.return_value.shape=(853,1384,3)
        with patch.dict(sys.modules,cv2=image):
            for state,second in [('afk',None),('lobby',None),('lobby',('开始',667,441,145,46))]:
                classify.side_effect=['lobby',state]
                control.side_effect=[button,second]
                florr_actor.turn(live,{'A':'before'},plan,lambda:{'A':'after'},move)
                move.assert_not_called()
            classify.side_effect=['lobby','lobby']
            control.side_effect=[button,button]
            florr_actor.turn(live,{'A':'before'},plan,lambda:{'A':'after'},move)
            self.assertEqual(move.call_args.args[0]['A'],
                dict(dx=-43,dy=-26,keys=[['LB'],[]],cursor=[735,490]))
            infer.assert_not_called()

    def test_steering_has_no_drift(self):
        action=dict(dx=-15,dy=-40,keys=[[]]*6)
        for x,y in [(500,200),(765,710)]:
            cmd=team_vision.radial_motion(action,[x,y],[1000,800])
            self.assertEqual((x+cmd['dx'],y+cmd['dy']),(485,360))
        for other in (None,dict(action,dx=0,dy=0),dict(action,keys=[['LB']])):
            self.assertIs(team_vision.radial_motion(other,[0,0],[1000,800]),other)
