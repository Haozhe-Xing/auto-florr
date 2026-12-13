#!/usr/bin/env python3
"""AutoPlay — 自动玩游戏。

用户只看到"选游戏 → 自动玩 → 看结果"。
游戏类型（棋盘/FPS/沙盒）与内部引擎（v2 探测 / 确定性瞄准）的匹配
由 autoplay.py 自动完成；研发命令与报告收进可折叠的「高级」区。

零额外依赖：Python 标准库 + tkinter。
"""

import atexit
import fcntl
import json
import os
import queue
import re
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
from tkinter import ttk, messagebox

# ---------------------------------------------------------------- 路径与常量
ROOT = Path.home() / ".dsh" / "team-game"
APP_DIR = ROOT / "app"
STATE_FILE = APP_DIR / ".service-state.json"
LOCK_FILE = APP_DIR / ".app.lock"
# bundle 内运行时优先用 Resources 里的副本，否则用工作目录的
_bundle_auto = Path(__file__).resolve().parent / "autoplay.py"
AUTOPLAY = _bundle_auto if _bundle_auto.exists() else APP_DIR / "autoplay.py"

PY = sys.executable
NODE = shutil.which("node") or str(Path.home() / ".workbuddy/binaries/node/platforms/darwin-arm64/versions/22.23.4-6/bin/node")
EGO = shutil.which("ego-browser") or str(Path.home() / ".local/bin/ego-browser")
CLICLICK = shutil.which("cliclick") or "/opt/homebrew/bin/cliclick"
MLX_PY = str(Path.home() / "modelscope-env/bin/python")

ENV = os.environ.copy()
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

# 研发命令（高级区，默认折叠，不对普通用户展示）
ADVANCED = {
    "自检": [
        ("环境自检", f'"{PY}" "{APP_DIR}/console_app.py" --selfcheck', str(ROOT)),
    ],
    "引擎测试": [
        ("v2 动作单测", "node test-actions.mjs", str(ROOT / "v2")),
        ("Lumine2 工具单测", "node test-tools.mjs", str(ROOT / "lumine2")),
        ("Hybrid 瞄准单测", "node test-aim.mjs", str(ROOT / "hybrid")),
        ("v3 回归门", "node gate.mjs", str(ROOT / "v3")),
    ],
    "推理服务": [
        ("服务自检", "python3 workflow.py check", str(ROOT / "lumine2")),
    ],
}

REPORTS = [
    ("项目总览", ROOT / "FINDINGS.md"),
    ("灭灯/扫雷 v2 发现", ROOT / "v2/FINDINGS-v2.md"),
    ("3D 射击对照", ROOT / "hybrid/FINDINGS-hybrid10.md"),
    ("运行记录", ROOT / "minecraft/FINDINGS-mc.md"),
    ("论文精读", ROOT / "papers/FINDINGS-papers.md"),
]

GAMES = []  # 游戏库由 autoplay.py 内部维护；界面不展示任何分类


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
    """端口在线 ≠ 服务可用：必须真的取到页面。"""
    try:
        with urllib.request.urlopen("http://127.0.0.1:8899/lights.html", timeout=1.2) as r:
            return r.status == 200
    except Exception:
        return False


def selfcheck_text():
    lines = ["=== AutoPlay 运行状态 ===", f"项目根目录: {ROOT}", ""]
    for name, ok in [
        ("自动玩引擎", AUTOPLAY.exists()),
        ("node", Path(NODE).exists()),
        ("ego-browser", Path(EGO).exists()),
        ("浏览器通道 :3000", port_open(3000)),
        ("本地游戏服务 :8899（按需自动启动）", static_ok()),
        ("推理模型 :8909（按需；3D 射击不需要）", service_health() is not None),
    ]:
        lines.append(f"  {'✓' if ok else '✗'} {name}")
    return "\n".join(lines)


