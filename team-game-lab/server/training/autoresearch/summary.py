import json, pathlib
root=pathlib.Path(__file__).resolve().parent
data=[]
for folder in [root,*sorted(root.glob("round-*"))]:
 if not (folder/"gate.json").exists():continue
 r=json.loads((folder/"gate.json").read_text())
 d=json.loads((folder/"proposal.json").read_text())
 r['session']=d[-1]['session_id']
 r['model']=d[2]['providerData']['model']
 r['trials']=list(map(json.loads,(folder/'folds.jsonl').read_text().splitlines()))
 res=list(map(json.loads,(folder/'resource.jsonl').read_text().splitlines()))
 r['peakGiB']=max(x['peak'] for x in res)
 r['freeGiB']=min(x['free'] for x in res)
 data.append(r)
(root/'summary.json').write_text(json.dumps(data,indent=2,ensure_ascii=False))
