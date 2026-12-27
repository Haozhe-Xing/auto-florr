"""Bounded two-guest experiment for Florr's standard training field."""
import math
import time

import team_motion as motion
import team_plan
import team_runtime


def observe(path, view):
    import cv2
    image = cv2.imread(str(path))
    # Calibrated only for the desktop viewport used by Duo A/B.
    if view['size'] != (1384, 853):
        raise ValueError('打怪测试要求 1384×853 游戏画面')
    xp = cv2.inRange(image[106:116, 90:227], (92,225,198), (130,255,247))
    mask = cv2.inRange(image, (70,213,130), (70,213,130))
    bars = cv2.connectedComponentsWithStats(mask)[2][1:]
    points = []
    for x, y, w, h, _ in bars:
        if 10 <= w <= 63 and 3 <= h <= 5 and 160 < y < 835:
            # Health fills from the left. A damaged mob retains the dark bar to its right.
            if w < 56 and not (image[y+h//2,x+w:x+56].max(axis=1) < 65).all():
                continue
            point = (int(x)+30, int(y)-46)
            if all(math.dist(point, view[k]) > 32 for k in ('own','peer')):
                points.append(point)
    # Dandelions may have a partially obscured bar beneath the item tray.
    white = cv2.inRange(image, (245,245,245), (255,255,255))
    for x, y, w, h, area in cv2.connectedComponentsWithStats(white)[2][1:]:
        if 35 <= w <= 44 and 35 <= h <= 44 and 1000 < area < 1450 and y > 150:
            points.append((int(x+w//2), int(y+h//2)))
    return points, int((xp > 0).sum(axis=1).max())


def common(a, b, view):
    x, y = view['delta']
    found = [p for p in a if any(math.dist((p[0]-x, p[1]-y), q) < 30 for q in b)]
    return sorted(found, key=lambda p: math.dist(p, view['own']))


def target(view, point):
    return dict(view, peer=point, delta=tuple(a-b for a,b in zip(point, view['own'])))


def suggest(slot, frame, goal, retry=False):
    x, y = goal['delta']
    horizontal = ('右' if x > 0 else '左') if abs(x) > .45*abs(y) else ''
    vertical = ('下' if y > 0 else '上') if abs(y) > .45*abs(x) else ''
    prompt = f'请将鼠标向{horizontal}{vertical}方移动一大段距离，不要点击。'
    if not retry:
        prompt = motion.instruction(goal, False)
    result = team_runtime.infer(slot, frame, prompt)
    return motion.proposal(result['action'], goal)


def match(frames):
    a, b = (motion.locate(frames[k], candidates=True) or [] for k in 'AB')
    matches = [dict(A=x, B=y) for x in a for y in b if motion.paired(dict(A=x,B=y))]
    return matches[0] if len(matches) == 1 else None


def group_goals(frames, *, cooperate=True):
    """Each visible pair can cooperate while distant members use their own targets."""
    from itertools import combinations
    candidates = {k:motion.locate(p,candidates=True) or [] for k,p in frames.items()}
    links = {}
    for a,b in combinations(frames if cooperate else (),2):
        pairs = [(x,y) for x in candidates[a] for y in candidates[b]
                 if motion.paired(dict(A=x,B=y))]
        if len(pairs)==1:
            x,y = pairs[0]
            for k,j,v in [(a,b,x),(b,a,y)]:
                links.setdefault(k,[]).append((math.hypot(*v['delta']),j,v))
    views = {}
    near = {}
    for k in frames:
        if links.get(k):
            distance,j,v = min(links[k],key=lambda item:item[0])
            if distance<=350:
                views[k],near[k] = v,j
                continue
        views[k] = dict(own=(692,427),peer=(-100,-100),size=(1384,853),scale=853/865,delta=(0,0))
    seen = {k:observe(p,views[k]) for k,p in frames.items()}
    goals = {}
    for k,view in views.items():
        if k in near and math.hypot(*view['delta'])>125:
            goals[k] = view
            continue
        targets = seen[k][0]
        if k in near:
            targets = common(targets,seen[near[k]][0],view) or targets
        if targets:
            point = min(targets,key=lambda p:math.dist(p,view['own']))
            if math.dist(point,view['own'])>100:
                goals[k] = target(view,point)
    return views,seen,near,goals


def trial(capture, move, seconds, *, monitor=None, live=None):
    if not 1 <= seconds <= 180:
        raise ValueError('测试时长应为 1 到 180 秒')
    def plan_for(frames):
        if live:
            live.guard()
            live.phase = 'Qwen 统筹两路画面'
            live.plans += 1
        plan = team_plan.strategy(frames, '所有游客在训练场攻击野怪升级，互见时合作',
                                  previous=live.context.payload() if live else None,
                                  battle='live' if live else True, guide=live.guide if live else None)
        if live:
            live.guard()
            live.strategy = plan['strategy']
            live.guide_sent = bool(live.guide)
        return plan

    plan = plan_for(capture())
    samples = []
    report = dict(plan, samples=samples, attacks=0, moves=0, inferences=0)
    if plan['strategy'] == 'hold':
        return report
    end = time.monotonic() + seconds
    if monitor and not live:
        monitor.deadline = end
    cached = {}
    slots = live.roster if live else ('A','B')
    report['calls'] = dict.fromkeys(slots,0)
    previous = None
    misses = 0
    while time.monotonic() < end:
        generation = monitor.generation if monitor else None
        frames = capture()
        if monitor and generation != monitor.generation:
            cached.clear()
            previous = None
            if not live and not match(frames):
                return dict(report, reason='画面已恢复，等待两名游客重新会合')
            plan = plan_for(frames)
            if plan['strategy'] == 'hold':
                return dict(report, reason='恢复后 Qwen 选择等待')
            continue
        if live:
            live.guard()
            views,seen,near,goals = group_goals(frames)
            if previous != near:
                cached.clear()
                previous = near
            live.phase = '结伴追击' if near else '各自打怪'
            samples.append(dict(xp_pixels=[seen[k][1] for k in slots]))
        else:
            views = match(frames)
            if not views and misses < 2:
                # A passing petal or a third player can obscure the pair briefly.
                cached.clear()
                misses += 1
                time.sleep(.25)
                continue
            if not views or math.hypot(*views['A']['delta']) > 350:
                return dict(report, reason='双人位置无法核实或距离过远')
            misses = 0
            a, b = (observe(frames[k], views[k]) for k in 'AB')
            points = common(a[0], b[0], views['A'])
            samples.append(dict(elapsed=round(seconds+time.monotonic()-end,2), xp_pixels=[a[1], b[1]], targets=len(points),
                                distance=round(math.hypot(*views['A']['delta']))))
            regroup = samples[-1]['distance'] > 125
            if previous != regroup:
                cached.clear()
                previous = regroup
            goals = {}
            if regroup:
                goals = views
            elif points:
                # Match the same monster in each viewport, then use its own pixel location.
                x, y = views['A']['delta']
                projected = (points[0][0]-x, points[0][1]-y)
                peer = min(b[0], key=lambda p: math.dist(p, projected))
                for k, point in [('A',points[0]), ('B',peer)]:
                    if math.dist(point, views[k]['own']) > 100:
                        goals[k] = target(views[k], point)


        actions = dict.fromkeys(slots,'wait')
        for k, goal in goals.items():
            cmd, expires = cached.get(k, (None,0))
            if cmd and time.monotonic() < expires and motion.approaching((cmd['dx'],cmd['dy']), goal):
                actions[k] = cmd
        pending = [k for k in goals if actions[k]=='wait']
        # Do not stall the other role or skip attacks on repeated empty predictions.
        if live:
            pending = [k for k in pending if k not in cached or cached[k][0]
                       or time.monotonic() >= cached[k][1]]
        if pending and all(actions[k] == 'wait' for k in goals):
            def predict(k):
                return suggest(k, frames[k], goals[k], report['calls'][k] % 2)
            if live:
                live.phase += ' · Lumine2 推理中'
            predictions = team_runtime.parallel(pending, predict)
            for k, cmd in predictions.items():
                if live:
                    live.stats[k]['calls'] += 1
                report['calls'][k] += 1
                report['inferences'] += 1
                cached[k] = (cmd, time.monotonic()+(8 if cmd else 3))
            # Recheck both views before any movement. Invalid results never cross slots.
            continue
        if time.monotonic() >= end:
            break
        move(actions, {k:v['size'] for k,v in views.items()})
        samples[-1]['actions'] = actions
        report['attacks'] += 1
        report['moves'] += int(any(a != 'wait' for a in actions.values()))
    return dict(report, reason='测试时间结束')
