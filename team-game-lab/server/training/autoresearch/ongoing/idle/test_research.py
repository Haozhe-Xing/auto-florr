from watch import serving_other
import sys,json,collections
from pathlib import Path
home=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(home))
from advise import validate
def endpoint(a,b,p):
 return f'tcp4 0 0 127.0.0.1.{a} 127.0.0.1.{b} ESTABLISHED 0 0 0 0 node:{p}\n'
s=endpoint(8910,50001,90)+endpoint(50001,8910,44)
assert not serving_other(s,'44 43\n43 42',42)
assert serving_other(s,'44 41',42)
assert serving_other(s+endpoint(8910,50000,90),'44 42',42)
assert serving_other(s,'',-1)
a=dict(priority=['mine','coord'],epochs=3,rank=4,lr=.0001,kl=.1,idea='a')
assert validate(json.dumps({'params':a}))==a
for patch in [dict(epochs=True),dict(priority=[]),dict(kl=float('nan')),dict(lr=1),dict(rank=5),dict(idea='')]:
 try:validate(json.dumps(dict(a,**patch)))
 except ValueError:continue
 raise AssertionError(patch)
stats=collections.Counter()
for f in home.glob('runs/sample-*/agent-response.json'):
 try:validate(json.load(open(f))['result'])
 except ValueError as exc:stats[str(exc)]+=1
 else:stats['ok']+=1
print(stats)
import tempfile
from unittest.mock import patch
import advise
with tempfile.TemporaryDirectory() as tmp:
 d=Path(tmp)
 (d/'runs').mkdir()
 def reply(cfg):return json.dumps([dict(result=json.dumps(cfg))]).encode()
 with patch('advise.subprocess.check_output',side_effect=[reply({}),reply(dict(params=a))]) as call:
    assert advise.propose(d,d,[],42)==a and call.call_count==2
 with patch('advise.subprocess.check_output',return_value=reply({})) as call:
    try:advise.propose(d,d,[],43)
    except advise.InvalidProposal:assert call.call_count==2
    else:raise AssertionError('invalid proposal accepted')
print('retry, skip, validation, connection ownership OK')
