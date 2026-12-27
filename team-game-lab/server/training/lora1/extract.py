from engine import *
m,p=base()
data=list(map(json.loads,open('data.jsonl')))
for i,r in enumerate(data):
 path=Path(f'features/{i}.safetensors')
 if path.exists():continue
 h,y=features(m,p,r)
 mx.save_safetensors(str(path),dict(h=h,y=y))
 print(i,h.shape,round(mx.get_peak_memory()/2**30,2))
