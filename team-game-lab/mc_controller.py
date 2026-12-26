#!/usr/bin/env python3
"""Minecraft 协议型控制器：Mineflayer bridge + 离屏 bot 视角（零键鼠、零桌面占用）。

设计约束：
  * 不调用 screencapture / cliclick / open，不激活任何窗口，不截用户桌面；
  * 视觉输入优先由 bridge 用 prismarine-viewer + 无头 Chrome 渲染 bot 视角离屏 PNG；
  * 离屏渲染不可用时，尝试第一人称体素视图，仍失败才合成"状态示意图"（非真实画面），
    并写入日志的 viewMode/viewReason，绝不回退到截屏。
"""
import json
import math
import os
import re
import select
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import zlib
from pathlib import Path

import mc_guide

ROOT = Path.home() / ".dsh" / "team-game"
BRIDGE_DIR = ROOT / "minecraft" / "mineflayer-bridge"
BRIDGE_JS = Path(__file__).resolve().parent / "mc_bridge.js"
# 与 mc_bridge.js 的 CHROME 常量保持一致
CHROME = Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
NODE_CANDIDATES = (
    "/Users/claw/.workbuddy/binaries/node/platforms/darwin-arm64/versions/22.23.4-6/bin/node",
    "/opt/homebrew/bin/node",
    "/usr/local/bin/node",
)
READY_TIMEOUT = 30.0
REQUEST_TIMEOUT = 60.0

# 与 JS 直控共用 MC 默认灵敏度。Mineflayer 的 yaw 向左为正，pitch 向上为正。
LOOK_SCALE = math.radians(0.15)

CONTROL_KEYS = ("forward", "back", "left", "right", "jump", "sneak", "sprint")
COLLECT_LOGS = frozenset(("oak_log", "birch_log", "spruce_log", "jungle_log", "acacia_log",
                          "dark_oak_log", "mangrove_log", "cherry_log", "pale_oak_log"))
COLLECT_MOTION = frozenset(("w", "a", "s", "d", "space", "shift", "ctrl"))

# 攻略驱动（autoplay-guides / mc_guide_policy.json）：
# 判卡看「相对锚点的净进展」而非帧间位移之和，避免原地来回抖动被误算为探索；
# 脱困采用 repath → jump → backoff 三级阶梯，用尽则报 unreachable 并换目标，不无限瞎跳。
_PROGRESS = mc_guide.progress_cfg()
STUCK_THRESHOLD = int(_PROGRESS.get("threshold", 3))
STUCK_EPS = float(_PROGRESS.get("eps", 0.35))
PROGRESS_ANCHOR_EPS = 1.0       # 相对锚点净移动 ≥ 1 格才算实质进展
MAX_LADDER_CYCLES = mc_guide.max_ladder_cycles()
ESCAPE_ORDER = mc_guide.escape_order()


PATCH_MARK = "AutoPlay patch PR#393"


def ensure_pathfinder_patch(policy=None):
    """按攻略对 mineflayer-pathfinder 2.4.5 打上游 PR #393 幂等补丁。

    2.4.5 的 getMoveDiagonal 允许 y===1 的对角跳，会擦到抬高方块边角并反复
    path_reset('stuck')；上游 master 已修但未发布，这里把 if (y === 1) return
    补到 node_modules，重复调用不重复打补丁。
    """
    cfg = (policy or mc_guide.load_policy()).get("pathfinderPatch") or {}
    if not cfg.get("diagonalJumpReturn", True):
        return False
    p = BRIDGE_DIR / "node_modules" / "mineflayer-pathfinder" / "lib" / "movements.js"
    try:
        s = p.read_text(encoding="utf-8")
    except OSError:
        return False
    if PATCH_MARK in s or re.search(
            r"const y = blockC\.physical \? 1 : 0[^\n]*\n\s*if \(y === 1\) return", s):
        return False
    old = "  const y = blockC.physical ? 1 : 0\n"
    if old not in s:
        return False
    new = ("  const y = blockC.physical ? 1 : 0 // " + PATCH_MARK + "\n"
           "  // 对角跳会擦到抬高方块边角，改用正交跳，避免 path_reset('stuck')\n"
           "  if (y === 1) return\n")
    try:
        p.write_text(s.replace(old, new, 1), encoding="utf-8")
    except OSError:
        return False
    return True