def render_md(text_widget, content):
    text_widget.configure(state="normal")
    text_widget.delete("1.0", "end")
    in_code, code_buf = False, []
    for raw in content.splitlines():
        line = raw.rstrip()
        if line.startswith("```"):
            if in_code:
                text_widget.insert("end", "\n".join(code_buf) + "\n", "code")
                code_buf = []
            in_code = not in_code
            continue
        if in_code:
            code_buf.append(raw)
            continue
        if not line.strip():
            text_widget.insert("end", "\n")
            continue
        m = re.match(r"^(#{1,4})\s+(.*)", line)
        if m:
            text_widget.insert("end", m.group(2) + "\n", f"h{min(len(m.group(1)),4)}")
            continue
        if line.startswith("|"):
            text_widget.insert("end", line + "\n", "table"); continue
        if line.startswith(">"):
            text_widget.insert("end", line.lstrip("> ") + "\n", "quote"); continue
        if re.match(r"^\s*[-*]\s+", line):
            text_widget.insert("end", "    " + line.lstrip() + "\n", "bullet"); continue
        pos = 0
        for mm in re.finditer(r"\*\*(.+?)\*\*", line):
            text_widget.insert("end", line[pos:mm.start()])
            text_widget.insert("end", mm.group(1), "bold")
            pos = mm.end()
        text_widget.insert("end", line[pos:] + "\n")
    if code_buf:
        text_widget.insert("end", "\n".join(code_buf) + "\n", "code")
    text_widget.configure(state="disabled")
    text_widget.see("1.0")


