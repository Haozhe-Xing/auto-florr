from pathlib import Path
from unittest.mock import patch
import tempfile,os,json,time
import qwen_planner as q,stage_store as s
from types import SimpleNamespace
with tempfile.TemporaryDirectory() as tmp:
 root=Path(tmp)
 q.CACHE=root
 frame=root/'img'
 frame.write_bytes(b'frame')
 game=dict(id='g',name='test')
 def start(goal,view='adaptive:web:g',version='1'):
    p=q.Planner(game,dict(id='mlx:lumine2'),goal,view)
    p.update(frame,json.dumps(dict(gameVersion=version,hud='X 0')))
    return p
 def vote(*args):
    return dict(stage='advance',route='test',task='test',mission='test',assessment='test',control='native',evidence='score',system='test',answer='无',sources='无')
 with patch.dict(os.environ,AUTOPLAY_RESEARCH='0'),patch.object(q,'ask',vote),patch.object(s.urllib.request,'urlopen',side_effect=AssertionError()):
    p=start('[save=a] goal')
    assert p.version==1 and p.stages.events[-1]['stage']=='start'
    p=start('[resume=a] goal')
    assert p.stages.events[-1]['stage']=='continue' and len(p.stages.events)==2
    for goal,ver in [('[resume=a] goal','2'),('[resume=a] other','1'),('[resume=b] goal','1')]:
        try:start(goal,version=ver)
        except ValueError:pass
        else:raise AssertionError()
    frame.write_bytes(b'changed')
    p=start('[resume=a] goal')
    assert p.stages.events[-1]['stage']=='advance'
    assert not p.stages.guide
    assert start('new').stages.path!=p.stages.path
 import io
 def feed(*args,**kw):
    return io.BytesIO(b'<rss><channel><item><link>https://example.org/</link><title>version 1.2</title></item></channel></rss>')
 with patch.object(s.urllib.request,'urlopen',side_effect=feed) as req:
    assert s.research(root,'g','1.2','t')['items'][0]['match']=='mentioned'
    assert s.research(root,'g','1.2','t')['status']=='cached' and req.call_count==1
    assert s.research(root,'g','1.3','t')['items'][0]['match']=='different'
    with patch.object(s.time,'time',return_value=time.time()+21601):
        assert s.research(root,'g','1.2','t')['status']=='fresh'
 print('CHECKS OK')