def _node_path():
    found = shutil.which("node")
    if found:
        return found
    for p in NODE_CANDIDATES:
        if Path(p).exists():
            return p
    return None


def _offscreen_ready():
    """检测浏览器渲染的依赖。实际可用性还取决于连接后的游戏版本。"""
    modules = BRIDGE_DIR / "node_modules"
    return (CHROME.is_file() and (modules / "prismarine-viewer").is_dir()
            and (modules / "puppeteer-core").is_dir())


OFFSCREEN_HINT = (
    "可选：离屏 3D 需要 Google Chrome 和支持该游戏版本的 viewer。\n"
    f"cd {BRIDGE_DIR} && npm install --ignore-scripts prismarine-viewer@1.33.0 puppeteer-core@26.3.0 --no-audit --no-fund\n"
    "不需要 canvas 原生模块。缺少依赖或版本不兼容时用体素视图，失败再回退状态示意图。"
)


def available():
    """检查依赖并如实反映视觉模式；不自动安装，只给明确安装命令。

    ok 只代表协议依赖具备。offscreenReady 表示已检测到渲染依赖，运行时以 viewMode 为准。
    """
    node = _node_path()
    has_mineflayer = (BRIDGE_DIR / "node_modules" / "mineflayer").is_dir()
    offscreen = _offscreen_ready()
    base = {
        "node": node,
        "mineflayer": has_mineflayer,
        "offscreenReady": offscreen,
        "viewMode": "offscreen" if offscreen else ("voxel" if node and has_mineflayer else "schematic"),
        "offscreenHint": None if offscreen else OFFSCREEN_HINT,
    }
    if not node or not has_mineflayer:
        base.update({
            "ok": False,
            "hint": (f"状态示意图模式只需 Node + mineflayer：\n"
                     f"cd {BRIDGE_DIR} && npm install mineflayer"),
            "reason": "node 未找到" if not node else "mineflayer 未安装",
        })
        return base
    base.update({
        "ok": True,
        "bridge": str(BRIDGE_DIR),
        "hint": (None if offscreen else
                 "优先尝试第一人称体素视图（无实体、HUD 或原始材质），失败时回退状态示意图"),
    })
    return base


def action_to_commands(action):
    """纯函数：把 models.py 现有 action schema 映射为 bridge 命令列表。

    不要求模型输出新字段；非法键、滚轮与 LB/RB/MB 静默忽略（不伪造动作）。
    方向键每次都发完整 control state，避免上一次的按键残留。
    """
    if not isinstance(action, dict):
        return []
    state = {k: False for k in CONTROL_KEYS}
    jump_once = False
    chunks = action.get("keys_33ms") or []
    if isinstance(chunks, (str, dict)):
        chunks = [chunks]
    for chunk in chunks:
        keys = chunk if isinstance(chunk, (list, tuple)) else [chunk]
        for raw in keys:
            k = str(raw).strip().lower()
            if k == "w":
                state["forward"] = True
            elif k == "s":
                state["back"] = True
            elif k == "a":
                state["left"] = True
            elif k == "d":
                state["right"] = True
            elif k == "space":
                jump_once = True
            elif k == "shift":
                state["sneak"] = True
            elif k in ("ctrl", "control"):
                state["sprint"] = True
            # wheel / LB / RB / MB / 其它键：此协议控制器不支持，静默忽略

    commands = [{"type": "control", "state": state}]
    mouse = action.get("mouse")
    if isinstance(mouse, dict):
        try:
            dx = float(mouse.get("dx") or 0)
            dy = float(mouse.get("dy") or 0)
        except (TypeError, ValueError):
            dx = dy = 0.0
        if dx or dy:
            commands.append({"type": "look",
                             "yaw": round(-dx * LOOK_SCALE, 4),
                             "pitch": round(-dy * LOOK_SCALE, 4)})
    if jump_once:
        commands.append({"type": "jump"})
    return commands


