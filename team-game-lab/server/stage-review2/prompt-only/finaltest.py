import sys,json
from pathlib import Path
sys.path.append('/Applications/AutoPlay.app/Contents/Resources')
import candidate
r=json.load(open('results.json'))
r['candidate']=candidate.live_decision(dict(A='A.png',B='B.png'),r['guide'],r['history'])
print(r['candidate'])
Path('final.json').write_text(json.dumps(r,ensure_ascii=False,indent=2))
