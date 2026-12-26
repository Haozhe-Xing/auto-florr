import unittest
from unittest.mock import Mock, patch

import team_hunt as hunt
from team_plan import validate


class HuntTests(unittest.TestCase):
    def test_battle_is_opt_in(self):
        result = dict(A='ready', B='ready', shared=True, strategy='hunt')
        with self.assertRaises(ValueError):
            validate(result)
        self.assertEqual(validate(result, battle=True)['strategy'], 'hunt')
        result['B'] = 'blocked'
        self.assertEqual(validate(result, battle=True)['strategy'], 'hold')

    def test_reciprocal_target(self):
        view = dict(own=(690,420), delta=(30,40))
        self.assertEqual(hunt.common([(902,600),(300,500)], [(870,560)], view), [(902,600)])
        self.assertEqual(hunt.common([(902,600)], [(902,600)], view), [])

    @patch('team_plan.strategy', return_value=dict(strategy='hunt'))
    @patch('team_motion.locate')
    @patch('team_hunt.observe')
    @patch('team_hunt.suggest', side_effect=lambda slot,*args:dict(dx=120 if slot=='A' else 95,dy=0))
    def test_refresh_and_stop(self, suggest, observe, locate, strategy):
        def view(x):
            return dict(own=(690,420), delta=(x,0), scale=1, size=(1384,853))
        locate.side_effect = [[view(50)],[view(-50)]]*2 + [None,None]*3
        observe.side_effect = [([(900,420)],20), ([(850,420)],22)]*2
        move = Mock()
        result = hunt.trial(lambda:dict(A='a', B='b'), move, 10)
        self.assertEqual(result['moves'],1)
        self.assertEqual(result['attacks'],1)
        move.assert_called_once()
        self.assertEqual(move.call_args.args[0],dict(A=dict(dx=120,dy=0), B=dict(dx=95,dy=0)))
        self.assertEqual(observe.call_count,4)
        self.assertCountEqual([c.args[:2] for c in suggest.call_args_list], [('A','a'),('B','b')])

    @patch('team_plan.strategy', return_value=dict(strategy='hunt'))
    @patch('team_motion.locate')
    @patch('team_hunt.observe', return_value=([],21))
    @patch('team_hunt.suggest', return_value=dict(dx=100,dy=0))
    def test_regroup_and_recheck_after_inference(self, suggest, observe, locate, strategy):
        def pair(x):
            return [[dict(own=(690,420), delta=(d,0), scale=1, size=(1384,853))] for d in (x,-x)]
        locate.side_effect = pair(200) + pair(180) + pair(75) + [None,None]*3
        move = Mock()
        result = hunt.trial(lambda:dict(A='a', B='b'), move, 10)
        self.assertEqual(result['moves'], 1)
        self.assertEqual(move.call_args_list[0].args[0], dict(A=suggest.return_value,B='wait'))
        self.assertEqual(move.call_args_list[1].args[0], dict(A='wait', B='wait'))

    @patch('team_motion.locate')
    def test_bystander_requires_unique_match(self, locate):
        peer = dict(delta=(100,0),scale=1)
        other = dict(delta=(450,0),scale=1)
        b = dict(delta=(-100,0),scale=1)
        locate.side_effect = [[peer,other],[b],[peer,other],[b,dict(delta=(-450,0),scale=1)]]
        self.assertEqual(hunt.match(dict(A='a',B='b'))['A'],peer)
        self.assertIsNone(hunt.match(dict(A='a',B='b')))
