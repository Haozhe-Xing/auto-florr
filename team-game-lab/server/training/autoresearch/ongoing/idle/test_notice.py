import tempfile,json,unittest
from unittest.mock import patch
from pathlib import Path
import notice
class TestNotice(unittest.TestCase):
 def test_only_future_verified_once(self):
    with tempfile.TemporaryDirectory() as tmp,patch.object(notice,'home',Path(tmp)),patch.object(notice,'gateway',Path(tmp)),patch.object(notice,'recipient',return_value='fixture'),patch.object(notice,'call') as send:
        p=Path(tmp)
        (p/'idle').mkdir()
        notice.save(p/'idle/recipient.json',dict(after=1,recipient='mock'))
        notice.save(p/'state.json',dict(adapters=dict(imessage=dict(recentReplies=[]))))
        for name in ['001','002','sample-300002']:
            r=p/'runs'/name
            r.mkdir(parents=True)
            notice.save(r/'report.json',dict(status='rejected',feedback=dict(latency=dict(base=[1],candidate=[2]),scores={})))
            if name!='002':(r/'verified.ok').touch()
        notice.flush()
        send.assert_not_called()
        (p/'runs/002/verified.ok').touch()
        notice.flush();notice.flush()
        send.assert_called_once()
        self.assertIn('002',send.call_args.args[1]['text'])
        self.assertEqual(send.call_args.args[1]['chatId'],'fixture')
if __name__=='__main__':unittest.main()
