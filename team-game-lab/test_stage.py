import unittest
import tempfile
from pathlib import Path
from unittest.mock import patch
import qwen_planner as q

class StageContract(unittest.TestCase):
    def test_keep_and_revise(self):
        for surface in ('adaptive:web:g','adaptive:window:g','agent-v1:g'):
            with self.subTest(surface=surface),tempfile.TemporaryDirectory() as tmp,patch.object(q,'CACHE',Path(tmp)):
                p=q.Planner(dict(name='G',id='g'),dict(id='mlx:lumine2'),'finish',surface)
                p.profile={'system':'rules','game':'G'}
                frame = q.CACHE / "frame"
                frame.write_bytes(b"fixture")
                if p.stages: p.stages.bind(p, {})
                with patch.object(q,'ask') as ask:
                    for stage,task,expected in [('start','A','A'),('continue','B','A'),('revise','C','C')]:
                        ask.return_value=dict(task=task,stage=stage,evidence=task,control='native',answer='无')
                        p._refresh(frame,'{}')
                        self.assertIn(q.STAGE_POLICY,ask.call_args.args[0])
                        self.assertEqual((p.task,p.evidence),(expected,expected))
                    self.assertEqual(p.version,2)
