"""Per-slot inference. Observations may veto an action but never synthesize one."""
import math

import team_runtime

SLOTS = ('A', 'B')
ARRIVED = 90
KEYS = {'left': 'left', 'right': 'right', 'up': 'up', 'down': 'down',
        'w': 'up', 'a': 'left', 's': 'down', 'd': 'right'}


def wait(reason, attempts=None):
    return dict(executor='Lumine2', actions=dict(A='wait', B='wait'),
                reason=reason, attempts=attempts or [])


def locate(frame, *, candidates=False):
    """Measure two yellow avatars on the standard Florr training field."""
    import cv2
    img = cv2.imread(str(frame))
    if img is None:
        raise ValueError('无法读取画面')
    h, w = img.shape[:2]
    mask = cv2.inRange(img, (0, 201, 225), (160, 255, 255))
    _, _, stats, centers = cv2.connectedComponentsWithStats(mask)
    scale = h / 865
    dots = [(round(x), round(y)) for (_, _, width, height, area), (x, y)
            in zip(stats[1:], centers[1:])
            if 0.86 < width / height < 1.16 and 26 < width / scale < 40
            and 540 < area / scale**2 < 1040 and .09*h < y < .88*h]
    if len(dots) < 2 or (not candidates and len(dots) != 2):
        return None
    own, *peers = sorted(dots, key=lambda p: math.dist(p, (w/2, h/2)))
    if math.dist(own, (w/2, h/2)) > 12*scale:
        return None
    views = [dict(size=(w,h), own=own, peer=peer,
                  delta=(peer[0]-own[0], peer[1]-own[1]), scale=scale) for peer in peers]
    return views if candidates else views[0]


def paired(views):
    a, b = views['A'], views['B']
    if not a or not b:
        return False
    u, v = a['delta'], b['delta']
    error = math.hypot(*(x/a['scale'] + y/b['scale'] for x, y in zip(u, v)))
    return error <= max(22, .16 * math.hypot(*u)/a['scale'])


def approaching(mouse, view):
    dx, dy = mouse
    if any(type(v) not in (int, float) or not math.isfinite(v) for v in mouse):
        return False
    length = math.hypot(dx, dy)
    x, y = view['delta']
    distance = math.hypot(x, y)
    return (distance > ARRIVED*view['scale'] and 0 < length <= min(300, distance)
            and dx*x+dy*y >= .65*length*distance)


def instruction(view, retry):
    if not retry:
        return f'当前鼠标坐标为{view["own"]}，请将光标移动到{view["peer"]}位置上。鼠标移动的距离可以长一点，禁止点击。'
    return f'将鼠标移动到队友的位置。队友相对光标的偏移量为{view["delta"]}。请移动鼠标。'


def proposal(action, view):
    if not isinstance(action, dict):
        return None
    slices = action.get('keys_33ms', [])
    if not isinstance(slices, list) or not all(isinstance(part, list) for part in slices):
        return None
    keys = [k for part in slices for k in part]
    if view is None:
        arrows = {KEYS.get(str(k).lower().removeprefix('arrow')) for k in keys}
        return next(iter(arrows)) if len(arrows) == 1 else None
    mouse = action.get('mouse') or {}
    if keys or not isinstance(mouse, dict) or mouse.get('wheel'):
        return None
    move = (mouse.get('dx'), mouse.get('dy'))
    return dict(dx=move[0], dy=move[1]) if approaching(move, view) else None


def decide(frames, roles):
    exchange = all(roles[k] == 'read_partner' for k in SLOTS)
    if not exchange:
        views = {k: locate(frames[k]) for k in SLOTS}
        if not paired(views):
            return wait('两路角色位置无法互相核对')
        if any(math.hypot(*v['delta']) <= ARRIVED*v['scale'] for v in views.values()):
            return wait('已进入会合范围')
    def decide_one(key):
        attempts = []
        if roles[key] == 'hold':
            return 'wait', attempts
        view = None if exchange else views[key]
        other = 'B' if key == 'A' else 'A'
        frame = frames[other if exchange else key]
        for retry in range(2):
            prompt = ('这是队友屏幕。读取中间文字提示，立即按提示的那个方向键，只按一次。'
                      if exchange else instruction(view, retry))
            result = team_runtime.infer(key, frame, prompt)
            value = proposal(result.get('action'), view)
            attempts.append(dict(slot=key, seconds=result['sec'], accepted=value is not None))
            if value is not None:
                return value, attempts
        return None, attempts

    results = team_runtime.parallel(SLOTS, decide_one)
    actions = {k:r[0] for k,r in results.items()}
    attempts = [a for _,items in results.values() for a in items]
    for key, action in actions.items():
        if action is None:
            return wait(f'{key} 未生成可验证动作', attempts)
    return dict(executor='Lumine2', actions=actions, attempts=attempts, reason='已校验')
