#!/usr/bin/env python3
"""AutoPlay — 自动玩游戏。

界面三件事：
  1. 模型选择（MLX 本地 / Ollama，标明能否看图、能否驱动）
  2. 游戏对象选择：本地游戏（自动检测已安装的）/ 游戏网页（内置 + 自己加网址）
  3. 运行状态与日志

内部路由：
  本地游戏 → desktop_play.py（截图 → 所选模型决策 → 键鼠执行）
  游戏网页 → autoplay.py（v2 通用探测 / FPS 确定性瞄准）

零额外依赖：Python 标准库 + tkinter。
"""
import atexit
import fcntl
import json
import os
import queue
import re
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

import tkinter as tk
from tkinter import ttk, messagebox, filedialog

SRC_DIR = Path(__file__).resolve().parent          # 脚本目录（开发态或 .app bundle 内）
ROOT = Path.home() / ".dsh" / "team-game"
APP_DIR = ROOT / "app"                             # 状态/锁/运行产物固定写项目目录，不污染 bundle
STATE_FILE = APP_DIR / ".service-state.json"
LOCK_FILE = APP_DIR / ".app.lock"
MAX_LOG_LINES = 2000                       # 运行日志最多保留的行数，防止无限增长
KNOWN_SCRIPTS = ("console_app", "autoplay", "desktop_play", "mc_bridge")  # 孤儿归属校验用


def _in_bundle(name, fallback):
    p = SRC_DIR / name
    return p if p.exists() else Path(fallback)


AUTOPLAY = _in_bundle("autoplay.py", ROOT / "app" / "autoplay.py")
DESKTOP_PLAY = _in_bundle("desktop_play.py", ROOT / "app" / "desktop_play.py")
LOCALGAMES = _in_bundle("localgames.py", ROOT / "app" / "localgames.py")
WEBGAMES = _in_bundle("webgames.py", ROOT / "app" / "webgames.py")
MODELS = _in_bundle("models.py", ROOT / "app" / "models.py")
MC_CONTROLLER = _in_bundle("mc_controller.py", ROOT / "app" / "mc_controller.py")

PY = sys.executable
NODE = shutil.which("node") or str(Path.home() / ".workbuddy/binaries/node/platforms/darwin-arm64/versions/22.23.4-6/bin/node")
EGO = shutil.which("ego-browser") or str(Path.home() / ".local/bin/ego-browser")
CLICLICK = shutil.which("cliclick") or "/opt/homebrew/bin/cliclick"

ENV = os.environ.copy()
# 沙箱会用 PYTHONPATH 注入 sitecustomize 代理，子进程脱离宿主会话后读文件会失败
# （表现为静态服务 404、推理服务 500）。子进程一律不带它。
ENV.pop("PYTHONPATH", None)
ENV.pop("PYTHONSTARTUP", None)
_path = [str(Path(NODE).parent), str(Path(EGO).parent), str(Path(CLICLICK).parent), ENV.get("PATH", "")]
ENV["PATH"] = os.pathsep.join(dict.fromkeys(_path))

BG = "#1e1e2e"
PANEL = "#252538"
PANEL2 = "#2c2c40"
TEXT = "#cdd6f4"
SUB = "#9399b2"
BLUE = "#89b4fa"
GREEN = "#a6e3a1"
RED = "#f38ba8"
YELLOW = "#f9e2af"
TEAL = "#94e2d5"
BORDER = "#313244"
FONT = "PingFang SC"
MONO = "Menlo"

ADVANCED = {
    "自检": [
        ("环境自检", f'"{PY}" "{SRC_DIR / "console_app.py"}" --selfcheck', str(ROOT)),
    ],
    "引擎测试": [
        ("v2 动作单测", "node test-actions.mjs", str(ROOT / "v2")),
        ("Lumine2 工具单测", "node test-tools.mjs", str(ROOT / "lumine2")),
        ("Hybrid 瞄准单测", "node test-aim.mjs", str(ROOT / "hybrid")),
        ("v3 回归门", "node gate.mjs", str(ROOT / "v3")),
    ],
    "模型/游戏": [
        ("扫描模型", f'"{PY}" "{MODELS}" list', str(APP_DIR)),
        ("扫描本地游戏", f'"{PY}" "{LOCALGAMES}" scan', str(APP_DIR)),
    ],
}

REPORTS = [
    ("项目总览", ROOT / "FINDINGS.md"),
    ("灭灯/扫雷 v2 发现", ROOT / "v2/FINDINGS-v2.md"),
    ("3D 射击对照", ROOT / "hybrid/FINDINGS-hybrid10.md"),
    ("Minecraft 测试", ROOT / "minecraft/FINDINGS-mc.md"),
    ("论文精读", ROOT / "papers/FINDINGS-papers.md"),
]


# ---------------------------------------------------------------- 单实例守卫
def _pid_alive(pid):
    if not pid:
        return False
    try:
        os.kill(int(pid), 0)
        return True
    except (ProcessLookupError, ValueError):
        return False
    except PermissionError:
        return True