def escape_commands(phase, order=None):
    """攻略三级脱困阶梯：repath（先重规划、不跳）→ jump（单次跳）→ backoff（后退转向）。

    纯函数，方便单测钉住阶梯顺序与「禁止连续盲跳」。
    """
    order = list(order or ESCAPE_ORDER)
    step = order[int(phase) % len(order)] if order else "repath"
    plans = {
        "repath": (0.9, {"forward": True, "right": True}),
        "jump": (1.57, {"forward": True, "jump": True}),
        "backoff": (2.6, {"back": True, "left": True}),
    }
    yaw, pressed = plans.get(step, plans["repath"])
    state = {k: False for k in CONTROL_KEYS}
    state.update(pressed)
    return [
        {"type": "look", "yaw": yaw, "pitch": 0, "source": "auto-escape", "step": step},
        {"type": "control", "state": state, "source": "auto-escape", "step": step},
    ]


# ---------------------------------------------------------------- 状态示意图（纯标准库）
FONT = {
    "A": ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
    "B": ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
    "C": ["01111", "10000", "10000", "10000", "10000", "10000", "01111"],
    "D": ["11110", "10001", "10001", "10001", "10001", "10001", "11110"],
    "E": ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
    "F": ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
    "G": ["01111", "10000", "10000", "10111", "10001", "10001", "01111"],
    "H": ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
    "I": ["11111", "00100", "00100", "00100", "00100", "00100", "11111"],
    "J": ["00111", "00010", "00010", "00010", "00010", "10010", "01100"],
    "K": ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
    "L": ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
    "M": ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
    "N": ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
    "O": ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
    "P": ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
    "Q": ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
    "R": ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
    "S": ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
    "T": ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
    "U": ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
    "V": ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
    "W": ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
    "X": ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
    "Y": ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
    "Z": ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
    "0": ["01110", "10011", "10011", "10101", "11001", "11001", "01110"],
    "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
    "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
    "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
    "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
    "5": ["11111", "10000", "10000", "11110", "00001", "00001", "11110"],
    "6": ["01110", "10000", "10000", "11110", "10001", "10001", "01110"],
    "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
    "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
    "9": ["01110", "10001", "10001", "01111", "00001", "00001", "01110"],
    ":": ["00000", "00100", "00100", "00000", "00100", "00100", "00000"],
    ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
    "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
    "/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
    "(": ["00010", "00100", "01000", "01000", "01000", "00100", "00010"],
    ")": ["01000", "00100", "00010", "00010", "00010", "00100", "01000"],
    ",": ["00000", "00000", "00000", "00000", "00100", "00100", "01000"],
    "=": ["00000", "00000", "11111", "00000", "11111", "00000", "00000"],
    "!": ["00100", "00100", "00100", "00100", "00100", "00000", "00100"],
    " ": ["00000"] * 7,
}


def _block_color(name):
    n = str(name or "air").lower()
    table = (
        ("grass", (96, 170, 80)), ("dirt", (130, 92, 58)), ("stone", (128, 130, 135)),
        ("water", (52, 110, 205)), ("sand", (218, 205, 135)), ("oak", (120, 88, 50)),
        ("log", (120, 88, 50)), ("wood", (150, 112, 66)), ("planks", (150, 112, 66)),
        ("cobble", (104, 104, 108)), ("gravel", (140, 138, 132)), ("bedrock", (48, 48, 52)),
        ("snow", (232, 240, 245)), ("ice", (165, 215, 240)), ("netherrack", (150, 62, 58)),
        ("lava", (235, 110, 40)), ("air", (26, 29, 36)),
    )
    for needle, color in table:
        if needle in n:
            return color
    h = zlib.crc32(n.encode("utf-8", "replace"))
    return (70 + h % 150, 70 + (h >> 8) % 150, 70 + (h >> 16) % 150)


def to_local(dx, dz, yaw):
    """世界偏移 (dx,dz) → bot 朝向局部坐标：右=+x，前=+y（图上向上）。"""
    return (dx * math.cos(yaw) + dz * math.sin(yaw),
            dx * math.sin(yaw) - dz * math.cos(yaw))


