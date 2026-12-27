import unittest

from export_games import encode, verified


class DataTests(unittest.TestCase):
    def test_six_slices_and_relative_click(self):
        result = encode(dict(click=[11,25]),[17,20])
        self.assertEqual(result.count('<|action_sep|>'),6)
        self.assertTrue(result.startswith('<|action_start|>-6 5 0'))
        self.assertTrue(result.endswith(' LB<|action_end|>'))
        self.assertEqual(encode(dict(drag=[1,2,11,12]),[1,2]).count(' LB'),6)
        self.assertIn(' Down<|action_sep|>',encode(dict(key='ArrowDown'),[0,0]))

    def test_passive_score_is_not_an_action(self):
        row = dict(before=dict(score=10,msg='',lane=2,danger=[300,300,80,90,100]),
                   action=None,after=dict(score=25,msg='',lane=2))
        self.assertFalse(verified('runner',row))
        row['action'] = dict(key='ArrowUp')
        self.assertFalse(verified('runner',row))
        row['after']['lane'] = 1
        self.assertTrue(verified('runner',row))
        row['after']['msg'] = 'CRASH'
        self.assertFalse(verified('runner',row))

    def test_mine_success_requires_visible_evidence(self):
        row = dict(before=dict(score=1,board=[1,None],msg=''),action=dict(index=1),
                   after=dict(score=2,board=[1,1],msg=''))
        self.assertFalse(verified('mine',row))
        row['before']['board'][0] = 0
        self.assertTrue(verified('mine',row))

    def test_light_must_move_closer(self):
        row = dict(before=dict(score=1,cursor=0,lit=[2],msg=''),action=dict(key='ArrowRight'),
                   after=dict(score=1,cursor=1,msg=''))
        self.assertTrue(verified('lights',row))
        row['after']['cursor'] = 5
        self.assertFalse(verified('lights',row))
