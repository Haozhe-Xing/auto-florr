"""One bounded Florr decision using two existing Ego Lite spaces."""
import argparse
import json
import subprocess
import tempfile
from pathlib import Path

import ego_driver
import team_motion
import team_plan
import team_runtime
import florr_status


def still_valid(before, current, actions):
    if not team_motion.paired(current):
        return False
    for k, action in actions.items():
        if action == 'wait':
            continue
        if (before[k]['size'] != current[k]['size'] or
                not team_motion.approaching((action['dx'], action['dy']), current[k])):
            return False
    return True


# Resolve both profile IDs at every round. Never fall back to the default profile.
PREPARE = """
const accounts = await profiles(), spaces = await listTaskSpaces();
const entries = (data.roster || ['A','B']).map(k => {
  const ids = accounts.filter(p => p.name === 'Florr '+k);
  const matches = spaces.filter(s => s.name === 'Duo '+k && s.profileId === ids[0]?.id);
  if(ids.length !== 1 || matches.length !== 1) {
    console.log('MISSING_ROLE '+k);
    throw Error('missing profile or space '+k);
  }
  if (data.ids && matches[0].id !== data.ids[k]) throw Error('space changed');
  const conflict = spaces.find(s => s.id !== matches[0].id && s.profileId === ids[0].id &&
    [s.name,...(s.recentTabTitles || [])].some(t => /florr[.]io/i.test(t)));
  if(conflict && !data.cleanup) {
    console.log('FLORR_BUSY '+k+' '+conflict.id);
    throw Error('duplicate Florr session');
  }
  return [k,matches[0]];
});
"""


def ego(body, payload):
    source = 'const data = ' + json.dumps(payload) + ';\n' + PREPARE + body
    proc = subprocess.run([ego_driver.EGO, 'nodejs'], input=source, text=True,
                          timeout=35, capture_output=True)
    reply = next((s for s in (proc.stdout+'\n'+proc.stderr).splitlines() if s.startswith('PAIR_OK')), None)
    for line in (proc.stdout+'\n'+proc.stderr).splitlines():
        if line.startswith('MISSING_ROLE '):
            k = line.split()[-1]
            raise RuntimeError(f'请准备独立配置 Florr {k} 和对应的 Duo {k} 空间，每个空间只打开一个 Florr 页面')
        if line.startswith('FLORR_BUSY '):
            _, slot, space = line.split()
            raise RuntimeError(f'Florr {slot} 已在空间 {space} 打开，先释放重复页面以免互踢')
    if proc.returncode or not reply:
        raise RuntimeError('Ego Lite 未确认操作，请检查两路专用配置、任务空间和页面状态')
    return json.loads(reply[8:]) if reply.startswith('PAIR_OK ') else None


OPEN = """
for (const [,s] of entries) {
  if(s.ownership !== (data.claim ? 'user' : 'agent')) throw Error('ownership changed');
}
const pages = [];
for (const [k,s] of entries) {
  const task = data.claim ? await claimTaskSpace(s.id) : await useTaskSpace(s.name);
  const page = task.page('p1');
  if ((await task.pages()).length !== 1 || new URL(await page.url()).origin !== 'https://florr.io')
    throw Error('unexpected game tab');
  await page.snapshot();
  const ready = await page.evaluate(() => location.origin === 'https://florr.io' &&
    !!document.querySelector('canvas') && !document.querySelector('input[type=password]') &&
    !Array.from(document.querySelectorAll('iframe')).some(f => {
      const rect = f.getBoundingClientRect();
      return rect.width > 1 || rect.height > 1;
    }) &&
    !document.activeElement?.matches('input,textarea,[contenteditable=true]'));
  if(!ready) throw Error('game page blocked');
  pages.push([k,page]);
}
"""

