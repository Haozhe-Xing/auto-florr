import math
import unittest
from unittest.mock import patch

import team_mc as mc
import team_vision as vision


def corridor(yaw=0):
    blocks = []
    for z in (-3,-2,-1,1,2,3):
        for y in (-1,0,1):
            name = 'stone' if y == -1 else 'air'
            blocks.append(dict(x=0,y=y,z=z,name=name))
    return dict(blocks=blocks,yaw=yaw)


class ExplorationTests(unittest.TestCase):
    def test_unknown_or_blocked_is_not_a_route(self):
        self.assertEqual(mc.destinations({}),[])
        state = corridor()
        for b in state['blocks']:
            if b['y']==1 and b['z']<0:
                b['name']='dirt'
        self.assertEqual(mc.destinations(state),['后方连续3格空地'])
        self.assertEqual(mc.destinations(state,'前'),['后方连续3格空地'])
        state['yaw']=math.pi/2
        self.assertEqual(mc.destinations(state),['左方连续3格空地'])

    def test_no_immediate_reversal_or_fake_progress(self):
        self.assertEqual(mc.destinations(corridor(),'后'),['后方连续3格空地'])
        a=dict(x=1,z=2)
        b=dict(x=4,z=6)
        self.assertEqual(mc.displacement(a,b),5)
        self.assertEqual(mc.displacement(a,a),0)
        self.assertIsNone(mc.displacement(None,b))
        step=dict(roles=dict(A=dict(task='play',text='前方连续3格空地')),
                  start=dict(A=a),end=dict(A=a))
        self.assertIsNone(mc.last_direction([step],'A'))

    @patch('team_mc.qwen.send_plan')
    def test_stale_goal_rejected(self,send):
        send.return_value=dict(A=dict(task='play',text='钻进墙洞'))
        self.assertEqual(mc.plan(dict(A=dict(state=corridor(),path=__file__)),[])['A']['task'],'wait')
        send.return_value=dict(A=dict(task='play',text='后方连续3格空地'))
        self.assertEqual(mc.plan(dict(A=dict(state=corridor(),path=__file__)),[])['A']['task'],'play')


class ModelTests(unittest.TestCase):
    @patch('team_runtime.infer')
    def test_lobby_prompt_never_generates_a_click_on_its_own(self,infer):
        infer.return_value=dict(action=dict(keys_33ms=[[]]*6))
        role=dict(task='enter',text='进入游戏')
        response=vision.predict('B','page.png',role,game='florr',pointer=[120,70])
        self.assertFalse(any(response['action']['keys_33ms']))
        self.assertFalse(infer.call_args.kwargs['adaptive'])
        self.assertIn('LB',response['actor_prompt'])

    @patch('team_runtime.infer')
    def test_florr_hints_are_game_local(self,infer):
        infer.return_value=dict(action={})
        role=dict(task='play',text='点亮目标')
        response=vision.predict('A','p.png',role,pointer=[10,10],previous='模型未输出输入')
        self.assertNotIn('花朵',response['actor_prompt'])
        self.assertEqual(infer.call_count,1)

    @patch('team_runtime.infer')
    def test_only_retry_empty_gameplay_once(self,infer):
        infer.return_value=dict(action=dict(keys_33ms=[[]]*6))
        role=dict(task='play',text='攻击蜜蜂')
        response=vision.predict('A','p.png',role,game='florr',pointer=[10,10],previous='模型未输出输入')
        self.assertEqual(infer.call_count,2)
        self.assertFalse(any(response['action']['keys_33ms']))
