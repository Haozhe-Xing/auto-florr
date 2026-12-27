from pathlib import Path
import statistics,math,re,json,sys
def evaluate(folder):
 def load(key):
    f=folder/(key+'.jsonl')
    return list(map(json.loads,f.read_text().splitlines())) if f.exists() else []
 folds=load('folds')
 if not folds:return
 best=min(folds,key=lambda r:(r['worst'],r['mean']))
 reject=[]
 if best['worst']>1 or best['mean']>=1:reject.append('heldout')
 valid=load('valid')
 if not valid or any(b>a for a,b in valid[-1]['values'].values()):reject.append('validation unavailable or worse')
 rows=load('matches')
 scores={}
 def metric(g,x):
    label,sign={'lights':('LIT',-1),'coord':('HITS',1),'mine':('SAFE',1),'target':('SCORE',1)}[g]
    return sign*int(re.search(label+r'\s+(\d+)',x)[1])
 latency={}
 if len(rows)!=24:reject.append('incomplete live test')
 else:
    for a in ['fast','merged']:
        times=sorted(x['sec'] for x in rows if x['arm']==a)
        latency[a]=[statistics.median(times),times[math.ceil(.95*len(times))-1]]
    if any(b>a for a,b in zip(latency['fast'],latency['merged'])):reject.append('latency')
    for g in ['lights','coord','mine','target']:
        arms=[[x for x in rows if x['game']==g and x['arm']==arm] for arm in ['fast','merged']]
        if any(len(r)!=3 for r in arms) or arms[0][0]['sha']!=arms[1][0]['sha']:reject.append('unmatched '+g)
        scores[g]=[metric(g,r[-1]['after'])-metric(g,r[0]['before']) for r in arms]
    if any(a>b for a,b in scores.values()) or not any(b>a for a,b in scores.values()):reject.append('live scores')
    if any(not x['result']['action'] or x['ignored'] for x in rows if x['arm']=='merged'):reject.append('invalid inputs')
 out=dict(status='reject' if reject else 'requires independent confirmation',reasons=reject,latency=latency,scores=scores,best=best)
 (folder/'gate.json').write_text(json.dumps(out,indent=2))
 print(folder.name,out['status'],reject,latency,scores)
if __name__=='__main__':
 home=Path(__file__).resolve().parent
 for d in [home,*sorted(home.glob('round-*'))]:evaluate(d)