START = """
for (const [k,page] of pages) {
  if(!data.slots.includes(k)) continue;
  const [w,h] = await page.evaluate(()=>[innerWidth,innerHeight]);
  if(w!==1384 || h!==853) throw Error('viewport changed');
  await page.mouse.click(692,463,{label:data.reconnect?'确认服务器断线':'游客开始'});
  await page.mouse.move(692,427,{label:'停止移动'});
}
console.log('PAIR_OK');
"""

NATIVE = """
const received={};
await Promise.allSettled(pages.map(async ([k,page])=>{
  const cmd=data.actions[k];
  if(!cmd) return;
  const [w,h]=await page.evaluate(()=>[innerWidth,innerHeight]);
  if(w!==data.sizes[k][0] || h!==data.sizes[k][1]) return;
  const x=Math.max(0,Math.min(w-1,cmd.cursor[0]+cmd.dx));
  const y=Math.max(0,Math.min(h-1,cmd.cursor[1]+cmd.dy));
  const held=new Set();
  async function change(key,down){
    if(key==='LB') {
      if(down) await page.mouse.down(); else await page.mouse.up();
    } else if(down) await page.keyboard.down(key); else await page.keyboard.up(key);
  }
  try {
    if(cmd.dx || cmd.dy || cmd.keys.some(slice=>slice.includes("LB"))) await page.mouse.move(x,y,{label:'Lumine2 '+k});
    for(const slice of cmd.keys){
      for(const key of held) if(!slice.includes(key)){await change(key,false); held.delete(key);}
      for(const key of slice) if(!held.has(key)){await change(key,true);held.add(key);}
      if(held.size) await page.evaluate(()=>new Promise(resolve=>setTimeout(()=>resolve(true),33)));
    }
    received[k]={sent:true,cursor:[x,y]};
  } finally {
    for(const key of held) await change(key,false);
  }
}));
console.log('PAIR_OK '+JSON.stringify(received));
"""

MOVE = """
const targets = await Promise.all(pages.map(async ([k,page])=>{
  const [w,h] = await page.evaluate(()=>[innerWidth,innerHeight]);
  const [sw,sh] = data.sizes[k], a = data.actions[k];
  if (w!==sw || h!==sh) throw Error('viewport changed');
  return [page,w/2,h/2,a];
}));
const results = await Promise.allSettled(targets.map(async ([page,x,y,a])=>{
  try {
    if(data.attack) await page.keyboard.down('Space');
    if(a!=='wait'){
      await page.mouse.move(Math.round(x+a.dx),Math.round(y+a.dy),{label:'Lumine2 short move'});
      if(data.attack) await page.evaluate(()=>new Promise(resolve=>setTimeout(()=>resolve(true),360)));
      else await page.evaluate(()=>new Promise(resolve=>setTimeout(()=>resolve(true),110)));
    }
    if(data.attack) {
      await page.mouse.move(Math.round(x),Math.round(y),{label:'Stop'});
      await page.evaluate(()=>new Promise(resolve=>setTimeout(()=>resolve(true),800)));
    }
  } finally {
    try {
      if(data.attack) await page.keyboard.up('Space');
    } finally {
      await page.mouse.move(Math.round(x),Math.round(y),{label:'Center pointer'});
    }
  }
}));
if(results.some(r=>r.status==='rejected')) throw Error('movement interrupted');
console.log('PAIR_OK');
"""


def step(capture, move, goal, apply):
    initial = capture()
    assignment = team_plan.strategy(initial, goal)
    report = dict(assignment, applied=False)
    if assignment['strategy'] == 'hold':
        return dict(report, **team_motion.wait('战略等待'))
    fresh = capture()
    decision = team_motion.decide(fresh, assignment['roles'])
    report.update(decision)
    if not apply or not any(isinstance(a, dict) for a in decision['actions'].values()):
        return report
    before = {k: team_motion.locate(fresh[k]) for k in team_plan.SLOTS}
    latest = capture()
    current = {k: team_motion.locate(latest[k]) for k in team_plan.SLOTS}
    if not still_valid(before, current, decision['actions']):
        return dict(report, reason='位置已变化，取消本次移动')
    move(decision['actions'], {k:v['size'] for k,v in current.items()})
    report['applied'] = True
    return report


