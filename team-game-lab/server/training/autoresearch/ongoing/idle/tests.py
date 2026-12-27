from watch import busy,reasons,sample
d=dict(stop=False,service=False,hid=110,pressure=1,free=60,ram=60,cpu=.1,gpu=14,connections=False,used=100)
assert reasons(d)==[]
for k,v in dict(stop=True,service=True,hid=3,pressure=2,free=40,ram=10,cpu=.6,gpu=55,connections=True,used=901).items():
 assert reasons(dict(d,**{k:v})),k
for flag in ['running','mcLoop','autoLoop']:
 x=dict(running=False,autoLoop=False,mcLoop=False)
 x[flag]=True
 assert busy(x)
assert busy(dict(running=False,autoLoop=False,background=dict(jobs=[dict(state='waiting')])))
print('14 busy scenarios OK',sample())
import watch,signal,time,threading
record=[]
watch.state=lambda label,**kw:record.append((label,kw))
watch.sample=lambda active:(['service'],{})
signal.signal(signal.SIGUSR1,watch.interrupt)
start=time.monotonic()
try:
 threading.Thread(target=watch.monitor,daemon=True).start()
 time.sleep(5)
 raise AssertionError('no yield')
except watch.YieldNow:
 assert record[0][1]['reason']==['service']
 print('busy simulation yielded in',round(time.monotonic()-start,2),'seconds')
