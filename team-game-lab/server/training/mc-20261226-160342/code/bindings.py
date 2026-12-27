from record import *
import qwen_planner as q,string
keys='LB RB MB LCTRL LSHIFT Space Escape One Two Three Four Five Six Seven Eight Nine'.lower().split()+list(string.ascii_lowercase)
caps='forward back left right jump sneak sprint primary secondary inventory close slot1 slot2 slot3 slot4 slot5 slot6 slot7 slot8 slot9'.split()
def generate(frame,feedback):
    res=q._request_json(f'输入映射。Minecraft Java 版默认键位。根据画面与反馈{feedback}自行设计或完善物理按键绑定。bindings字符串格式 KEY=能力,KEY=能力。可用键{keys}，每项能力必须恰好一次，禁止重复键、宏、脚本。全部能力{caps}。reason简短。',frame)
    log('maps',proposal=res,feedback=feedback,frame=str(frame))
    pairs=[s.strip().split('=') for s in res['bindings'].replace('，',',').split(',')]
    m={k.strip().lower():v.strip() for k,v in pairs}
    if len(m)!=len(pairs) or sorted(m.values())!=sorted(caps) or not set(m)<=set(keys):raise ValueError('invalid mapping')
    write(ROOT/'map.json',m)
    return m
if __name__=='__main__':
    import mc_controller as c
    b=c.start('127.0.0.1',25641,PLAYER)
    try:
        v=b.render_view(ROOT/'initial.png')
        print(v['mode'],v['state'].get('inventory'),v['state'].get('pos'))
    finally:b.stop()
    print(generate(ROOT/'initial.png','首次启动'))
