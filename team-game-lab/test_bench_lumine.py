import unittest
from score_lumine import measure


def act(dx=0,dy=0,key=None):
    return dict(mouse=dict(dx=dx,dy=dy,wheel=0),keys_33ms=[[key] if key else []]+[[]]*5)


class ScoreTests(unittest.TestCase):
    def test_no_credit_for_empty_or_wrong_direction(self):
        ref = act(key='Right')
        for prediction in (None,act(),act(key='Down')):
            self.assertFalse(measure(dict(game='lights',reference=ref,predicted=prediction))['match'])
        self.assertEqual(measure(dict(game='lights',reference=ref,predicted=act()))['idle'],1)

    def test_click_needs_both_button_and_position(self):
        ref = act(90,100,'LB')
        for prediction in (act(90,100),act(key='LB'),act(90,100,'RB')):
            self.assertFalse(measure(dict(game='target',reference=ref,predicted=prediction))['match'])
        self.assertTrue(measure(dict(game='target',reference=ref,predicted=act(85,103,'LB')))['match'])
        self.assertFalse(measure(dict(game='dock',reference=ref,predicted=act(85,103,'LB')))['match'])
