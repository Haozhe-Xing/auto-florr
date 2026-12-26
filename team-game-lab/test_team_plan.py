import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import team_plan as pair


def response():
    return dict(shared=True, strategy='按对方提示行动',
                A=dict(state='ready', observation='路口', action='left'),
                B=dict(state='ready', observation='草地', action='right'))


class TeamTest(unittest.TestCase):
    @patch.dict(os.environ, AUTOPLAY_QWEN='1')
    @patch('qwen_planner.send_plan', return_value=response())
    def test_one_request_and_stable_order(self, request):
        with tempfile.TemporaryDirectory() as temp:
            frames = {k:Path(temp)/k for k in ('B','A')}
            for k,p in frames.items():
                p.write_bytes(b'\x89PNG\r\n\x1a\n'+k.encode())
            result = pair.plan(frames, '训练', dict(score=3))
        request.assert_called_once()
        content = request.call_args.args[0]['messages'][1]['content']
        self.assertIn('score', content[0]['text'])
        self.assertEqual([content[i]['text'] for i in [1,3]], ['视角 A','视角 B'])
        self.assertNotEqual(content[2]['image_url'], content[4]['image_url'])
        self.assertEqual(result['actions'], {'A':'left','B':'right'})

    def test_no_shared_goal_or_incomplete_observation(self):
        for slot, state in [('A','blocked'), ('B','uncertain'), (None,None)]:
            r = response()
            if slot:
                r[slot]['state'] = state
            else:
                r['shared'] = False
            self.assertEqual(pair.validate(r), dict(A='wait',B='wait'))

    def test_invalid_or_missing_input_rejects_batch(self):
        r = response()
        r['A']['action'] = 'Enter'
        with self.assertRaises(ValueError):
            pair.validate(r)
        with self.assertRaises(ValueError):
            pair.validate(dict(shared=True,B=r['B']))
        with self.assertRaises(ValueError):
            pair.validate(dict(response(),shared='true'))