class SingleInstance:
    """文件锁 + PID 校验：保证同一时刻只有一个实例在跑。"""

    def __init__(self, path=LOCK_FILE):
        self.path = Path(path)
        self.fd = None

    def acquire(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.fd = open(self.path, "a+")
        try:
            fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            self.fd.seek(0)
            raw = self.fd.read().strip()
            old_pid = int(raw) if raw.isdigit() else None
            if _pid_alive(old_pid):
                self._activate_existing(old_pid)
                return False
            self.fd.close()
            self.fd = None
            return self.acquire()
        self.fd.seek(0)
        self.fd.truncate()
        self.fd.write(str(os.getpid()))
        self.fd.flush()
        atexit.register(self.release)
        return True

    @staticmethod
    def _activate_existing(pid):
        try:
            subprocess.run(["osascript", "-e",
                            f'tell application "System Events" to set frontmost of '
                            f'(first process whose unix id is {pid}) to true'],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
        except Exception:
            pass

    def release(self):
        if self.fd:
            try:
                fcntl.flock(self.fd, fcntl.LOCK_UN)
                self.fd.close()
            except Exception:
                pass
            self.fd = None
        try:
            raw = self.path.read_text().strip() if self.path.exists() else ""
            if raw == str(os.getpid()):
                self.path.unlink(missing_ok=True)
        except Exception:
            pass


def port_open(port, host="127.0.0.1"):
    try:
        with socket.create_connection((host, port), timeout=0.3):
            return True
    except Exception:
        return False


def service_health():
    try:
        with urllib.request.urlopen("http://127.0.0.1:8909/", timeout=1) as r:
            return json.loads(r.read())
    except Exception:
        return None


def static_ok():
    try:
        with urllib.request.urlopen("http://127.0.0.1:8899/lights.html", timeout=1.2) as r:
            return r.status == 200
    except Exception:
        return False


def ollama_tags():
    try:
        with urllib.request.urlopen("http://127.0.0.1:11434/api/tags", timeout=1.2) as r:
            return json.loads(r.read()).get("models", [])
    except Exception:
        return None


def run_json(script, *args, timeout=25):
    """调用同目录脚本拿 JSON（扫描类操作）。"""
    try:
        p = subprocess.run([PY, str(script), *args], capture_output=True, text=True,
                           timeout=timeout, env=ENV, cwd=str(APP_DIR))
        if p.returncode != 0:
            return None
        return json.loads(p.stdout.strip().splitlines()[-1])
    except Exception:
        return None


# ---------------------------------------------------------------- 命令构造（纯函数，便于单测）
_MC_HOST_RE = re.compile(r"^[A-Za-z0-9.:-]+$")


def valid_mc_host(host):
    """MC 服地址白名单：字母数字、点、连字符、冒号（IPv6）；空格/引号/斜杠一律拒绝。"""
    return bool(_MC_HOST_RE.fullmatch(str(host or "").strip()))


def build_local_cmd(py, script, target, steps, model_id, controller="input",
                    host=None, port=None, allow_control=False):
    """本地游戏命令：argv list，不经 shell。mineflayer 永远不带接管键鼠参数。"""
    cmd = [str(py), str(script), "--target", str(target),
           "--steps", str(steps), "--model", str(model_id)]
    if controller == "mineflayer":
        cmd += ["--controller", "mineflayer", "--mc-host", str(host),
                "--mc-port", str(port)]
    elif allow_control:
        cmd += ["--allow-control", "--launch", "--wait", "12"]
    return cmd


def build_web_cmd(py, script, target, steps):
    """网页游戏命令：argv list，不经 shell。"""
    return [str(py), str(script), "play", str(target), "--steps", str(steps)]


def cmd_display(cmd):
    """日志显示命令：list 用 shlex.join；str（仅高级窗口硬编码命令）原样。"""
    return shlex.join([str(x) for x in cmd]) if isinstance(cmd, (list, tuple)) else str(cmd)


def cmd_has(cmd, *tokens):
    """同时兼容 argv list 与旧字符串命令的 flag 判断。"""
    if isinstance(cmd, (list, tuple)):
        return all(str(t) in cmd for t in tokens)
    text = str(cmd)
    return all(str(t) in text for t in tokens)


def selfcheck_text():
    models = run_json(MODELS, "list") or []
    games = run_json(LOCALGAMES, "scan") or []
    cur = next((m for m in models if m["id"] == (run_json(MODELS, "current") or {}).get("id")), None)
    lines = ["=== AutoPlay 运行状态 ===", f"项目根目录: {ROOT}", ""]
    for name, ok in [
        ("自动玩引擎", AUTOPLAY.exists()),
        ("本地游戏驱动", DESKTOP_PLAY.exists()),
        ("node", Path(NODE).exists()),
        ("ego-browser", Path(EGO).exists()),
        ("cli-click", Path(CLICLICK).exists()),
        ("浏览器通道 :3000", port_open(3000)),
        ("游戏服务 :8899", static_ok()),
        ("推理服务 :8909", service_health() is not None),
    ]:
        lines.append(f"  {'✓' if ok else '✗'} {name}")
    lines += ["", f"模型 {len(models)} 个" + (f"，当前：{cur['name']}（{cur['source']}）" if cur else ""),
              f"本地游戏 {len(games)} 个" + ("：" + "、".join(g["name"] for g in games) if games else "（未检测到）")]
    return "\n".join(lines)


# ---------------------------------------------------------------- 主应用
class App:
    def __init__(self, root):
        self.root = root
        self.q = queue.Queue()
        self.proc = None
        self.proc_lock = threading.Lock()
        self.current_report = None
        self.mode = "local"          # local | web
        self.local_items = []
        self.web_items = []
        self.selected_local = None
        self.selected_web = None
        self.models = []
        self.model = None
        self._imgs = []
        self._health_busy = False
        self._pending_play = None
        self._run_requested = False   # 已发起运行、后台线程尚未回填 proc 的空窗
        self._games_loaded = False
        self.root.protocol("WM_DELETE_WINDOW", self.on_close)
        self.build()
        self._cleanup_orphans()
        # 首帧显示后再扫描，避免开窗卡顿；仍在 Tk 主线程，安全操作控件
        self.root.after(80, self._startup_scan)
        self.poll()
        self.root.after(3000, self._auto_health)

    def _startup_scan(self):
        """延迟到首帧之后的模型/游戏/健康扫描（不挪到后台线程操作 Tk）。"""
        self.reload_models()
        self.reload_games()
        self.refresh_health()

    def _auto_health(self):
        self.refresh_health()
        self.root.after(4000, self._auto_health)

    # ---------- 进程守卫 ----------
    def _orphan_log(self, text):
        """孤儿清理在 build() 之后运行，优先写日志；失败则落 stderr，绝不静默。"""
        try:
            self.term_insert(text, "warn")
        except Exception:
            print(text.strip(), file=sys.stderr)

    def _cleanup_orphans(self):
        cmd_lock = APP_DIR / ".command-pgid"
        if not cmd_lock.exists():
            return
        try:
            raw = cmd_lock.read_text().strip()
        except Exception:
            raw = ""
        finally:
            try:
                cmd_lock.unlink(missing_ok=True)
            except Exception:
                pass
        # 新格式 JSON {"pgid":..,"pid":..}；旧格式纯 int 保持原行为。
        pgid = pid = None
        try:
            data = json.loads(raw)
            if isinstance(data, dict):
                pgid, pid = int(data.get("pgid")), int(data.get("pid"))
            else:
                pgid = int(data)
        except Exception:
            return
        if pgid is None:
            return
        if pid is not None:
            # PGID 可能被系统重用：先确认 PID 仍属于记录的进程组，且命令行是本项目脚本，
            # 两项都满足才 killpg；无法确认则跳过，绝不误杀无关进程组。
            try:
                if os.getpgid(pid) != pgid:
                    self._orphan_log(f"[清理] 跳过：pid={pid} 的进程组已变更（记录 pgid={pgid}）\n")
                    return
                out = subprocess.run(["ps", "-p", str(pid), "-o", "command="],
                                     capture_output=True, text=True, timeout=3).stdout or ""
                if not any(tok in out for tok in (str(ROOT),) + KNOWN_SCRIPTS):
                    self._orphan_log(f"[清理] 跳过：pid={pid} 命令行不属于本项目（{out.strip()[:120]}）\n")
                    return
            except Exception as e:
                self._orphan_log(f"[清理] 跳过：无法确认 pid={pid} 归属（{str(e)[:80]}）\n")
                return
        try:
            os.killpg(pgid, 0)
            os.killpg(pgid, signal.SIGTERM)
            self._orphan_log(f"[清理] 已终止上次遗留的进程组 pgid={pgid}\n")
        except (ProcessLookupError, ValueError, FileNotFoundError, PermissionError):
            pass

    def on_close(self):
        with self.proc_lock:
            p = self.proc
        if p and p.poll() is None:
            if not messagebox.askyesno("退出", "自动玩正在进行，退出将终止它。确定吗？"):
                return   # 点「否」：既不终止进程，也不关闭窗口
            try:
                os.killpg(os.getpgid(p.pid), signal.SIGTERM)
            except Exception:
                pass
        self.root.destroy()

    # ---------- UI ----------
    def build(self):
        self.root.title("AutoPlay — 自动玩游戏")
        self.root.geometry("1180x900")
        self.root.minsize(1060, 820)
        self.root.configure(bg=BG)

        st = ttk.Style()
        st.theme_use("clam")
        st.configure(".", background=BG, foreground=TEXT, font=(FONT, 13), borderwidth=0)
        st.configure("TFrame", background=BG)
        st.configure("Panel.TFrame", background=PANEL)
        st.configure("Card.TFrame", background=PANEL2)
        st.configure("TLabel", background=BG, foreground=TEXT, font=(FONT, 13))
        st.configure("Panel.TLabel", background=PANEL, foreground=TEXT, font=(FONT, 13))
        st.configure("Card.TLabel", background=PANEL2, foreground=TEXT, font=(FONT, 13))
        st.configure("Sub.TLabel", background=PANEL2, foreground=SUB, font=(FONT, 11))
        st.configure("CardSub.TLabel", background=PANEL2, foreground=SUB, font=(FONT, 11))
        st.configure("Hero.TLabel", background=PANEL, foreground=BLUE, font=(FONT, 15, "bold"))
        st.configure("TButton", background=PANEL2, foreground=TEXT, font=(FONT, 12), padding=6)
        st.map("TButton", background=[("active", BORDER)], foreground=[("active", BLUE)])
        st.configure("Accent.TButton", background=BLUE, foreground="#11111b", font=(FONT, 15, "bold"), padding=12)
        st.map("Accent.TButton", background=[("active", TEAL)])
        st.configure("Stop.TButton", background=RED, foreground="#11111b", font=(FONT, 12, "bold"), padding=6)
        st.configure("Card.TCheckbutton", background=BG, foreground=TEXT, font=(FONT, 11))
        st.map("Card.TCheckbutton", background=[("active", BG)], foreground=[("active", BLUE)])
        st.configure("TabOff.TButton", background=PANEL, foreground=SUB, font=(FONT, 13, "bold"), padding=(14, 6))
        st.map("TabOff.TButton", background=[("active", BORDER)])
        st.configure("TabOn.TButton", background=BORDER, foreground=BLUE, font=(FONT, 13, "bold"), padding=(14, 6))
        st.configure("TEntry", fieldbackground="#181825", foreground=TEXT, insertcolor=TEXT,
                     font=(FONT, 12), borderwidth=1)
        st.configure("TCombobox", fieldbackground="#181825", foreground=TEXT, font=(FONT, 12),
                     arrowcolor=TEXT, borderwidth=1)
        st.map("TCombobox", fieldbackground=[("readonly", "#181825")],
               foreground=[("readonly", TEXT)], selectbackground=[("readonly", "#181825")],
               selectforeground=[("readonly", TEXT)])

        # 顶栏
        top = ttk.Frame(self.root, style="Panel.TFrame", height=52)
        top.pack(fill="x", side="top")
        ttk.Label(top, text="  ▶ AutoPlay", style="Hero.TLabel").pack(side="left", padx=(6, 6))
        ttk.Label(top, text="自动玩游戏", style="Panel.TLabel", foreground=SUB).pack(side="left")
        ttk.Button(top, text="高级 ▾", style="TButton", command=self.toggle_advanced).pack(side="right", padx=12)

        body = ttk.Frame(self.root, style="Panel.TFrame")
        body.pack(fill="both", expand=True, padx=16, pady=(4, 14))

        # ---- 状态 + 模型 ----
        card = ttk.Frame(body, style="Card.TFrame")
        card.pack(fill="x")
        inner = ttk.Frame(card, style="Card.TFrame")
        inner.pack(fill="x", padx=18, pady=14)
        self.health_dot = tk.Label(inner, text="●", fg=SUB, bg=PANEL2, font=(FONT, 26))
        self.health_dot.pack(side="left", padx=(0, 14))
        txt = ttk.Frame(inner, style="Card.TFrame")
        txt.pack(side="left", fill="x", expand=True)
        self.health_title = ttk.Label(txt, text="正在检测…", style="Card.TLabel", font=(FONT, 19, "bold"))
        self.health_title.pack(anchor="w")
        self.health_sub = ttk.Label(txt, text="", style="CardSub.TLabel", font=(FONT, 11))
        self.health_sub.pack(anchor="w", pady=(2, 0))

        right = ttk.Frame(inner, style="Card.TFrame")
        right.pack(side="right")
        ttk.Label(right, text="使用的模型", style="CardSub.TLabel").grid(row=0, column=0, sticky="w")
        self.model_box = ttk.Combobox(right, state="readonly", width=48, font=(FONT, 12))
        self.model_box.grid(row=1, column=0, sticky="ew", pady=(2, 4))
        self.model_box.bind("<<ComboboxSelected>>", self._on_model_pick)
        self.model_info = ttk.Label(right, text="", style="CardSub.TLabel", foreground=SUB,
                                    wraplength=430, justify="left")
        self.model_info.grid(row=2, column=0, sticky="w")
        btns = ttk.Frame(right, style="Card.TFrame")
        btns.grid(row=3, column=0, sticky="ew", pady=(6, 0))
        ttk.Button(btns, text="立即检测", style="TButton", command=self.refresh_health).pack(side="left")
        self.fix_btn = ttk.Button(btns, text="启动模型", style="Accent.TButton", command=self.start_service_bg)
        self.fix_btn.pack(side="left", padx=(6, 0))

        # ---- 子状态 ----
        grid = ttk.Frame(body, style="Panel.TFrame")
        grid.pack(fill="x", pady=(10, 0))
        for i in range(4):
            grid.columnconfigure(i, weight=1, uniform="h")
        self.checks = []
        for i, (key, title) in enumerate([("infer", "推理模型"), ("browser", "浏览器通道"),
                                          ("engine", "本地驱动"), ("static", "游戏服务")]):
            c = ttk.Frame(grid, style="Card.TFrame")
            c.grid(row=0, column=i, sticky="nsew", padx=(0 if i == 0 else 8, 0))
            head = ttk.Frame(c, style="Card.TFrame")
            head.pack(fill="x", padx=12, pady=(8, 0))
            dot = tk.Label(head, text="●", fg=SUB, bg=PANEL2, font=(MONO, 10))
            dot.pack(side="left")
            ttk.Label(head, text=title, style="Card.TLabel", font=(FONT, 11, "bold")).pack(side="left", padx=(6, 0))
            val = ttk.Label(c, text="检测中…", style="Card.TLabel", font=(FONT, 12, "bold"),
                            wraplength=220, justify="left")
            val.pack(anchor="w", padx=12, pady=(4, 0))
            hint = ttk.Label(c, text="", style="CardSub.TLabel", wraplength=220, justify="left")
            hint.pack(anchor="w", padx=12, pady=(1, 8))
            self.checks.append((key, dot, val, hint))

        # ---- 游戏对象选择 ----
        tabs = ttk.Frame(body, style="Panel.TFrame")
        tabs.pack(fill="x", pady=(14, 6))
        self.tab_local = ttk.Button(tabs, text="本地游戏", style="TabOn.TButton",
                                    command=lambda: self.switch_mode("local"))
        self.tab_local.pack(side="left")
        self.tab_web = ttk.Button(tabs, text="游戏网页", style="TabOff.TButton",
                                  command=lambda: self.switch_mode("web"))
        self.tab_web.pack(side="left", padx=(6, 0))
        self.scan_hint = ttk.Label(tabs, text="", style="Panel.TLabel", foreground=SUB, font=(FONT, 10))
        self.scan_hint.pack(side="left", padx=12)
        ttk.Button(tabs, text="重新检测", style="TButton", command=self.reload_games).pack(side="right")
        self.add_btn = ttk.Button(tabs, text="添加应用…", style="TButton", command=self.add_local_app)
        self.add_btn.pack(side="right", padx=(0, 6))

        self.picker = tk.Frame(body, bg=BG)
        self.picker.pack(fill="x")
        self._cols = 4
        # 只在列数变化时重排；否则 <Configure> 里销毁子控件会再次触发 Configure，
        # 形成无限重建（闪烁 + 高 CPU）。
        self.picker.bind("<Configure>", self._on_picker_configure)

        # ---- 行动区 ----
        act = ttk.Frame(body, style="Panel.TFrame")
        act.pack(fill="x", pady=(12, 6))
        self.play_btn = ttk.Button(act, text="▶  开始自动玩", style="Accent.TButton", command=self.start_play)
        self.play_btn.pack(side="left")
        self.stop_btn = ttk.Button(act, text="■ 停止", style="Stop.TButton", command=self.stop_command, state="disabled")
        self.stop_btn.pack(side="left", padx=10)
        ttk.Label(act, text="步数", style="Panel.TLabel", foreground=SUB).pack(side="left", padx=(10, 4))
        self.steps_var = tk.StringVar(value="3")
        ttk.Entry(act, textvariable=self.steps_var, width=5).pack(side="left")
        # 默认不接管键鼠：勾选后才允许移动鼠标/按键/启动全屏游戏
        self.control_var = tk.BooleanVar(value=False)
        self.control_check = ttk.Checkbutton(act, text="允许接管键鼠", variable=self.control_var,
                                             style="Card.TCheckbutton")
        self.control_check.pack(side="left", padx=(12, 0))
        self.run_status = ttk.Label(act, text="待机", style="Panel.TLabel", foreground=SUB)
        self.run_status.pack(side="left", padx=12)
        self.scope_hint = ttk.Label(act, text="默认只观察，不动键鼠；勾选左侧才允许接管",
                                    style="Panel.TLabel", foreground=SUB, font=(FONT, 10))
        self.scope_hint.pack(side="left", padx=(0, 8))
        ttk.Button(act, text="清空日志", style="TButton",
                   command=lambda: self.term.delete("1.0", "end")).pack(side="right")

        # ---- 运行方式（第二行，仅本地游戏分区显示） ----
        self.mode_row = ttk.Frame(body, style="Panel.TFrame")
        self.mode_row.pack(fill="x", pady=(0, 6))
        ttk.Label(self.mode_row, text="运行方式", style="Panel.TLabel",
                  foreground=SUB).pack(side="left", padx=(2, 6))
        self.controller_var = tk.StringVar(value="input")
        self._controller_labels = {
            "input": "原链路（可观察/可授权接管）",
            "mineflayer": "Minecraft 免占用（零键鼠/零桌面）",
        }
        self._controller_display = tk.StringVar(value=self._controller_labels["input"])
        self.controller_box = ttk.Combobox(
            self.mode_row, state="readonly", width=36, font=(FONT, 12),
            textvariable=self._controller_display,
            values=[self._controller_labels["input"], self._controller_labels["mineflayer"]])
        self.controller_box.pack(side="left")
        self.controller_box.bind("<<ComboboxSelected>>", self._on_controller_pick)
        # MC 服地址 / 端口：仅 mineflayer 显示
        self.mc_fields = ttk.Frame(self.mode_row, style="Panel.TFrame")
        ttk.Label(self.mc_fields, text="MC 服地址", style="Panel.TLabel",
                  foreground=SUB).pack(side="left", padx=(14, 4))
        self.mc_host_var = tk.StringVar(value="127.0.0.1")
        ttk.Entry(self.mc_fields, textvariable=self.mc_host_var, width=16).pack(side="left")
        ttk.Label(self.mc_fields, text="端口", style="Panel.TLabel",
                  foreground=SUB).pack(side="left", padx=(10, 4))
        self.mc_port_var = tk.StringVar(value="25565")
        ttk.Entry(self.mc_fields, textvariable=self.mc_port_var, width=7).pack(side="left")
        self._on_controller_pick()   # 初始化显示/提示（默认 input）

        # ---- 日志 ----
        ttk.Label(body, text="运行日志", style="Panel.TLabel", foreground=TEAL, font=(FONT, 11)).pack(anchor="w", pady=(2, 3))
        self.term = tk.Text(body, wrap="word", bg="#11111b", fg=TEXT, font=(MONO, 11),
                            insertbackground=TEXT, relief="flat", padx=10, pady=6, height=12)
        self.term.pack(fill="both", expand=True)
        for tag, color in [("cmd", BLUE), ("ok", GREEN), ("err", RED), ("warn", YELLOW), ("info", SUB), ("out", TEXT)]:
            self.term.tag_configure(tag, foreground=color)

    # ---------- 运行方式 ----------
    def _on_controller_pick(self, _evt=None):
        """切换运行方式：mineflayer 显示 MC 服地址/端口、禁用键鼠接管并改提示。"""
        label = self._controller_display.get()
        choice = next((k for k, v in self._controller_labels.items() if v == label), "input")
        self.controller_var.set(choice)
        if choice == "mineflayer":
            self.mc_fields.pack(side="left")
            self.control_var.set(False)
            self.control_check.config(state="disabled")
            # 用户主动选择时才探测；build() 里的初始化调用不做同步子进程扫描
            pre = run_json(MC_CONTROLLER, "probe") if _evt is not None else None
            if pre is not None:
                self._mc_probe = pre
            known = pre if pre is not None else (getattr(self, "_mc_probe", None) or {})
            ready = bool(known.get("offscreenReady"))
            visual = "离屏 3D 真实画面" if ready else "状态示意图（非真实画面）"
            self.scope_hint.config(
                text=f"免占用：不截屏、不动键鼠、不占桌面；视觉：{visual}",
                foreground=YELLOW)
            if _evt is not None and not ready and hasattr(self, "term"):
                self.term_insert(f"[视觉] 当前视觉：{visual}\n", "warn")
        else:
            self.mc_fields.pack_forget()
            self.control_check.config(state="normal")
            self.scope_hint.config(
                text="默认只观察，不动键鼠；勾选左侧才允许接管",
                foreground=SUB)
        self._refresh_controls()

    # ---------- 按钮状态 ----------
    def _refresh_controls(self):
        """统一同步开始/停止按钮：运行中禁止重复开始；纯文本模型不能玩本地游戏。"""
        if not hasattr(self, "play_btn"):
            return
        running = bool(getattr(self, "_run_requested", False))
        if not running:
            with self.proc_lock:
                running = bool(self.proc and self.proc.poll() is None)
        pending = bool(getattr(self, "_pending_play", None))
        if running or pending:
            self.play_btn.config(state="disabled")
            self.stop_btn.config(state="normal" if running else "disabled")
            return
        self.stop_btn.config(state="disabled")
        blind = bool(self.model and self.model.get("drive") == "none")
        # 免占用模式目前只支持 Minecraft：非 MC 对象直接禁用开始键，避免点了才报错
        wrong_kind = False
        if (self.mode == "local" and getattr(self, "controller_var", None)
                and self.controller_var.get() == "mineflayer"):
            wrong_kind = bool(self.selected_local and self.selected_local.get("kind") != "minecraft")
        self.play_btn.config(
            state="disabled" if (self.mode == "local" and (blind or wrong_kind)) else "normal")

    # ---------- 模型 ----------
    def reload_models(self):
        self.models = run_json(MODELS, "list") or []
        cur = run_json(MODELS, "current") or {}
        self.model = next((m for m in self.models if m["id"] == cur.get("id")), None) or (self.models[0] if self.models else None)
        labels = [self._model_label(m) for m in self.models]
        self.model_box.configure(values=labels)
        if self.model:
            self.model_box.set(self._model_label(self.model))
        self._apply_model_info()

    @staticmethod
    def _model_label(m):
        drive = {"native": "原生动作", "intent": "视觉意图", "none": "纯文本"}[m["drive"]]
        bits = [m["source"], m["params"]]
        if m.get("sizeGB"):
            bits.append(f"{m['sizeGB']}GB")
        bits.append(drive)
        if not m.get("ready", True):
            bits.append("权重缺失")
        return f"{m['name']} ｜ " + " · ".join(bits)

    def _apply_model_info(self):
        m = self.model
        if not m:
            self.model_info.config(text="没有可用模型 · 请先添加模型", foreground=RED)
            return
        bits = [m["source"], m["params"]]
        if m.get("sizeGB"):
            bits.append(f"{m['sizeGB']}GB")
        bits.append({"native": "能直接出动作", "intent": "看画面给意图", "none": "不能看图"}[m["drive"]])
        if not m.get("ready", True) and m.get("note"):
            bits.append(m["note"])
        color = GREEN if (m["drive"] != "none" and m.get("ready", True)) else YELLOW
        self.model_info.config(text=" · ".join(bits), foreground=color)
        self._refresh_controls()

    def _on_model_pick(self, _evt=None):
        idx = self.model_box.current()
        if idx < 0 or idx >= len(self.models):
            return
        m = self.models[idx]
        run_json(MODELS, "set", m["id"])
        self.model = m
        self._apply_model_info()
        self.term_insert(f"[模型] 已切换到 {m['name']}（{m['source']}）\n", "cmd")
        if m["drive"] == "none":
            self.term_insert("[模型] 该模型不能看图，无法参与游戏决策\n", "warn")
        self.refresh_health()

    # ---------- 游戏列表 ----------
    def reload_games(self):
        self.local_items = run_json(LOCALGAMES, "scan") or []
        self.web_items = run_json(WEBGAMES, "list") or []
        if self.selected_local is None or not any(g["id"] == self.selected_local["id"] for g in self.local_items):
            self.selected_local = self.local_items[0] if self.local_items else None
        if self.selected_web is None or not any(g["id"] == self.selected_web["id"] for g in self.web_items):
            self.selected_web = self.web_items[0] if self.web_items else None
        self._layout_cards(force=True)
        self._update_hint()
        if getattr(self, "_games_loaded", False) and hasattr(self, "term"):
            self.term_insert(
                f"[检测] 已更新：本地游戏 {len(self.local_items)} 款 · 游戏网页 {len(self.web_items)} 个\n", "info")
        self._games_loaded = True

    def switch_mode(self, mode):
        self.mode = mode
        self.tab_local.config(style="TabOn.TButton" if mode == "local" else "TabOff.TButton")
        self.tab_web.config(style="TabOn.TButton" if mode == "web" else "TabOff.TButton")
        self.add_btn.config(text="添加应用…" if mode == "local" else "添加网址…",
                            command=self.add_local_app if mode == "local" else self.add_web_url)
        # 运行方式行只在本地游戏分区显示，网页分区隐藏
        if hasattr(self, "mode_row"):
            if mode == "web":
                self.mode_row.pack_forget()
            else:
                self.mode_row.pack(fill="x", pady=(0, 6))
        self._layout_cards(force=True)
        self._update_hint()
        self._refresh_controls()
        self.refresh_health()

    def _current_items(self):
        return self.local_items if self.mode == "local" else self.web_items

    def _update_hint(self):
        items = self._current_items()
        if self.mode == "local":
            sel = " · 已选中，可开始" if self.selected_local else " · 点卡片选择"
            self.scan_hint.config(text=f"已检测到 {len(items)} 款{sel}")
        else:
            sel = " · 已选中，可开始" if self.selected_web else " · 点卡片选择"
            self.scan_hint.config(text=f"{len(items)} 个游戏网页{sel}")

    def _on_picker_configure(self, event):
        cols = max(1, min(6, event.width // 240))
        if cols != self._cols:
            self._cols = cols
            self._layout_cards(force=True)

    def _layout_cards(self, force=False):
        for w in self.picker.winfo_children():
            w.destroy()
        self._imgs.clear()
        items = list(self._current_items())
        cols = getattr(self, "_cols", 4) or 4
        for i in range(cols):
            self.picker.columnconfigure(i, weight=1, uniform="c")
        for idx, it in enumerate(items):
            sel = ((self.mode == "local" and self.selected_local and it["id"] == self.selected_local["id"])
                   or (self.mode == "web" and self.selected_web and it["id"] == self.selected_web["id"]))
            self._make_card(self.picker, it, idx // cols, idx % cols, sel)
        if not items:
            tip = ("未检测到已安装的游戏。点右上「添加应用…」手动选一个 .app。"
                   if self.mode == "local" else "暂无游戏网页。点右上「添加网址…」添加网址后即可开始。")
            empty = tk.Label(self.picker, text=tip, bg=BG, fg=SUB, font=(FONT, 12))
            empty.grid(row=0, column=0, columnspan=cols, sticky="w", pady=18)

    def _make_card(self, parent, it, row, col, selected):
        bg = "#313244" if selected else PANEL2
        f = tk.Frame(parent, bg=bg,
                     highlightbackground=(BLUE if selected else BORDER), highlightthickness=2)
        f.grid(row=row, column=col, sticky="nsew", padx=(0 if col == 0 else 8, 0), pady=(0, 8))
        line1 = tk.Frame(f, bg=bg)
        line1.pack(fill="x", padx=10, pady=(8, 0))
        icon = it.get("icon")
        showed = False
        if icon and Path(icon).exists():
            try:
                img = tk.PhotoImage(file=icon)
                img = img.subsample(2, 2) if img.width() > 56 else img
                self._imgs.append(img)
                tk.Label(line1, image=img, bg=bg).pack(side="left", padx=(0, 8))
                showed = True
            except Exception:
                showed = False
        if not showed:
            fallback = "🌐" if self.mode == "web" else "🎮"
            if icon and not ("/" in str(icon) or "\\" in str(icon)):
                fallback = icon  # 网页游戏的 emoji 图标
            tk.Label(line1, text=fallback, bg=bg, fg=TEXT, font=(FONT, 20)).pack(side="left", padx=(0, 8))
        tk.Label(line1, text=it["name"], bg=bg, fg=TEXT if not selected else BLUE,
                 font=(FONT, 12, "bold"), anchor="w").pack(side="left")
        if selected:
            tk.Label(line1, text="✓ 已选", bg=bg, fg=GREEN,
                     font=(FONT, 10, "bold")).pack(side="left", padx=(6, 0))
        tk.Label(f, text=f"{it.get('source','')} · {it.get('note','')}"[:38], bg=bg, fg=SUB,
                 font=(FONT, 10), anchor="w").pack(fill="x", padx=10, pady=(1, 8))
        self._bind_click(f, lambda: self._select(it))

    def _bind_click(self, w, fn):
        w.bind("<Button-1>", lambda e: fn())
        for c in w.winfo_children():
            self._bind_click(c, fn)

    def _select(self, it):
        if self.mode == "local":
            self.selected_local = it
        else:
            self.selected_web = it
        self.steps_var.set(str(it.get("steps", 3)))
        self._layout_cards(force=True)
        kind = "本地游戏" if self.mode == "local" else "网页游戏"
        self.term_insert(f"[选择] {kind}：{it['name']}（{it.get('source','')}）\n", "info")
        self._refresh_controls()

    # ---------- 添加 ----------
    def add_local_app(self):
        p = filedialog.askopenfilename(title="选择游戏应用", initialdir="/Applications",
                                       filetypes=[("应用", "*.app"), ("全部", "*")])
        if not p:
            p = filedialog.askdirectory(title="选择游戏所在目录", initialdir="/Applications")
            if not p:
                return
        run_json(LOCALGAMES, "add", p)
        self.reload_games()
        self.term_insert(f"[本地游戏] 已添加 {p}\n", "ok")

    def add_web_url(self):
        win = tk.Toplevel(self.root)
        win.title("添加游戏网页")
        win.geometry("520x170")
        win.configure(bg=PANEL)
        ttk.Label(win, text="游戏网址", style="Panel.TLabel", foreground=SUB).pack(anchor="w", padx=16, pady=(16, 4))
        url_var = tk.StringVar()
        ttk.Entry(win, textvariable=url_var, width=64).pack(fill="x", padx=16)
        ttk.Label(win, text="名称（可留空）", style="Panel.TLabel", foreground=SUB).pack(anchor="w", padx=16, pady=(10, 4))
        name_var = tk.StringVar()
        ttk.Entry(win, textvariable=name_var, width=32).pack(fill="x", padx=16)

        def ok():
            url = url_var.get().strip()
            if not url:
                messagebox.showwarning("缺少网址", "请填入网址")
                return
            run_json(WEBGAMES, "add", url, *( [name_var.get().strip()] if name_var.get().strip() else [] ))
            win.destroy()
            self.reload_games()
            self.term_insert(f"[网页游戏] 已添加 {url}\n", "ok")

        ttk.Button(win, text="添加", style="Accent.TButton", command=ok).pack(anchor="e", padx=16, pady=10)

    # ---------- 运行状态 ----------
    def refresh_health(self, model=None):
        if self._health_busy:
            return
        self._health_busy = True
        # 捕获快照：探测在后台线程里进行，期间用户可能切换模型；
        # 用发起时的模型算状态，回填时才不会与当前选中模型错配。
        snapshot = model or self.model
        threading.Thread(target=self._probe_health, args=(snapshot,), daemon=True).start()

    def _probe_health(self, model=None):
        mid = (model or {}).get("id") if isinstance(model, dict) else None
        try:
            m = model
            h = service_health()
            tags = ollama_tags()
            model_ok = False
            if m and m["kind"] == "mlx":
                model_ok = bool(h and h.get("loaded"))
            elif m and m["kind"] == "ollama":
                names = [x.get("name") for x in (tags or [])]
                model_ok = m["name"] in names
            state = {
                "infer": h, "browser": port_open(3000), "static": static_ok(),
                "engine": DESKTOP_PLAY.exists() and AUTOPLAY.exists()
                          and Path(NODE).exists() and Path(CLICLICK).exists(),
                "model_ok": model_ok, "ollama": tags is not None,
                "model_id": mid,
            }
        except Exception:
            state = {"infer": None, "browser": False, "static": False, "engine": False,
                     "model_ok": False, "ollama": False, "model_id": mid}
        self.q.put(("health", state))

    def _apply_health(self, s):
        # 优先用探测快照里的 model_id 找回当时的模型；找不到再退回当前选中模型，
        # 避免探测飞行中切模型导致状态与显示错配。
        mid = s.get("model_id")
        m = next((x for x in self.models if x.get("id") == mid), None) if mid else None
        if m is None:
            m = self.model
        mlx_loaded = bool(s.get("infer") and s["infer"].get("loaded"))
        ollama_online = bool(s.get("ollama"))
        is_mlx = bool(m and m["kind"] == "mlx")
        is_ollama = bool(m and m["kind"] == "ollama")
        blind = bool(m and m.get("drive") == "none")
        ok = {
            "infer": bool(s.get("model_ok")) if is_ollama else mlx_loaded,
            "browser": bool(s.get("browser")),
            "engine": bool(s.get("engine")),
            "static": bool(s.get("static")),
        }
        if blind:
            ok["infer"] = False

        if blind:
            texts = {"infer": "不能看图"}
        elif not m:
            texts = {"infer": "未选择模型"}
        elif is_mlx:
            texts = {"infer": "已加载" if mlx_loaded else "未启动"}
        else:
            texts = {"infer": ("在线" if ok["infer"] else
                               ("Ollama 无此模型" if ollama_online else "Ollama 未运行"))}
        texts["browser"] = "已连接 · 3000" if ok["browser"] else "未连接"
        texts["engine"] = "就绪" if ok["engine"] else "缺少依赖"
        texts["static"] = "在线 · 8899" if ok["static"] else "按需自动启动"

        if blind:
            h_infer = "换成带视觉的模型；游戏网页不受影响"
        elif not m:
            h_infer = "在上方下拉框选择一个模型"
        elif is_mlx and not mlx_loaded:
            h_infer = "点「启动模型」加载权重"
        elif is_ollama and not ok["infer"]:
            h_infer = "检查 Ollama 是否运行、是否已装该模型"
        else:
            h_infer = "模型已就绪"
        hints = {
            "infer": h_infer,
            "browser": "游戏网页需要它，请检查浏览器通道" if not ok["browser"] else "游戏网页通道正常",
            "engine": "缺少 node / cliclick 等依赖" if not ok["engine"] else "本地游戏可正常驱动",
            "static": "打开内置游戏网页时会自动启动" if not ok["static"] else "内置游戏网页可玩",
        }
        optional = {"static"}
        for key, dot, val, hint in self.checks:
            good = ok[key] or key in optional
            dot.config(fg=GREEN if ok[key] else (YELLOW if key in optional else RED))
            val.config(text=texts[key], foreground=(GREEN if ok[key] else SUB) if good else RED)
            hint.config(text=hints[key], foreground=SUB if good else YELLOW)

        if self.mode == "web" and not ok["browser"]:
            title, color = "游戏网页不可用 · 通道未连接", RED
            sub = "请检查浏览器通道后重试；本地游戏不受影响"
        elif self.mode == "web" and ok["browser"] and (blind or not m):
            # 网页游戏用浏览器内部事件，不依赖当前模型；纯文本/未选模型不应把主状态
            # 降级成「模型不可用」。四项子状态仍如实显示推理模型的能力。
            title, color = "运行正常", GREEN
            sub = "网页游戏不依赖当前模型；浏览器通道已连接，可以开始自动玩"
        elif not m:
            title, color = "未选择模型", YELLOW
            sub = "请在上方模型下拉框中选择一个可用模型"
        elif blind:
            title, color = "模型不可用 · 不能看图", YELLOW
            sub = "当前模型是纯文本模型，玩不了本地游戏；换成带视觉的模型即可（游戏网页不受影响）"
        elif ok["engine"] and ok["infer"]:
            title, color = "运行正常", GREEN
            sub = f"{m['name']} 已就绪，可以开始自动玩"
        elif ok["engine"]:
            title, color = "可运行 · 模型未就绪", YELLOW
            if is_mlx:
                sub = "点「启动模型」加载权重后即可开始；也可直接点开始自动启动"
            elif is_ollama and not ollama_online:
                sub = "Ollama 未运行，请启动后重试"
            else:
                sub = "所选模型不可用，换一个模型或检查 Ollama"
        else:
            title, color = "环境异常", RED
            sub = "缺少本地游戏依赖（node / cliclick）；游戏网页仍可尝试"
        self.health_dot.config(fg=color)
        self.health_title.config(text=title, foreground=color)
        self.health_sub.config(text=sub)

        need_mlx = (is_mlx and not mlx_loaded)
        if need_mlx:
            self.fix_btn.config(state="normal", text="启动模型")
            self.fix_btn.pack(side="left", padx=(6, 0))
        else:
            self.fix_btn.pack_forget()
        if hasattr(self, "service_info"):
            self.service_info.config(
                text=f"运行中 · {json.dumps(s['infer'], ensure_ascii=False)}" if mlx_loaded
                else "未启动（MLX 模型需要；Ollama 模型不需要）")
        self._refresh_controls()

    def start_service_bg(self):
        h = service_health()   # 单次快照：避免两次调用结果抖动导致崩溃/误判
        if h and h.get("loaded"):
            if getattr(self, "_pending_play", None):
                # 与 start_play 的竞态：那边刚判定未就绪设了 pending，这边已就绪，
                # 直接入队让 poll 消费，否则 pending 会永久滞留。
                self.q.put(("pending", True))
            else:
                self.refresh_health()
            return
        self.fix_btn.config(state="disabled", text="启动中…")
        threading.Thread(target=self._start_service_worker, daemon=True).start()

    def _start_service_worker(self):
        log = ROOT / "minecraft/runs/app-service.log"
        log.parent.mkdir(parents=True, exist_ok=True)
        lf = open(log, "ab")
        model_path = (self.model or {}).get("path") or str(ROOT / "lumine2")
        try:
            p = subprocess.Popen([PY, str(ROOT / "lumine2/workflow.py"), "serve",
                                  "--port", "8909", "--model", model_path],
                                 cwd=str(ROOT / "lumine2"), stdout=lf, stderr=subprocess.STDOUT,
                                 env=ENV, start_new_session=True)
            STATE_FILE.write_text(json.dumps({"pid": p.pid}, indent=2))
            self.q.put(("out", f"[模型] 启动 pid={p.pid} · {Path(model_path).name}\n"))
            ok = False
            for _ in range(60):
                h = service_health()
                if h and h.get("loaded"):
                    ok = True
                    break
                time.sleep(0.5)
            self.q.put(("out", "[模型] ✓ 已就绪\n" if ok else "[模型] ✗ 启动超时，详见 app-service.log\n"))
            if getattr(self, "_pending_play", None):
                self.q.put(("pending", ok))
        except Exception as e:
            self.q.put(("out", f"[模型] ✗ {e}\n"))
        finally:
            try:
                lf.close()
            except Exception:
                pass
            self.q.put(("refresh", None))

    def stop_service(self):
        pid = None
        if STATE_FILE.exists():
            try:
                pid = json.loads(STATE_FILE.read_text()).get("pid")
            except Exception:
                pass
        if not pid:
            messagebox.showinfo("服务", "没有本程序启动的服务记录。")
            return
        try:
            os.killpg(os.getpgid(pid), signal.SIGTERM)
            self.term_insert(f"[服务] 已停止 pid={pid}\n", "warn")
            STATE_FILE.unlink(missing_ok=True)
        except Exception as e:
            self.term_insert(f"[服务] 停止失败: {e}\n", "err")
        self.refresh_health()

    # ---------- 开始 ----------
    def start_play(self):
        with self.proc_lock:
            if self.proc and self.proc.poll() is None:
                messagebox.showwarning("忙碌", "已有任务在进行，请先停止或等待完成。")
                return
        steps_raw = self.steps_var.get().strip()
        try:
            steps = int(steps_raw)
        except ValueError:
            messagebox.showwarning("步数无效", "步数需填 1-100 的整数，当前值无效，请重新输入。")
            return
        if not (1 <= steps <= 100):
            messagebox.showwarning("步数超出范围", "步数需在 1-100 之间，请重新输入。")
            return

        if self.mode == "local":
            it = self.selected_local
            if not it:
                messagebox.showwarning("未选择", "先选一款本地游戏，或点「添加应用…」。")
                return
            if not self.model or self.model["drive"] == "none":
                messagebox.showwarning("模型不支持", "当前模型不能看图，请换一个视觉模型。")
                return
            self.term_insert(f"\n=== 本地游戏：{it['name']} · {steps} 步 · {self.model['name']} ===\n", "cmd")
            controller = self.controller_var.get()
            if controller == "mineflayer":
                # 免占用链路目前只覆盖 Minecraft 协议型对象
                if it.get("kind") != "minecraft":
                    messagebox.showwarning(
                        "不支持", "免占用模式目前只支持 Minecraft；请选 Minecraft 或切回原链路。")
                    return
                try:
                    port = int(self.mc_port_var.get().strip())
                except ValueError:
                    port = 0
                if not (1 <= port <= 65535):
                    messagebox.showwarning("端口无效", "MC 端口需填 1-65535 的整数，请重新输入。")
                    return
                host = self.mc_host_var.get().strip() or "127.0.0.1"
                if not valid_mc_host(host):
                    messagebox.showwarning(
                        "MC 地址无效", "MC 服地址只允许字母、数字、点、连字符和冒号（IPv6）；"
                                     "不能包含空格、引号或斜杠。")
                    return
                pre = run_json(MC_CONTROLLER, "probe")
                self._mc_probe = pre
                if not pre or not pre.get("ok"):
                    hint = (pre or {}).get("hint") or (
                        "状态示意图模式只需 Node + mineflayer：\n"
                        f"cd {ROOT / 'minecraft' / 'mineflayer-bridge'} && npm install mineflayer")
                    messagebox.showwarning("缺少依赖", f"Minecraft 免占用链路依赖不可用：\n{hint}")
                    return
                if not pre.get("offscreenReady"):
                    self.term_insert("[视觉] 当前视觉：状态示意图（不是真实画面）\n", "warn")
                if self.control_var.get():
                    self.term_insert("[安全] 免占用模式忽略接管键鼠\n", "warn")
                    self.control_var.set(False)
                cmd = build_local_cmd(PY, DESKTOP_PLAY, it["id"], steps, self.model["id"],
                                      controller="mineflayer", host=host, port=port)
                self.term_insert("[安全] 免占用模式：不截屏、不动键鼠、不启动客户端、不占桌面\n", "warn")
                self.term_insert(f"[命令] {cmd_display(cmd)}\n", "info")
                self.run_status.config(text="正在连接 MC 服…", foreground=YELLOW)
            else:
                # 原链路：默认观察，勾选才追加接管参数（行为不变）
                control = bool(self.control_var.get())
                cmd = build_local_cmd(PY, DESKTOP_PLAY, it["id"], steps, self.model["id"],
                                      allow_control=control)
                if control:
                    self.term_insert("[安全] 已允许接管键鼠：会移动鼠标、按键，并启动游戏\n", "warn")
                    self.root.iconify()
                else:
                    self.term_insert("[安全] 观察模式：只判读画面，不移动鼠标、不按键、不启动游戏\n", "warn")
                self.term_insert(f"[命令] {cmd_display(cmd)}\n", "info")
                self.run_status.config(text="正在启动游戏…" if control else "正在观察…", foreground=YELLOW)
            # MLX 模型要先有推理服务；没就绪就自动拉起，拉起后接着跑（两种 controller 都需要）
            if self.model["kind"] == "mlx":
                h = service_health()
                if not (h and h.get("loaded")):
                    self._pending_play = (cmd, it["name"])
                    self.term_insert("[模型] 推理服务未就绪，先自动启动…\n", "warn")
                    self.run_status.config(text="正在启动模型…", foreground=YELLOW)
                    self._refresh_controls()
                    self.start_service_bg()
                    return
        else:
            it = self.selected_web
            if not it:
                messagebox.showwarning("未选择", "先选一个网页游戏。")
                return
            self.term_insert(f"\n=== 网页游戏：{it['name']} · {steps} 步 ===\n", "cmd")
            cmd = build_web_cmd(PY, AUTOPLAY, it["id"], steps)
            self.term_insert(f"[命令] {cmd_display(cmd)}\n", "info")
            self.run_status.config(text="正在自动玩…", foreground=YELLOW)
        self._run_bg(cmd, str(APP_DIR), it["name"])
        self._refresh_controls()

    def toggle_advanced(self):
        if getattr(self, "_adv_win", None) and self._adv_win.winfo_exists():
            self._adv_win.lift()
            return
        win = tk.Toplevel(self.root)
        win.title("研发工具（内部使用）")
        win.geometry("980x520")
        win.configure(bg=PANEL)
        self._adv_win = win
        svc = ttk.Frame(win, style="Card.TFrame")
        svc.pack(fill="x", padx=12, pady=12)
        ttk.Label(svc, text="推理服务（MLX）", style="Card.TLabel", font=(FONT, 12, "bold")).pack(anchor="w", padx=12, pady=(10, 4))
        self.service_info = ttk.Label(svc, text="", style="CardSub.TLabel", wraplength=900)
        self.service_info.pack(anchor="w", padx=12)
        r = ttk.Frame(svc, style="Card.TFrame")
        r.pack(fill="x", padx=12, pady=(6, 12))
        ttk.Button(r, text="启动", style="Accent.TButton", command=self.start_service_bg).pack(side="left", padx=(0, 6))
        ttk.Button(r, text="停止", style="Stop.TButton", command=self.stop_service).pack(side="left")
        cmds = ttk.Frame(win, style="Panel.TFrame")
        cmds.pack(fill="both", expand=True, padx=12)
        for group, items in ADVANCED.items():
            gf = ttk.Frame(cmds, style="Panel.TFrame")
            gf.pack(fill="x", pady=6)
            ttk.Label(gf, text=group, style="Panel.TLabel", foreground=SUB, font=(FONT, 11, "bold")).pack(side="left", padx=(2, 8))
            for name, cmd, cwd in items:
                ttk.Button(gf, text=name, style="TButton",
                           command=lambda c=cmd, d=cwd, n=name: (win.withdraw(), self.run_command(c, d, n))).pack(side="left", padx=2)
        rf = ttk.Frame(win, style="Panel.TFrame")
        rf.pack(fill="x", padx=12, pady=12)
        ttk.Label(rf, text="报告", style="Panel.TLabel", foreground=SUB, font=(FONT, 11, "bold")).pack(side="left", padx=(2, 8))
        for label, path in REPORTS:
            ttk.Button(rf, text=label, style="TButton",
                       command=lambda p=path: self.open_report(p)).pack(side="left", padx=2)
        self.refresh_health()

    def open_report(self, path):
        if path.exists():
            subprocess.run(["open", str(path)])
        else:
            messagebox.showwarning("报告", f"文件不存在: {path}")

    # ---------- 后台执行 ----------
    def _run_bg(self, cmd, cwd, name):
        self._run_requested = True
        threading.Thread(target=self._worker, args=(cmd, cwd), daemon=True).start()

    def _worker(self, cmd, cwd):
        try:
            # argv list 一律 shell=False（GUI 生成，杜绝注入）；str 仅高级窗口硬编码命令保留 shell=True
            shell = isinstance(cmd, str)
            p = subprocess.Popen(cmd, shell=shell, cwd=cwd, stdout=subprocess.PIPE,
                                 stderr=subprocess.STDOUT, text=True, bufsize=1, env=ENV,
                                 start_new_session=True)
            with self.proc_lock:
                self.proc = p
            cmd_lock = APP_DIR / ".command-pgid"
            try:
                # 记录 PID + PGID，供下次启动时校验归属，防止 PGID 被系统重用后误杀。
                cmd_lock.write_text(json.dumps({"pgid": os.getpgid(p.pid), "pid": p.pid}))
            except Exception:
                pass
            for line in p.stdout:
                self.q.put(("out", line))
            rc = p.wait()
            cmd_lock.unlink(missing_ok=True)
            self.q.put(("rc", rc))
        except Exception as e:
            (APP_DIR / ".command-pgid").unlink(missing_ok=True)
            self.q.put(("out", f"[异常] {e}\n"))
            self.q.put(("rc", -1))

    def run_command(self, cmd, cwd, name):
        with self.proc_lock:
            if self.proc and self.proc.poll() is None:
                messagebox.showwarning("忙碌", "已有任务在执行。")
                return
        self.term_insert(f"\n$ {cmd_display(cmd)}\n", "cmd")
        self.run_status.config(text="运行中…", foreground=YELLOW)
        self._run_bg(cmd, cwd, name)
        self._refresh_controls()

    def stop_command(self):
        with self.proc_lock:
            p = self.proc
        if p and p.poll() is None:
            try:
                os.killpg(os.getpgid(p.pid), signal.SIGTERM)
                self.term_insert("[停止] 已发送 SIGTERM\n", "warn")
            except Exception as e:
                self.term_insert(f"[停止] 失败: {e}\n", "err")

    def poll(self):
        try:
            while True:
                kind, val = self.q.get_nowait()
                if kind == "out":
                    self.term_insert(val, self._classify(val))
                elif kind == "rc":
                    ok = val == 0
                    self.term_insert(f"\n[完成] 退出码 {val}\n", "ok" if ok else "err")
                    self.run_status.config(text=f"上次{'成功' if ok else '失败'} · {time.strftime('%H:%M')}",
                                           foreground=GREEN if ok else RED)
                    self._run_requested = False
                    with self.proc_lock:
                        self.proc = None
                    self._refresh_controls()
                    try:
                        self.root.deiconify()
                    except Exception:
                        pass
                    self.refresh_health()
                elif kind == "refresh":
                    self.refresh_health()
                elif kind == "health":
                    self._health_busy = False
                    self._apply_health(val)
                elif kind == "pending":
                    pending, self._pending_play = getattr(self, "_pending_play", None), None
                    if not pending:
                        continue
                    cmd, name = pending
                    if val:
                        self.term_insert("[模型] 就绪，继续\n", "ok")
                        if cmd_has(cmd, "--controller", "mineflayer"):
                            # 免占用链路不最小化窗口、不接管键鼠
                            self.run_status.config(text="正在连接 MC 服…", foreground=YELLOW)
                        else:
                            if cmd_has(cmd, "--allow-control"):
                                self.root.iconify()
                            self.run_status.config(
                                text="正在启动游戏…" if cmd_has(cmd, "--allow-control") else "正在观察…",
                                foreground=YELLOW)
                        self._run_bg(cmd, str(APP_DIR), name)
                        self._refresh_controls()
                    else:
                        self._refresh_controls()
                        self.run_status.config(text="模型未就绪", foreground=RED)
                        messagebox.showwarning("模型未就绪", "推理服务启动失败，详见运行日志。")
        except queue.Empty:
            pass
        self.root.after(80, self.poll)

    @staticmethod
    def _classify(line):
        if any(k in line for k in ("✗", "FAIL", "Error", "error", "Traceback", "Exception", "[error]")):
            return "err"
        if any(k in line for k in ("✓", "PASS", "OK", "成功", "就绪", "SUMMARY", "[done]")):
            return "ok"
        if any(k in line for k in ("警告", "WARN", "skip", "[模型]", "[停止]", "[完成]", "===")):
            return "warn"
        return "out"

    def term_insert(self, text, tag="out"):
        self.term.configure(state="normal")
        try:
            # 每条日志带时间戳；子进程已自带时间戳的不重复加。
            if text.strip() and not re.match(r"^\s*\[\d{2}:\d{2}:\d{2}\]", text):
                lead = ""
                while text and text[0] in "\r\n":
                    lead += text[0]
                    text = text[1:]
                text = lead + time.strftime("[%H:%M:%S] ") + text
            # 仅当用户停在底部时自动跟随；上滚查历史时不强行拽回。
            follow = self.term.yview()[1] >= 0.995
            self.term.insert("end", text, tag)
            # 超出上限就删掉最早的行，只保留最近 MAX_LOG_LINES 行。
            # 必须在 state="normal" 时删除；自动跟随逻辑保持不变。
            try:
                total = int(str(self.term.index("end")).split(".")[0])
            except (ValueError, TypeError):
                total = 0
            if total > MAX_LOG_LINES:
                self.term.delete("1.0", f"{total - MAX_LOG_LINES + 1}.0")
            if follow:
                self.term.see("end")
        finally:
            self.term.configure(state="disabled")


# ---------------------------------------------------------------- 入口
def main():
    if "--selfcheck" in sys.argv:
        print(selfcheck_text())
        return
    guard = SingleInstance()
    if not guard.acquire():
        print("AutoPlay 已在运行，已激活现有窗口。")
        return
    root = tk.Tk()
    root.withdraw()
    root._instance_guard = guard
    App(root)
    root.after(0, root.deiconify)
    root.mainloop()


if __name__ == "__main__":
    main()