# ---------------------------------------------------------------- 主应用
class App:
    def __init__(self, root):
        self.root = root
        self.q = queue.Queue()
        self.proc = None
        self.proc_lock = threading.Lock()
        self.current_report = None
        self.advanced_open = False
        self.last_result = None
        self.root.protocol("WM_DELETE_WINDOW", self.on_close)
        self.build()
        self._cleanup_orphans()
        self.refresh_health()
        self.poll()
        self.root.after(3000, self._auto_health)

    def _auto_health(self):
        self.refresh_health()
        self.root.after(4000, self._auto_health)

    # ---------- 进程守卫 ----------
    def _cleanup_orphans(self):
        cmd_lock = APP_DIR / ".command-pgid"
        if not cmd_lock.exists():
            return
        try:
            pgid = int(cmd_lock.read_text().strip())
            os.killpg(pgid, 0)
            os.killpg(pgid, signal.SIGTERM)
            self.term_insert(f"[清理] 已终止上次遗留的自动玩进程组 pgid={pgid}\n", "warn")
        except (ProcessLookupError, ValueError, FileNotFoundError, PermissionError):
            pass
        finally:
            cmd_lock.unlink(missing_ok=True)

    def on_close(self):
        with self.proc_lock:
            p = self.proc
        if p and p.poll() is None:
            if messagebox.askyesno("退出", "自动玩正在进行，退出将终止它。确定吗？"):
                try:
                    os.killpg(os.getpgid(p.pid), signal.SIGTERM)
                except Exception:
                    pass
        self.root.destroy()

    # ---------- UI ----------
    def build(self):
        self.root.title("AutoPlay — 自动玩游戏")
        self.root.geometry("1360x880")
        self.root.minsize(1000, 680)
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
        st.configure("Big.TLabel", background=PANEL, foreground=TEXT, font=(FONT, 26, "bold"))
        st.configure("Hero.TLabel", background=PANEL, foreground=BLUE, font=(FONT, 15, "bold"))
        st.configure("TButton", background=PANEL2, foreground=TEXT, font=(FONT, 12), padding=6)
        st.map("TButton", background=[("active", BORDER)], foreground=[("active", BLUE)])
        st.configure("Accent.TButton", background=BLUE, foreground="#11111b", font=(FONT, 15, "bold"), padding=12)
        st.map("Accent.TButton", background=[("active", TEAL)])
        st.configure("Stop.TButton", background=RED, foreground="#11111b", font=(FONT, 12, "bold"), padding=6)
        st.configure("Game.TButton", background=PANEL2, foreground=TEXT, font=(FONT, 12), padding=(10, 8), anchor="w")
        st.map("Game.TButton", background=[("active", BORDER)])
        st.configure("GameActive.TButton", background=BORDER, foreground=BLUE, font=(FONT, 12, "bold"), padding=(10, 8), anchor="w")
        st.configure("TEntry", fieldbackground="#181825", foreground=TEXT, insertcolor=TEXT, font=(FONT, 12), borderwidth=1)

        # 顶栏
        top = ttk.Frame(self.root, style="Panel.TFrame", height=56)
        top.pack(fill="x", side="top")
        ttk.Label(top, text="  ▶ AutoPlay", style="Hero.TLabel").pack(side="left", padx=(6, 6))
        ttk.Label(top, text="自动玩游戏", style="Panel.TLabel", foreground=SUB).pack(side="left")
        ttk.Button(top, text="高级 ▾", style="TButton", command=self.toggle_advanced).pack(side="right", padx=12)

        body = ttk.Frame(self.root, style="Panel.TFrame")
        body.pack(fill="both", expand=True, padx=16, pady=(4, 14))

        # ---- 运行状态大卡 ----
        card = ttk.Frame(body, style="Card.TFrame")
        card.pack(fill="x")
        inner = ttk.Frame(card, style="Card.TFrame")
        inner.pack(fill="x", padx=20, pady=18)
        self.health_dot = tk.Label(inner, text="●", fg=SUB, bg=PANEL2, font=(FONT, 30))
        self.health_dot.pack(side="left", padx=(0, 16))
        txt = ttk.Frame(inner, style="Card.TFrame")
        txt.pack(side="left", fill="x", expand=True)
        self.health_title = ttk.Label(txt, text="正在检测…", style="Card.TLabel", font=(FONT, 22, "bold"))
        self.health_title.pack(anchor="w")
        self.health_sub = ttk.Label(txt, text="", style="CardSub.TLabel", font=(FONT, 12))
        self.health_sub.pack(anchor="w", pady=(4, 0))
        btns = ttk.Frame(inner, style="Card.TFrame")
        btns.pack(side="right")
        ttk.Button(btns, text="立即检测", style="TButton", command=self.refresh_health).grid(row=0, column=0, sticky="ew")
        self.fix_btn = ttk.Button(btns, text="启动模型", style="Accent.TButton", command=self.start_service_bg)
        self.fix_btn.grid(row=1, column=0, sticky="ew", pady=(6, 0))

        # ---- 子状态 ----
        grid = ttk.Frame(body, style="Panel.TFrame")
        grid.pack(fill="x", pady=(12, 0))
        for i in range(4):
            grid.columnconfigure(i, weight=1, uniform="h")
        self.checks = []
        for i, (key, title) in enumerate([("infer", "推理模型"), ("browser", "浏览器通道"),
                                          ("engine", "自动玩引擎"), ("static", "游戏服务")]):
            c = ttk.Frame(grid, style="Card.TFrame")
            c.grid(row=0, column=i, sticky="nsew", padx=(0 if i == 0 else 8, 0))
            head = ttk.Frame(c, style="Card.TFrame")
            head.pack(fill="x", padx=12, pady=(10, 2))
            dot = tk.Label(head, text="●", fg=SUB, bg=PANEL2, font=(MONO, 11))
            dot.pack(side="left")
            ttk.Label(head, text=title, style="Card.TLabel", font=(FONT, 12, "bold")).pack(side="left", padx=(6, 0))
            val = ttk.Label(c, text="检测中…", style="CardSub.TLabel", wraplength=210, justify="left")
            val.pack(anchor="w", padx=12, pady=(0, 10))
            self.checks.append((key, dot, val))

        # ---- 行动区 ----
        act = ttk.Frame(body, style="Panel.TFrame")
        act.pack(fill="x", pady=(16, 10))
        self.play_btn = ttk.Button(act, text="▶  开始自动玩", style="Accent.TButton", command=self.start_play)
        self.play_btn.pack(side="left")
        self.stop_btn = ttk.Button(act, text="■ 停止", style="Stop.TButton", command=self.stop_command, state="disabled")
        self.stop_btn.pack(side="left", padx=10)
        self.run_status = ttk.Label(act, text="待机", style="Panel.TLabel", foreground=SUB)
        self.run_status.pack(side="left", padx=12)
        ttk.Button(act, text="清空日志", style="TButton",
                   command=lambda: self.term.delete("1.0", "end")).pack(side="right")

        # ---- 日志 ----
        ttk.Label(body, text="运行日志", style="Panel.TLabel", foreground=TEAL, font=(FONT, 11)).pack(anchor="w", pady=(2, 4))
        self.term = tk.Text(body, wrap="word", bg="#11111b", fg=TEXT, font=(MONO, 12),
                            insertbackground=TEXT, relief="flat", padx=12, pady=8)
        self.term.pack(fill="both", expand=True)
        for tag, color in [("cmd", BLUE), ("ok", GREEN), ("err", RED), ("warn", YELLOW), ("info", SUB), ("out", TEXT)]:
            self.term.tag_configure(tag, foreground=color)

    # ---------- 运行状态 ----------
    def refresh_health(self):
        """后台探测，避免网络超时卡住界面。"""
        if getattr(self, "_health_busy", False):
            return
        self._health_busy = True
        threading.Thread(target=self._probe_health, daemon=True).start()

    def _probe_health(self):
        try:
            state = {
                "infer": service_health(),
                "browser": port_open(3000),
                "engine": AUTOPLAY.exists() and Path(NODE).exists() and Path(EGO).exists(),
                "static": static_ok(),
            }
        except Exception:
            state = {"infer": None, "browser": False, "engine": False, "static": False}
        self.q.put(("health", state))

    def _apply_health(self, state):
        infer = state.get("infer")
        ok = {
            "infer": infer is not None,
            "browser": bool(state.get("browser")),
            "engine": bool(state.get("engine")),
            "static": bool(state.get("static")),
        }
        texts = {
            "infer": ("在线 · 8909" if ok["infer"] else "未启动"),
            "browser": ("已连接 · 3000" if ok["browser"] else "未连接"),
            "engine": ("就绪" if ok["engine"] else "缺少依赖"),
            "static": ("在线 · 8899" if ok["static"] else "按需自动启动"),
        }
        optional = {"static"}
        for key, dot, val in self.checks:
            good = ok[key] or key in optional
            dot.config(fg=GREEN if ok[key] else (YELLOW if key in optional else RED))
            val.config(text=texts[key], foreground=SUB if good else RED)

        if ok["engine"] and ok["infer"]:
            title, color = "运行正常", GREEN
            sub = "模型与引擎均在线，随时可以开始自动玩"
        elif ok["engine"]:
            title, color = "可运行 · 模型未启动", YELLOW
            sub = "本地引擎可用；需要视觉判读时点右侧「启动模型」"
        else:
            title, color = "环境异常", RED
            sub = "缺少自动玩引擎或依赖（node / ego-browser）"
        self.health_dot.config(fg=color)
        self.health_title.config(text=title, foreground=color)
        self.health_sub.config(text=sub)
        if ok["infer"]:
            self.fix_btn.grid_remove()
        else:
            self.fix_btn.grid()
        if hasattr(self, "service_info"):
            if infer:
                self.service_info.config(text=f"运行中 · {json.dumps(infer, ensure_ascii=False)}")
            else:
                self.service_info.config(text="未启动（仅视觉判读需要；3D 射击不需要）")

    def start_service_bg(self):
        if service_health():
            self.refresh_health()
            return
        self.fix_btn.config(state="disabled", text="启动中…")
        threading.Thread(target=self._start_service_worker, daemon=True).start()

    def _start_service_worker(self):
        log = ROOT / "minecraft/runs/app-service.log"
        log.parent.mkdir(parents=True, exist_ok=True)
        lf = open(log, "ab")
        try:
            p = subprocess.Popen([PY, str(ROOT / "lumine2/workflow.py"), "serve", "--port", "8909"],
                                 cwd=str(ROOT / "lumine2"), stdout=lf, stderr=subprocess.STDOUT,
                                 env=ENV, start_new_session=True)
            STATE_FILE.write_text(json.dumps({"pid": p.pid}, indent=2))
            self.q.put(("out", f"[模型] 启动 pid={p.pid}\n"))
            ok = False
            for _ in range(40):
                if service_health():
                    ok = True
                    break
                time.sleep(0.5)
            self.q.put(("out", "[模型] ✓ 已就绪\n" if ok else "[模型] ✗ 启动超时，详见 app-service.log\n"))
        except Exception as e:
            self.q.put(("out", f"[模型] ✗ {e}\n"))
        finally:
            try:
                lf.close()
            except Exception:
                pass
            self.q.put(("refresh", None))

    # ---------- 自动玩 ----------
    def start_play(self):
        with self.proc_lock:
            if self.proc and self.proc.poll() is None:
                messagebox.showwarning("忙碌", "已有任务在进行，请先停止或等待完成。")
                return
        self.term_insert("\n=== 开始自动玩 ===\n", "cmd")
        self.run_status.config(text="正在自动玩…", foreground=YELLOW)
        self.play_btn.config(state="disabled")
        self.stop_btn.config(state="normal")
        self._run_bg(f'"{PY}" "{AUTOPLAY}" auto', str(APP_DIR), "自动玩")

    def toggle_advanced(self):
        """高级区用独立窗口打开，不干扰主界面布局。"""
        if getattr(self, "_adv_win", None) and self._adv_win.winfo_exists():
            self._adv_win.lift()
            return
        win = tk.Toplevel(self.root)
        win.title("研发工具（内部使用）")
        win.geometry("980x560")
        win.configure(bg=PANEL)
        self._adv_win = win
        # 服务控制
        svc = ttk.Frame(win, style="Card.TFrame")
        svc.pack(fill="x", padx=12, pady=12)
        ttk.Label(svc, text="推理服务", style="Card.TLabel", font=(FONT, 12, "bold")).pack(anchor="w", padx=12, pady=(10, 4))
        self.service_info = ttk.Label(svc, text="", style="CardSub.TLabel", wraplength=900)
        self.service_info.pack(anchor="w", padx=12)
        r = ttk.Frame(svc, style="Card.TFrame"); r.pack(fill="x", padx=12, pady=(6, 12))
        ttk.Button(r, text="启动", style="Accent.TButton", command=self.start_service_bg).pack(side="left", padx=(0, 6))
        ttk.Button(r, text="停止", style="Stop.TButton", command=self.stop_service).pack(side="left")
        # 研发命令
        cmds = ttk.Frame(win, style="Panel.TFrame"); cmds.pack(fill="both", expand=True, padx=12)
        for group, items in ADVANCED.items():
            gf = ttk.Frame(cmds, style="Panel.TFrame"); gf.pack(fill="x", pady=6)
            ttk.Label(gf, text=group, style="Panel.TLabel", foreground=SUB, font=(FONT, 11, "bold")).pack(side="left", padx=(2, 8))
            for name, cmd, cwd in items:
                ttk.Button(gf, text=name, style="TButton",
                           command=lambda c=cmd, d=cwd, n=name: (win.withdraw(), self.run_command(c, d, n))).pack(side="left", padx=2)
        # 自定义网址（属于内部能力，不放主界面）
        uf = ttk.Frame(win, style="Panel.TFrame"); uf.pack(fill="x", padx=12, pady=(8, 0))
        ttk.Label(uf, text="自定义网址", style="Panel.TLabel", foreground=SUB, font=(FONT, 11, "bold")).pack(side="left", padx=(2, 8))
        self.adv_url = tk.StringVar()
        ttk.Entry(uf, textvariable=self.adv_url, width=54).pack(side="left", padx=(0, 6))
        ttk.Button(uf, text="自动玩", style="TButton", command=self._play_adv_url).pack(side="left")
        # 报告
        rf = ttk.Frame(win, style="Panel.TFrame"); rf.pack(fill="x", padx=12, pady=12)
        ttk.Label(rf, text="报告", style="Panel.TLabel", foreground=SUB, font=(FONT, 11, "bold")).pack(side="left", padx=(2, 8))
        for label, path in REPORTS:
            ttk.Button(rf, text=label, style="TButton",
                       command=lambda p=path: self.open_report(p)).pack(side="left", padx=2)
        self.refresh_health()

    def _play_adv_url(self):
        url = self.adv_url.get().strip()
        if not url:
            messagebox.showwarning("缺少网址", "请填入网页游戏地址。")
            return
        self._adv_win.withdraw()
        self.run_command(f'"{PY}" "{AUTOPLAY}" play url --url "{url}" --steps 12', str(APP_DIR), "自定义网址")

    # ---------- 服务（高级区） ----------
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

    def open_report(self, path):
        # 用系统默认应用打开，主界面保持简洁
        if path.exists():
            subprocess.run(["open", str(path)])
        else:
            messagebox.showwarning("报告", f"文件不存在: {path}")

    # ---------- 后台执行引擎（保留） ----------
    def _run_bg(self, cmd, cwd, name):
        t = threading.Thread(target=self._worker, args=(cmd, cwd), daemon=True)
        t.start()

    def _worker(self, cmd, cwd):
        try:
            p = subprocess.Popen(cmd, shell=True, cwd=cwd, stdout=subprocess.PIPE,
                                 stderr=subprocess.STDOUT, text=True, bufsize=1, env=ENV,
                                 start_new_session=True)
            with self.proc_lock:
                self.proc = p
            cmd_lock = APP_DIR / ".command-pgid"
            try:
                cmd_lock.write_text(str(os.getpgid(p.pid)))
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
        self.term_insert(f"\n$ {cmd}\n", "cmd")
        self.run_status.config(text="运行中…", foreground=YELLOW)
        self.stop_btn.config(state="normal")
        self._run_bg(cmd, cwd, name)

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
                    self.last_result = (ok, time.strftime("%H:%M"))
                    self.run_status.config(text=f"上次{'成功' if ok else '失败'} · {time.strftime('%H:%M')}",
                                           foreground=GREEN if ok else RED)
                    self.stop_btn.config(state="disabled")
                    self.play_btn.config(state="normal")
                    with self.proc_lock:
                        self.proc = None
                    self.refresh_health()
                elif kind == "refresh":
                    self.fix_btn.config(state="normal", text="启动模型")
                    self.refresh_health()
                elif kind == "health":
                    self._health_busy = False
                    self._apply_health(val)
        except queue.Empty:
            pass
        self.root.after(80, self.poll)

    @staticmethod
    def _classify(line):
        if any(k in line for k in ("✗", "FAIL", "Error", "error:", "Traceback", "Exception")):
            return "err"
        if any(k in line for k in ("✓", "PASS", "OK", "成功", "就绪", "SUMMARY")):
            return "ok"
        if any(k in line for k in ("警告", "WARN", "skip", "[服务]", "[停止]", "[完成]", "===")):
            return "warn"
        return "out"

    def term_insert(self, text, tag="out"):
        self.term.configure(state="normal")
        self.term.insert("end", text, tag)
        self.term.see("end")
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