def _draw_schematic(state, path):
    """把 bot 结构化世界状态画成 1280x720 状态示意图（非真实画面）。"""
    w, h = 1280, 720
    buf = bytearray(bytes((22, 25, 32)) * (w * h))

    def rect(x, y, rw, rh, color):
        x, y, rw, rh = int(x), int(y), int(rw), int(rh)
        x0, y0 = max(0, x), max(0, y)
        x1, y1 = min(w, x + rw), min(h, y + rh)
        if x1 <= x0 or y1 <= y0:
            return
        row = bytes(color) * (x1 - x0)
        for yy in range(y0, y1):
            off = (yy * w + x0) * 3
            buf[off:off + len(row)] = row

    def text(s, x, y, color=(220, 228, 238), scale=2):
        cx = x
        for ch in str(s).upper()[:110]:
            glyph = FONT.get(ch, FONT[" "])
            for gy, bits in enumerate(glyph):
                for gx, bit in enumerate(bits):
                    if bit == "1":
                        rect(cx + gx * scale, y + gy * scale, scale, scale, color)
            cx += 6 * scale

    def num(v):
        try:
            return float(v)
        except (TypeError, ValueError):
            return 0.0

    # 把世界坐标旋转到以 bot 朝向为基准的局部坐标：右=+x，前=+y（图上向上）。
    # 这样模型看到的「上方」就是 W(forward)，「右方」就是 D(right)，与动作语义一致。
    yaw = -num(state.get("yaw"))  # to_local 使用顺时针方位角

    cell, radius = 27, 10
    gx0, gy0 = 24, 150
    rect(gx0 - 3, gy0 - 3, (2 * radius + 1) * cell + 6,
         (2 * radius + 1) * cell + 6, (44, 49, 60))
    for blk in state.get("blocks") or []:
        if not isinstance(blk, dict) or int(blk.get("y") or 0) != 0:
            continue
        bx, bz = int(blk.get("x") or 0), int(blk.get("z") or 0)
        lr, lf = to_local(bx, bz, yaw)
        rx, ry = int(round(lr)), int(round(lf))
        if abs(rx) > radius or abs(ry) > radius:
            continue
        rect(gx0 + (rx + radius) * cell, gy0 + (radius - ry) * cell,
             cell - 2, cell - 2, _block_color(blk.get("name")))
    # y=+1 齐头障碍：格子右上角亮色小方块，提示前方有墙需跳跃或转向
    for blk in state.get("blocks") or []:
        if not isinstance(blk, dict) or int(blk.get("y") or 0) != 1:
            continue
        bx, bz = int(blk.get("x") or 0), int(blk.get("z") or 0)
        lr, lf = to_local(bx, bz, yaw)
        rx, ry = int(round(lr)), int(round(lf))
        if abs(rx) > radius or abs(ry) > radius:
            continue
        rect(gx0 + (rx + radius) * cell + 13, gy0 + (radius - ry) * cell + 1,
             12, 12, (235, 240, 250))
    rect(gx0 + radius * cell - 3, gy0 + radius * cell - 3, cell + 2, cell + 2, (250, 246, 120))
    # 顶部白条 = bot 正前方（W 方向）
    rect(gx0 + radius * cell + 8, gy0 - 1, 11, 4, (240, 245, 255))
    hostile = ("zombie", "skeleton", "creeper", "spider", "enderman", "witch")
    for ent in state.get("entities") or []:
        if not isinstance(ent, dict):
            continue
        ex, ez = int(ent.get("x") or 0), int(ent.get("z") or 0)
        lr, lf = to_local(ex, ez, yaw)
        rx, ry = int(round(lr)), int(round(lf))
        if abs(rx) > radius or abs(ry) > radius:
            continue
        nm = str(ent.get("name") or "").lower()
        color = (236, 78, 78) if any(t in nm for t in hostile) else (196, 118, 230)
        rect(gx0 + (rx + radius) * cell + 9, gy0 + (radius - ry) * cell + 9, 10, 10, color)

    pos = state.get("pos") or {}
    stuck = int(num(state.get("stuckSteps")))
    escapes = int(num(state.get("escapeCount")))
    travel = num(state.get("travel"))
    text("BOT STATE MAP - NOT A REAL SCREENSHOT", 24, 22, (255, 190, 120), 2)
    text("VIEW ROTATED TO BOT FACING - FWD IS UP", 24, 45, (150, 220, 170), 1)
    text("POS %.1f,%.1f,%.1f" % (num(pos.get("x")), num(pos.get("y")), num(pos.get("z"))),
         24, 78)
    text("HP %d FOOD %d" % (int(num(state.get("health"))), int(num(state.get("food")))), 24, 108)
    px = 620
    text(f"BLOCKS {len(state.get('blocks') or [])} ENTITIES {len(state.get('entities') or [])}",
         px, 150)
    text("W=UP  S=DOWN  A=LEFT  D=RIGHT", px, 172, (150, 220, 170), 1)
    text("YELLOW=BOT GREEN=GRASS BROWN=DIRT WOOD", px, 194, (200, 208, 220), 1)
    text("BLUE=WATER GRAY=STONE RED=HOSTILE", px, 216, (200, 208, 220), 1)
    text("PURPLE=OTHER DARK=AIR WHITE=WALL", px, 238, (160, 168, 180), 1)
    text(f"STUCK={stuck} ESCAPES={escapes} TRAVEL={travel:.1f}", px, 258,
         (255, 140, 120) if stuck >= STUCK_THRESHOLD - 1 else (200, 208, 220), 1)
    text(f"NET={num(state.get('netProgress')):.1f} LADDER={int(num(state.get('ladderPhase')))} "
         f"UNREACH={1 if state.get('unreachable') else 0}", px, 278,
         (255, 140, 120) if state.get("unreachable") else (190, 200, 215), 1)
    text("GUIDE: A* DRY LAND - NO BLIND JUMP", px, 298, (150, 220, 170), 1)
    text("WHITE MARK = BLOCK AHEAD JUMP OR TURN", px, 318, (190, 200, 215), 1)
    hp = max(0.0, min(1.0, num(state.get("health")) / 20.0))
    rect(px, 346, 300, 22, (60, 64, 72))
    rect(px, 346, int(300 * hp), 22, (90, 200, 110))

    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(
            ">I", zlib.crc32(tag + data) & 0xffffffff)

    raw = b"".join(b"\x00" + buf[y * w * 3:(y + 1) * w * 3] for y in range(h))
    png = (b"\x89PNG\r\n\x1a\n"
           + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
           + chunk(b"IDAT", zlib.compress(raw, 6))
           + chunk(b"IEND", b""))
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(png)
    return path


