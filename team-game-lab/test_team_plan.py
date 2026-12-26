import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import team_plan as pair
import team_motion as motion


def response(**overrides):
    return dict(dict(shared=True, strategy='regroup', A='ready', B='ready'), **overrides)


def view(dx, dy):
    return dict(own=(700, 430), peer=(700+dx, 430+dy), delta=(dx, dy), scale=1)


def action(dx, dy):
    return dict(sec=.2, action=dict(mouse=dict(dx=dx, dy=dy), keys_33ms=[[]]))


class TeamTest(unittest.TestCase):
    @patch.dict(os.environ, AUTOPLAY_QWEN='1')
    @patch('qwen_planner.send_plan', return_value=response())
    @patch('team_runtime.models.decide_mlx', side_effect=lambda *a,**kw: action(-30,100) if ":8909/" in kw["endpoint"] else action(20,-80))
    @patch('team_motion.locate', side_effect=[view(-65,170), view(65,-170)])
    def test_one_strategy_fresh_frames_two_executors(self, locate, decide, request):
        with tempfile.TemporaryDirectory() as temp:
            frames = {k:Path(temp)/k for k in ('B','A')}
            for k,p in frames.items():
                p.write_bytes(b'\x89PNG\r\n\x1a\n'+k.encode())
            latest = {k:p.with_suffix('.new') for k,p in frames.items()}
            result = pair.plan(frames, '训练', dict(score=3), refresh=lambda:latest)
        request.assert_called_once()
        body = request.call_args.args[0]
        content = body['messages'][1]['content']
        self.assertIn('score', content[0]['text'])
        self.assertEqual([content[i]['text'] for i in [1,3]], ['视角 A','视角 B'])
        self.assertNotEqual(content[2]['image_url'], content[4]['image_url'])
        schema = body['response_format']['json_schema']['schema']
        self.assertEqual(set(schema['properties']), {'shared','strategy','A','B'})
        self.assertCountEqual([c.args[0] for c in decide.call_args_list],
                         [[str(latest[k].resolve())] for k in 'AB'])
        self.assertEqual(result['actions']['A'], dict(dx=-30, dy=100))
        self.assertEqual(result['actions']['B'], dict(dx=20, dy=-80))

    def test_no_shared_goal_or_incomplete_observation(self):
        for change in [dict(A='blocked'), dict(B='uncertain'), dict(shared=False)]:
            self.assertEqual(pair.validate(response(**change))['roles'], dict(A='hold', B='hold'))

    def test_reject_low_level_fields(self):
        for r in (response(action='Enter'), response(strategy='right'), response(shared='true'),
                  response(A=dict(action='left')),response(strategy='exchange')):
            with self.assertRaises(ValueError):
                pair.validate(r)

    @patch('team_runtime.models.decide_mlx', return_value=action(0,-80))
    @patch('team_motion.locate', side_effect=[view(-65,170), view(65,-170)])
    def test_wrong_direction_never_sent(self, locate, decide):
        result = motion.decide(dict(A='a',B='b'),pair.validate(response())['roles'])
        self.assertEqual(result['actions'], dict(A='wait', B='wait'))
        self.assertEqual(decide.call_count, 3)

    @patch('team_runtime.models.decide_mlx', return_value=action(0,-80))
    @patch('team_motion.locate', side_effect=[view(-65,170), view(65,-170)])
    def test_anchor_skips_inference(self, locate, decide):
        result = motion.decide(dict(A='a',B='b'),pair.validate(response(strategy='anchor_A'))['roles'])
        self.assertEqual(result['actions']['A'], 'wait')
        self.assertEqual(result['actions']['B']['dy'], -80)
        decide.assert_called_once()

    def test_duplicate_view_and_close_formation(self):
        self.assertFalse(motion.paired(dict(A=view(60,170), B=view(60,170))))
        self.assertFalse(motion.paired(dict(A=None, B=view(60,170))))
        self.assertFalse(motion.approaching((1,2),view(35,40)))
        self.assertFalse(motion.approaching((0,0),view(35,140)))
        self.assertIsNone(motion.proposal(dict(mouse=dict(dx=1,dy=4),keys_33ms=[['LB']]),view(35,140)))

class ExecutionTest(unittest.TestCase):
    @patch('team_ego.team_plan.strategy', return_value={'strategy':'regroup',
                                                      'roles':dict(A='approach',B='approach')})
    @patch('team_ego.team_motion.decide', return_value={'actions':dict(
        A=dict(dx=-10,dy=80), B=dict(dx=10,dy=-70))})
    @patch('team_ego.team_motion.locate')
    def test_freshness_gate(self, locate, decide, strategy):
        from unittest.mock import Mock
        import team_ego
        def pair_at(y):
            return [dict(view(0,d),size=(1400,860)) for d in (y,-y)]
        for y, expected in [(170,True),(-170,False),(60,False)]:
            locate.side_effect = pair_at(170)+pair_at(y)
            capture = Mock(return_value=dict(A='A',B='B'))
            move = Mock()
            report = team_ego.step(capture, move, '集合', True)
            self.assertEqual(capture.call_count, 3)
            self.assertEqual(move.called, expected)
            self.assertEqual(report['applied'], expected)

    @patch('team_ego.team_plan.strategy', return_value={'strategy':'hold'})
    def test_hold_has_no_side_effect(self, strategy):
        from unittest.mock import Mock
        import team_ego
        capture,move = Mock(),Mock()
        self.assertFalse(team_ego.step(capture,move,'会合',True)['applied'])
        capture.assert_called_once()
        move.assert_not_called()


class ProfileIsolationTest(unittest.TestCase):
    def test_other_florr_page_blocks_only_same_profile(self):
        import team_ego
        import subprocess
        import shutil
        if not shutil.which('node'):
            self.skipTest('Node.js required')
        script = """
const profiles = async()=>['A','B'].map(id=>({id,name:'Florr '+id}));
const listTaskSpaces = async()=>[
 {id:1,profileId:'A',name:'Duo A'}, {id:2,profileId:'B',name:'Duo B'},
 {id:3,profileId:process.argv[1],name:'game',recentTabTitles:['florr.io']}];
const data={cleanup:process.argv[2]==='cleanup'};
(async()=>{""" + team_ego.PREPARE + """})().catch(()=>process.exitCode=1);"""
        for profile,mode,code in [('A','play',1),('B','play',1),('C','play',0),('A','cleanup',0)]:
            result = subprocess.run(['node','-e',script,profile,mode],capture_output=True,text=True)
            self.assertEqual(result.returncode,code,result.stderr)
            if code:
                self.assertIn('FLORR_BUSY '+profile+' 3',result.stdout)
