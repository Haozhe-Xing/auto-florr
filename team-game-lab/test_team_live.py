import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import team_hunt as hunt
import team_plan as plan
from team_live import Live


class MultiTests(unittest.TestCase):
    @patch('qwen_planner.send_plan')
    def test_all_views_in_one_strategy(self, send):
        with tempfile.TemporaryDirectory() as tmp:
            frames = {k:Path(tmp)/k for k in 'ABCDEF'}
            for k,path in frames.items():
                path.write_bytes(b'\x89PNG\r\n\x1a\n'+k.encode())
            send.return_value = dict(dict.fromkeys(frames,'ready'),shared=False,strategy='solo')
            result = plan.strategy(frames,'训练',battle='live')
            self.assertEqual(result['roles'],dict.fromkeys(frames,'solo'))
            send.assert_called_once()
            self.assertEqual(len(send.call_args.args[0]['messages'][1]['content']),13)
            send.return_value['F']='blocked'
            self.assertEqual(plan.strategy(frames,'训练',battle='live')['strategy'],'hold')

    @patch('team_hunt.observe')
    @patch('team_motion.locate')
    def test_visible_pair_plus_third(self, locate, observe):
        def view(dx):
            return dict(own=(692,427),peer=(692+dx,427),scale=1,delta=(dx,0))
        locate.side_effect = [[view(180)],[view(-180)],None]
        observe.side_effect = [([],21),([],22),([(600,160)],29)]
        _,_,links,goals = hunt.group_goals(dict(A='a',B='b',C='c'))
        self.assertEqual(links,dict(A='B',B='A'))
        self.assertEqual(goals['C']['delta'],(-92,-267))
        self.assertEqual(goals['B']['delta'],(-180,0))

    @patch('team_live.telemetry',side_effect=lambda path,state:dict(xp=int(path)))
    def test_live_cards(self,_):
        cam=Mock()
        cam.read.return_value = dict(A='20',B='40',C='50')
        cam.states = dict.fromkeys('ABC','playing')
        live = Live(cam,Mock(),Mock(),'ABC')
        live.read()
        cam.read.return_value['C']='60'
        sample=live.read()
        self.assertEqual(sample['roles'],3)
        self.assertEqual(sample['players']['C']['delta'],10)
        self.assertEqual(sample['players']['A']['delta'],0)
        live.move.assert_not_called()

    @patch('qwen_planner.send_plan')
    @patch('guide_lookup.fetch')
    def test_training_notes_only_in_live_plan(self, fetch, send):
        fetch.return_value = 'Florr.io\nMovement Controls: mouse\nUnrelated advertisement'
        guide = plan.training_guide()
        self.assertEqual(guide['notes'], ['Movement Controls: mouse'])
        send.return_value = dict(A='ready',B='ready',shared=True,strategy='hunt')
        with tempfile.TemporaryDirectory() as tmp:
            f = Path(tmp)/'frame'
            f.write_bytes(b'\x89PNG\r\n\x1a\n')
            for battle in ('live', True):
                plan.strategy(dict(A=f,B=f),'打怪',battle=battle,guide=guide)
                content = send.call_args.args[0]['messages'][-1]['content']
                self.assertEqual('Movement Controls' in content[0]['text'], battle=='live')
        fetch.return_value = None
        self.assertEqual(plan.training_guide(), {})