# ---------------------------------------------------------------- bridge 控制
class Controller:
    # 类级默认值：兼容绕过 __init__ 的单元测试构造
    _last_pos = None
    _anchor = None
    _stuck_steps = 0
    _escape_count = 0
    _escape_phase = 0
    _ladder_phase = 0
    _unreachable = False
    _net_progress = 0.0
    _pathfinder_available = False
    _travel = 0.0

    def __init__(self, proc, stderr_file=None):
        self.proc = proc
        self._stderr_file = stderr_file
        self._id = 0
        self._buf = ""       # 跨 select 累积的半行（bridge 可能分多次写一行 JSON）
        self._last_pos = None
        self._anchor = None
        self._stuck_steps = 0
        self._escape_count = 0
        self._escape_phase = 0
        self._ladder_phase = 0
        self._unreachable = False
        self._net_progress = 0.0
        self._pathfinder_available = False
        self._travel = 0.0

    def _fd(self):
        fn = getattr(self.proc.stdout, "fileno", None)
        return fn() if callable(fn) else self.proc.stdout

    def _write(self, obj):
        if self.proc.poll() is not None:
            raise RuntimeError("Mineflayer bridge 已退出")
        # 管道为二进制（text=False, bufsize=0）；自行编码并补换行。
        self.proc.stdin.write((json.dumps(obj, ensure_ascii=False) + "\n").encode("utf-8"))
        self.proc.stdin.flush()

    def _read_line(self, timeout):
        deadline = time.monotonic() + max(0.0, timeout)
        while True:
            # 只有真正读到换行符才切出一行；半行继续攒，绝不调用阻塞的 readline()。
            while "\n" in self._buf:
                line, self._buf = self._buf.split("\n", 1)
                if not line.strip():
                    continue
                try:
                    msg = json.loads(line)
                except (ValueError, TypeError):
                    continue
                if isinstance(msg, dict):
                    return msg
            left = deadline - time.monotonic()
            if left <= 0:
                raise TimeoutError("等待 Mineflayer bridge 响应超时")
            try:
                ready, _, _ = select.select([self.proc.stdout], [], [], left)
            except (OSError, ValueError):
                raise RuntimeError("Mineflayer bridge stdout 不可用")
            if not ready:
                continue
            try:
                chunk = os.read(self._fd(), 4096)
            except (OSError, ValueError):
                raise RuntimeError("Mineflayer bridge stdout 不可用")
            if not chunk:
                raise RuntimeError("Mineflayer bridge 连接关闭")
            self._buf += chunk.decode("utf-8", "replace")

    def _drain_available(self):
        """非阻塞丢弃非请求消息，避免缓冲区堆积（poll 用，不阻塞等待）。"""
        try:
            ready, _, _ = select.select([self.proc.stdout], [], [], 0)
        except (OSError, ValueError):
            return
        if not ready:
            return
        try:
            chunk = os.read(self._fd(), 4096)
        except (OSError, ValueError):
            return
        if not chunk:
            return
        self._buf += chunk.decode("utf-8", "replace")
        while "\n" in self._buf:
            line, self._buf = self._buf.split("\n", 1)
            if line.strip():
                try:
                    json.loads(line)   # 合法 JSON 行直接丢弃；非法行同样不回传
                except (ValueError, TypeError):
                    pass

    def _request(self, cmd, timeout=REQUEST_TIMEOUT):
        self._id += 1
        cid = self._id
        self._write(dict(cmd, id=cid))
        deadline = time.monotonic() + timeout
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                raise TimeoutError("等待 Mineflayer bridge 响应超时")
            msg = self._read_line(left)
            if msg.get("type") == "error":
                # fail-fast：bot 断线等错误不再当普通消息打印后空等到超时。
                raise RuntimeError(str(msg.get("message"))[:200])
            if msg.get("id") == cid:
                return msg

    def _note_state(self, state):
        """攻略判据：相对锚点的净进展，而非帧间位移之和（避免来回抖动被算成探索）。"""
        if not isinstance(state, dict):
            return state
        pos = state.get("pos") or {}
        try:
            x, z = float(pos.get("x")), float(pos.get("z"))
        except (TypeError, ValueError):
            return state
        pf = state.get("pathfinder") or {}
        self._pathfinder_available = bool(pf.get("enabled"))
        if self._last_pos is not None:
            self._travel += math.hypot(x - self._last_pos[0], z - self._last_pos[1])
        policy = mc_guide.load_policy()
        anchor_eps = mc_guide.anchor_eps(policy)
        stuck_eps = float(policy["progressAnchor"].get("eps", STUCK_EPS))
        if self._anchor is None:
            self._anchor = (x, z)
            self._net_progress = 0.0
        else:
            net = math.hypot(x - self._anchor[0], z - self._anchor[1])
            self._net_progress = round(net, 2)
            if net >= anchor_eps:
                # 真正离开锚点 ≥ 攻略锚点距离：重置锚点与脱困阶梯
                self._anchor = (x, z)
                self._net_progress = 0.0
                self._stuck_steps = 0
                self._ladder_phase = 0
                self._unreachable = False
            elif self._last_pos is None or math.hypot(x - self._last_pos[0], z - self._last_pos[1]) < stuck_eps:
                self._stuck_steps += 1
            else:
                # 有抖动但没离开锚点（绕圈/贴墙来回蹭）同样累积卡住计数
                self._stuck_steps += 1
        self._last_pos = (x, z)
        state["stuckSteps"] = self._stuck_steps
        state["escapeCount"] = self._escape_count
        state["travel"] = round(self._travel, 2)
        state["netProgress"] = self._net_progress
        state["ladderPhase"] = self._ladder_phase
        state["unreachable"] = self._unreachable
        return state

    def _control_request(self, command):
        result = self._request(command, timeout=8)
        if not result.get("ok"):
            raise RuntimeError(result.get("reason") or "Mineflayer 拒绝动作")
        return [dict(command, result=result)]

    def pause(self):
        """撤销 A* 目标和正在进行的动作，不触发探索或脱困。"""
        self._stuck_steps = self._ladder_phase = 0
        self._anchor = None
        return self._control_request({"type": "pause"})

    def apply_model(self, action, *, collect=None):
        """独占式直控。保留 33 ms 切片顺序，等待本次动作释放后再推进。"""
        if not action:
            return self.pause()
        if not isinstance(action, dict):
            self.pause()
            raise ValueError("模型动作必须是对象")
        keys = action.get("keys_33ms", [])
        mouse = action.get("mouse", {})
        try:
            if not isinstance(keys, list) or len(keys) > 6 or not isinstance(mouse, dict):
                raise ValueError("无效动作结构")
            chunks = []
            for chunk in keys:
                if isinstance(chunk, str):
                    chunk = [chunk]
                if (not isinstance(chunk, list) or len(chunk) > 16
                        or any(not isinstance(k, str) or len(k) > 24 for k in chunk)):
                    raise ValueError("无效按键切片")
                chunks.append([k.strip().lower() for k in chunk])
            delta = {}
            for field, limit in (("dx", 150), ("dy", 150), ("wheel", 10)):
                v = mouse.get(field, 0)
                if type(v) not in (int, float) or not -limit <= v <= limit or int(v) != v:
                    raise ValueError(f"无效鼠标参数 {field}")
                delta[field] = int(v)
            cmd = {"type": "model", "keys": chunks, **delta}
            if collect is not None:
                # 约束来自宿主的当前子目标，绝不能从视觉模型的动作里取。
                if (not isinstance(collect, dict) or set(collect) != {"item", "target"}
                        or not isinstance(collect["item"], str) or collect["item"] not in COLLECT_LOGS
                        or type(collect["target"]) is not int or not 1 <= collect["target"] <= 64):
                    raise ValueError("无效原木采集目标")
                dig = chunks == [["lb"]] * 6
                if delta["wheel"] or (not dig and any(k not in COLLECT_MOTION for s in chunks for k in s)):
                    raise ValueError("原木采集仅允许转向、移动或连续六片左键挖掘")
                cmd["collect"] = dict(collect)
        except ValueError:
            self.pause()
            raise
        if not any(chunks) and not any(delta.values()):
            return self.pause()
        return self._control_request(cmd)

    def apply(self, action):
        """按攻略驱动移动：A* 寻路优先，卡住走 repath→jump→backoff 三级阶梯。"""
        commands = []
        if self._pathfinder_available:
            # 攻略：由 A* 寻路器主导移动，模型只做视角微调，不再直接按 W 顶墙。
            exp = {"type": "explore", "source": "guide-pathfinder"}
            self._write(exp)
            commands.append(exp)
            for cmd in action_to_commands(action):
                if cmd.get("type") == "look":
                    self._write(cmd)
                    commands.append(cmd)
        else:
            commands = action_to_commands(action)
            for cmd in commands:
                self._write(cmd)

        policy = mc_guide.load_policy()
        threshold = int(policy["progressAnchor"].get("threshold", STUCK_THRESHOLD))
        order = mc_guide.escape_order(policy)
        max_cycles = mc_guide.max_ladder_cycles(policy)
        if self._stuck_steps >= threshold:
            if self._pathfinder_available:
                # 阶梯第 1 级：先真停旧路径并重规划，不立刻盲跳
                rp = {"type": "repath", "source": "auto-escape", "step": "repath"}
                self._write(rp)
                commands.append(rp)
            extra = escape_commands(self._ladder_phase, order)
            for cmd in extra:
                self._write(cmd)
            commands.extend(extra)
            self._stuck_steps = 0
            self._escape_count += 1
            self._escape_phase += 1
            self._ladder_phase += 1
            if self._ladder_phase >= max_cycles * max(1, len(order)):
                # 攻略：阶梯用尽 → 如实标记 unreachable，换目标，不无限瞎跳
                self._unreachable = True
                self._anchor = self._last_pos
                self._ladder_phase = 0
        return commands

    def _read_state(self, *, read_only):
        st = self._request({"type": "state", "readOnly": read_only}, timeout=12)
        state = st.get("data")
        if not st.get("ok") or not isinstance(state, dict) or not state.get("blocks"):
            raise RuntimeError(st.get("reason") or "world_not_ready: 方块采样为空")
        return state

    def snapshot(self):
        """只读复查目标和背包，不计入探索的位移或卡住步数。"""
        return self._read_state(read_only=True)

    def render_view(self, path):
        """渲染失败时只在实际采样成功后生成状态图，禁止空地图驱动机器人。"""
        try:
            res = self._request({"type": "render", "path": str(path)}, timeout=45)
        except RuntimeError:
            raise
        except Exception as exc:
            res = {"reason": str(exc)[:200]}
        state = self._read_state(read_only=False)
        self._note_state(state)
        if res.get("ok") and Path(res.get("path") or path).exists():
            return {"mode": res.get("mode", "offscreen"), "path": str(path),
                    "state": state, "reason": res.get("reason")}
        _draw_schematic(state, path)
        return {"mode": "schematic", "path": str(path), "state": state,
                "reason": res.get("reason") or "bridge 未返回离屏画面"}

    def poll(self):
        rc = self.proc.poll()
        if rc is None:
            self._drain_available()   # 非请求消息忽略，避免缓冲区堆积
        return rc

    def stop(self):
        try:
            self._write({"type": "stop"})
        except Exception:
            pass
        try:
            self.proc.stdin.close()
        except Exception:
            pass
        try:
            self.proc.wait(timeout=4)
        except subprocess.TimeoutExpired:
            try:
                self.proc.terminate()
                self.proc.wait(timeout=2)
            except Exception:
                try:
                    self.proc.kill()
                    self.proc.wait(timeout=2)
                except Exception:
                    pass
        try:
            self.proc.stdout.close()   # 二进制流同样直接 close
        except Exception:
            pass
        self._buf = ""
        if self._stderr_file is not None:
            try:
                self._stderr_file.seek(0)
                tail = self._stderr_file.read()[-1200:]
                if tail.strip():
                    print(f"[mc-bridge stderr] {tail.strip()}", file=sys.stderr)
                self._stderr_file.close()
            except Exception:
                pass

    def __del__(self):
        try:
            if self.proc.poll() is None:
                self.stop()
        except Exception:
            pass


