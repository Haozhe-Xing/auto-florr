from record import *
import urllib.request
def audit(metrics):
    try:
        model='workbuddy/deepseek-v4.1-flash'
        body=dict(model=model,max_tokens=550,stream=False,messages=[dict(role='user',content='只读监管AutoPlay生存训练。仅按统计判断服务、停滞和资源风险，中文一句话，不输出动作或指令。压力1正常，剩余保留40GiB，usedMiB仅指磁盘用量，上限6144MiB。RSS是内存，训练进程合计上限32768MiB。少于10步不要判断停滞。'+json.dumps(metrics))])
        req=urllib.request.Request('http://127.0.0.1:8326/v1/chat/completions',json.dumps(body).encode(),{'Content-Type':'application/json','Authorization':'Bearer '+(Path.home()/'.dsh/openai-gateway/api-key').read_text().strip()})
        answer=json.load(urllib.request.urlopen(req,timeout=80))['choices'][0]['message']['content']
        if not answer:raise ValueError('empty response')
        log('reviews',model=model,metrics=metrics,review=answer[-800:])
    except Exception as e:log('reviews',error=str(e)[:120])
if __name__=='__main__':audit(resources())