def run(goal, apply, *, hunt_seconds=0):
    with team_runtime.session(team_plan.SLOTS) as workers:
        return dict(_run(goal, apply, hunt_seconds), workers=workers)


def _run(goal, apply, hunt_seconds, *, observe=None, roster=team_plan.SLOTS):
    def request(body,payload):
        return ego(body,dict(payload,roster=list(roster)))
    with tempfile.TemporaryDirectory(prefix='team-ego-') as d:
        ids = request("""
if(entries.some(([,s])=>s.ownership!=='user')) throw Error('space busy');
console.log('PAIR_OK '+JSON.stringify(Object.fromEntries(entries.map(([k,s])=>[k,s.id]))));
""", {})
        index = 0

        def capture():
            nonlocal index
            paths = {k:str(Path(d)/f'{0 if observe else index}-{k}.png') for k in roster}
            request(OPEN + """
await Promise.all(pages.map(async ([k,p])=>{
  await p.waitForLoadState();
  await p.screenshot({path:data.paths[k]});
}));
console.log('PAIR_OK');
""", dict(ids=ids, claim=index == 0, paths=paths))
            index += 1
            return paths

        def move(actions, sizes):
            if observe:
                return request(OPEN + NATIVE,dict(ids=ids,actions=actions,sizes=sizes))
            request(OPEN + MOVE, dict(ids=ids, actions=actions, sizes=sizes, attack=bool(hunt_seconds or observe)))

        def start(slots, reconnect=False):
            request(OPEN + START, dict(ids=ids, slots=slots, reconnect=reconnect))

        monitor = florr_status.Monitor(capture, start if hunt_seconds else None)
        try:
            if observe:
                return observe(monitor, move, None, roster)
            if hunt_seconds:
                import team_hunt
                result = team_hunt.trial(monitor.check, move, hunt_seconds, monitor=monitor)
            else:
                result = step(monitor.check, move, goal, apply)
            if monitor.attempted:
                result['restarted'] = sorted(monitor.attempted)
            reason = result.get('reason','本轮已结束')
            if monitor.attempted:
                reason = '/'.join(sorted(monitor.attempted))+' 已重进 · '+reason
            florr_status.publish(monitor.states,reason)
            return result
        except florr_status.Stopped as exc:
            return dict(reason=str(exc), states=monitor.states, restarted=sorted(monitor.attempted))
        except Exception:
            if not observe:
                florr_status.publish(monitor.states,'任务异常停止，请检查页面和模型连接')
            raise
        finally:
            request("""
for(const [,s] of entries){
  if(s.ownership==='agent'){
    const task = await useTaskSpace(s.name);
    await task.finish({keep:['p1']});
  }
}
console.log('PAIR_OK');
""", dict(ids=ids, cleanup=True))


def watch(monitor, move, start, roster):
    from team_live import Live
    Live(monitor,move,start,roster).run()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='接管 Duo A/B 完成一次协作判断，保留两个标签页')
    parser.add_argument('--goal', default='Florr 训练场两名游客互相靠近会合。')
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument('--hunt', type=int, choices=range(1,181), metavar='SECONDS',
                       help='训练场结伴打怪测试，最多 180 秒')
    modes.add_argument('--move', action='store_true', help='通过位置复核后短暂移动一次')
    modes.add_argument('--watch', action='store_true', help=argparse.SUPPRESS)
    parser.add_argument('--roles',type=int,default=2,choices=range(2,7),help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.watch:
        try:
            _run('', False, 0, observe=watch,roster=tuple("ABCDEF"[:args.roles]))
        except Exception as exc:
            print(json.dumps(dict(error=str(exc)[:160])), flush=True)
            raise SystemExit(1)
        raise SystemExit(0)
    print(json.dumps(run(args.goal, args.move, hunt_seconds=args.hunt), ensure_ascii=False))
