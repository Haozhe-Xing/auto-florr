"""Conservative, episode-separated, single-frame Lumine2 supervision."""
import argparse
from collections import Counter, defaultdict
import hashlib
import json
from pathlib import Path
import sys

from probe_games import samples


def verified(game, row):
    a,b,act = row['before'],row['after'],row['action']
    if not act or a['msg'] or 'BOOM' in b['msg'] or 'CRASH' in b['msg']:
        return False
    if game=='runner':
        offset = {'ArrowUp':-1,'ArrowDown':1}.get(act.get('key'))
        return offset and b['lane']==a['lane']+offset and a['danger'][a['lane']]>0 and (
            a['danger'][b['lane']]>a['danger'][a['lane']])
    if game=='lights':
        x,y = a['cursor'],b['cursor']
        if act['key']=='Space':
            return x==y and x in a['lit'] and x not in b['lit'] and b['score']==a['score']-1
        def distance(i):
            return min(abs(i//5-j//5)+abs(i%5-j%5) for j in a['lit'])
        return bool(a['lit']) and distance(y)<distance(x)
    if game=='mine':
        i = act['index']
        return b['score']==a['score']+1 and b['board'][i] is not None and any(
            n==0 and max(abs(i//5-j//5),abs(i%5-j%5))==1 for j,n in enumerate(a['board']))
    return game in ('target','coord','dock') and b['score']==a['score']+1


def encode(action, cursor):
    dx = dy = 0
    keys = ['']*6
    if 'key' in action:
        keys[0] = ' '+action['key'].removeprefix('Arrow')
    elif 'click' in action:
        x,y = action['click']
        dx,dy = x-cursor[0],y-cursor[1]
        keys[-1] = ' LB'
    else:
        x,y,tx,ty = action['drag']
        dx,dy = tx-x,ty-y
        keys = [' LB']*6
    return f'<|action_start|>{dx} {dy} 0'+''.join('<|action_sep|>'+k for k in keys)+'<|action_end|>'


def export(root, upstream):
    sys.path.insert(0,str(upstream/'server'))
    from sash.protocol.action_validation import parse_output
    from PIL import Image
    template = (upstream/'server/sash/assets/default_prompt.txt').read_text().replace('<thinking_mode>','Instant')
    groups = defaultdict(list)
    for path in sorted(root.glob('*/episode.json')):
        info = json.loads(path.read_text())
        groups[info['summary']['game']].append(path)
    splits = dict(train=[],valid=[])
    seen = set()
    counts = defaultdict(Counter)
    for game,paths in sorted(groups.items()):
        for index,path in enumerate(paths):
            # The coordinate board is fixed, keep all its duplicates in a single split.
            split = 'valid' if game!='coord' and len(paths)>1 and index==len(paths)-1 else 'train'
            info = json.loads(path.read_text())
            stat = counts[game]
            stat['episodes'] += 1
            stat['steps'] += len(info['transitions'])
            for row,prompt,cursor in samples(path):
                stat['inputs'] += 1
                if not verified(game,row):
                    continue
                stat['verified'] += 1
                i = row['step']
                frame = path.parent/f'{i}.png'
                after = path.parent/f'{i}-after.png'
                with Image.open(frame) as image, Image.open(after) as post:
                    assert image.size==post.size==tuple(info['viewport'])
                    digest = hashlib.sha256(image.tobytes()).hexdigest()
                    post.load()
                if digest in seen:
                    stat['duplicates'] += 1
                    continue
                seen.add(digest)
                action = row['action']
                if game=='coord':
                    label = ['左上','右上','下方'][i%3]
                    prompt = f'当前光标位于 {cursor}，单击{label}的青色圆点。'
                if 'drag' in action:
                    cursor = action['drag'][:2]
                    prompt = f'鼠标位于飞船中心 {cursor}，按住左键拖向港口。'
                target = encode(action,cursor)
                _,chunks = parse_output(target)
                assert len(chunks)==6
                record = dict(game=game,episode=path.parent.name,step=i,images=[str(frame.relative_to(root))],
                    messages=[dict(role='system',content=template.replace('<instruction>',prompt)),
                              dict(role='user',content='<image>'),dict(role='assistant',content=target)])
                splits[split].append(record)
                stat[split] += 1
    for name,rows in splits.items():
        (root/(name+'.jsonl')).write_text(''.join(json.dumps(r,ensure_ascii=False)+'\n' for r in rows))
    (root/'stats.json').write_text(json.dumps(counts,indent=2))
    print(json.dumps(counts))


if __name__=='__main__':
    cli = argparse.ArgumentParser()
    cli.add_argument('root',type=Path)
    cli.add_argument('--upstream',type=Path,default=Path.home()/'.dsh/team-game/lumine2/src/Lumine2-main')
    args = cli.parse_args()
    export(args.root.resolve(),args.upstream)
