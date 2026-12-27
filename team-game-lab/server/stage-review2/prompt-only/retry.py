import sys,json
from pathlib import Path
sys.path.append('/Applications/AutoPlay.app/Contents/Resources')
import second
r=json.load(open('result.json'))
r['second']=second.live_decision(dict(A='A.png',B='B.png'),r['guide'],r['history'])
print(r['second'])
Path('results.json').write_text(json.dumps(r,ensure_ascii=False,indent=2))