def start(host="127.0.0.1", port=25565, username="AutoPlayBot"):
    """启动 bridge 并等待 ready；超时/异常则终止进程并抛错，不留后台进程。"""
    avail = available()
    if not avail.get("ok"):
        raise RuntimeError(avail.get("hint") or "Mineflayer 依赖不可用")
    ensure_pathfinder_patch()
    stderr_file = tempfile.TemporaryFile(mode="w+", encoding="utf-8", errors="replace")
    env = os.environ.copy()
    env.pop("AUTOPLAY_QWEN_API_KEY", None)
    # .app bundle 里的 mc_bridge.js 位于 Resources，依赖装在项目的 bridge 目录；
    # 用 NODE_PATH 指向它，保证 bundle 启动也能 require 到 mineflayer。
    env["NODE_PATH"] = os.pathsep.join(
        [str(BRIDGE_DIR / "node_modules"), env.get("NODE_PATH", "")]).rstrip(os.pathsep)
    proc = subprocess.Popen(
        [avail["node"], str(BRIDGE_JS), "--host", str(host), "--port", str(port),
         "--username", str(username), "--policy", str(mc_guide.policy_path())],
        cwd=str(BRIDGE_DIR), env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        stderr=stderr_file, text=False, bufsize=0, start_new_session=True)
    ctrl = Controller(proc, stderr_file)
    try:
        deadline = time.monotonic() + READY_TIMEOUT
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                raise TimeoutError(f"等待 Mineflayer ready 超时 {READY_TIMEOUT}s")
            msg = ctrl._read_line(left)
            if msg.get("type") == "ready":
                return ctrl
            if msg.get("type") == "error":
                raise RuntimeError(f"bridge 错误: {str(msg.get('message'))[:200]}")
    except Exception:
        ctrl.stop()
        raise


# ---------------------------------------------------------------- CLI（前置依赖检查，不联网、不启动游戏）
def _main():
    import argparse
    ap = argparse.ArgumentParser(description="Minecraft 协议控制器诊断")
    sub = ap.add_subparsers(dest="command")
    sub.add_parser("probe", help="检查 node + mineflayer 依赖，输出一行 JSON")
    args = ap.parse_args()
    if args.command == "probe":
        print(json.dumps(available(), ensure_ascii=False))
    else:
        ap.print_help()
    return 0


if __name__ == "__main__":
    sys.exit(_main())
