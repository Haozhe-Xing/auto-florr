"""Bounded two-guest experiment for Florr's standard training field."""
import math
import time

import team_motion as motion
import team_plan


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
        if 56 <= w <= 63 and h == 4 and 160 < y < 835:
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


def suggest(frame, goal, retry=False):
    x, y = goal['delta']
    horizontal = ('右' if x > 0 else '左') if abs(x) > .45*abs(y) else ''
    vertical = ('下' if y > 0 else '上') if abs(y) > .45*abs(x) else ''
    prompt = f'请将鼠标向{horizontal}{vertical}方移动一大段距离，不要点击。'
    if not retry:
        prompt = motion.instruction(goal, False)
    result = motion.models.decide_mlx([frame], prompt, mode='Instant', temperature=0, timeout=25)
    return motion.proposal(result['action'], goal)


def match(frames):
    a, b = (motion.locate(frames[k], candidates=True) or [] for k in 'AB')
    matches = [dict(A=x, B=y) for x in a for y in b if motion.paired(dict(A=x,B=y))]
    return matches[0] if len(matches) == 1 else None


def trial(capture, move, seconds):
    if not 1 <= seconds <= 180:
        raise ValueError('测试时长应为 1 到 180 秒')
    plan = team_plan.strategy(capture(), '两名游客在训练场一起攻击野怪升级', battle=True)
    samples = []
    report = dict(plan, samples=samples, attacks=0, moves=0, inferences=0)
    if plan['strategy'] != 'hunt':
        return report
    end = time.monotonic() + seconds
    cached = None
    expires = 0
    role = None
    while time.monotonic() < end:
        frames = capture()
        views = match(frames)
        if not views or math.hypot(*views['A']['delta']) > 350:
            return dict(report, reason='双人位置无法核实或距离过远')
        a, b = (observe(frames[k], views[k]) for k in 'AB')
        points = common(a[0], b[0], views['A'])
        samples.append(dict(xp_pixels=[a[1], b[1]], targets=len(points),
                            distance=round(math.hypot(*views['A']['delta']))))
        action = 'wait'
        regroup = samples[-1]['distance'] > 125
        if role != regroup:
            cached = None
            role = regroup
        if regroup or (points and math.dist(points[0], views['A']['own']) > 100):
            goal = views['A'] if regroup else target(views['A'], points[0])
            if (not cached or time.monotonic() >= expires or
                    not motion.approaching((cached['dx'], cached['dy']), goal)):
                cached = suggest(frames['A'], goal, report['inferences'] % 2)
                expires = time.monotonic() + 8
                report['inferences'] += 1
                # Always recapture both views after inference before acting.
                continue
            action = cached
        if time.monotonic() >= end:
            break
        move(dict(A=action, B='wait' if regroup else action), {k:v['size'] for k,v in views.items()})
        report['attacks'] += 1
        report['moves'] += int(action != 'wait')
    return dict(report, reason='测试时间结束')
