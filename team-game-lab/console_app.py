#!/usr/bin/env python3
"""Team-Game Lab 控制台 — 把 v1/v2/v3/Lumine2/Hybrid/Minecraft/论文 汇总到一个桌面 GUI。

零额外依赖：只用 Python 标准库 + tkinter。
所有命令都在真实工作目录执行，命令可编辑，输出实时回显到终端面板。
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
from tkinter import ttk, messagebox, filedialog

# ---------------------------------------------------------------- 路径与常量
ROOT = Path.home() / ".dsh" / "team-game"
APP_DIR = ROOT / "app"
STATE_FILE = APP_DIR / ".service-state.json"
LOCK_FILE = APP_DIR / ".app.lock"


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
    """文件锁 + PID 校验：保证同一时刻只有一个控制台实例在跑。

    第二个实例启动时：
      1) 若锁文件里记录的 PID 仍活着 → 激活已有窗口后自身退出；
      2) 若 PID 已死（残留锁）→ 覆盖锁、正常启动。
    锁由内核在进程退出时自动释放，不会留下僵尸锁。
    """

    def __init__(self, path=LOCK_FILE):
        self.path = Path(path)
        self.fd = None

    def acquire(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.fd = open(self.path, "a+")
        try:
            fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            # 已有实例持锁，读它的 PID 并尝试唤醒
            self.fd.seek(0)
            raw = self.fd.read().strip()
            old_pid = int(raw) if raw.isdigit() else None
            if _pid_alive(old_pid):
                self._activate_existing(old_pid)
                return False
            # 持锁进程已死但锁未释放（极少见）→ 放弃本 fd，强制重开
            self.fd.close()
            self.fd = None
            return self.acquire()
        # 拿到锁：写入当前 PID
        self.fd.seek(0)
        self.fd.truncate()
        self.fd.write(str(os.getpid()))
        self.fd.flush()
        atexit.register(self.release)
        return True

    @staticmethod
    def _activate_existing(pid):
        # macOS：尝试把已有实例的窗口提到前台；失败也无所谓，用户会看到原窗口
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
        # 只有 PID 仍是自己时才清文件，避免误删新实例的锁
        try:
            raw = self.path.read_text().strip() if self.path.exists() else ""
            if raw == str(os.getpid()):
                self.path.unlink(missing_ok=True)
        except Exception:
            pass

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

MODULES = {
    "总览": {
        "icon": "⌂",
        "desc": "环境自检、服务管理、项目快捷入口。所有依赖状态在顶部实时显示。",
        "commands": [
            {"name": "环境自检", "desc": "检测端口、可执行文件、模型权重，输出可直接粘贴的诊断报告",
             "cmd": f'"{PY}" "{APP_DIR}/console_app.py" --selfcheck', "cwd": str(ROOT), "tag": "check"},
        ],
    },
    "v1 基线": {
        "icon": "①",
        "desc": "三层团队最初形态：攻略员 / 决策员 / 操控员，random / solo / team 对照。",
        "commands": [
            {"name": "汇总报告", "desc": "node report.mjs → RESULT.md", "cmd": "node report.mjs", "cwd": str(ROOT)},
            {"name": "单跑一局", "desc": "按 run.json 当前配置跑一局（需网关 :3000）", "cmd": "ego-browser nodejs < run.mjs", "cwd": str(ROOT), "tag": "long"},
            {"name": "完整对照实验", "desc": "random / solo / team 三组对照，约 25 分钟", "cmd": "./experiment.sh", "cwd": str(ROOT), "tag": "long"},
            {"name": "打开项目目录", "desc": "在 Finder 中打开 team-game", "cmd": "open .", "cwd": str(ROOT)},
        ],
    },
    "v2 通用框架": {
        "icon": "②",
        "desc": "运行时探测的游戏无关框架：不依赖游戏清单，新游戏不进训练集。",
        "commands": [
            {"name": "无游戏自检", "desc": "check-nogame.sh：验证框架在不打开游戏时仍 PASS", "cmd": "bash check-nogame.sh", "cwd": str(ROOT / "v2")},
            {"name": "动作通道单测", "desc": "test-actions.mjs：13/13，含 drag / hold", "cmd": "node test-actions.mjs", "cwd": str(ROOT / "v2")},
            {"name": "跑一局", "desc": "按 v2/run.json 跑（需网关 :3000）", "cmd": "ego-browser nodejs < run.mjs", "cwd": str(ROOT / "v2"), "tag": "long"},
            {"name": "对照实验", "desc": "arena.sh：random / solo / team", "cmd": "bash arena.sh", "cwd": str(ROOT / "v2"), "tag": "long"},
            {"name": "汇总结果", "desc": "agg.mjs → RESULT-v2.md", "cmd": "node agg.mjs", "cwd": str(ROOT / "v2")},
        ],
    },
    "v3 研究合约": {
        "icon": "③",
        "desc": "研究者产出训练配方，宿主计费+私有种子评分。参照 Game Autoresearch Bench / AI-Scientist-v2。",
        "commands": [
            {"name": "回归门", "desc": "gate.mjs：59/59 断言全绿才算改完", "cmd": "node gate.mjs", "cwd": str(ROOT / "v3")},
            {"name": "游戏无关性检查", "desc": "check-agnostic.sh：逻辑层不认识任何具体游戏", "cmd": "bash check-agnostic.sh", "cwd": str(ROOT / "v3")},
            {"name": "heldout 批跑", "desc": "maze,duel,sorting 零样本对照", "cmd": "node bench.mjs --sims maze,duel,sorting --budget 90 --turns 14", "cwd": str(ROOT / "v3"), "tag": "long"},
            {"name": "单会话示例", "desc": "harvest / network / llm，24 turns", "cmd": "node session.mjs --sim harvest --variant network --budget 70 --researcher llm --turns 24", "cwd": str(ROOT / "v3"), "tag": "long"},
        ],
    },
    "Lumine2": {
        "icon": "✦",
        "desc": "本地 MLX 零 token 视觉判读 + 工具适配层。定位：认图强、自主策略弱。",
        "commands": [
            {"name": "工作流自检", "desc": "权重 / 9 工具 / 门禁 12/12 / 工具 21/21", "cmd": "python3 workflow.py check", "cwd": str(ROOT / "lumine2")},
            {"name": "单帧判读", "desc": "fps.png → thought + 6 段键鼠动作", "cmd": f'python3 workflow.py infer fps.png "开始游戏"', "cwd": str(ROOT / "lumine2")},
            {"name": "工具层单测", "desc": "test-tools.mjs：21/21", "cmd": "node test-tools.mjs", "cwd": str(ROOT / "lumine2")},
            {"name": "门禁单测", "desc": "test-gate.mjs：12/12", "cmd": "node test-gate.mjs", "cwd": str(ROOT / "lumine2")},
            {"name": "重建工具层", "desc": "从 config.json + 官方协议重新生成 tools.json", "cmd": "python3 build_tools.py", "cwd": str(ROOT / "lumine2")},
            {"name": "网页闭环", "desc": "按 config.json 跑入口→门禁→模型循环（需 8909 服务）", "cmd": "python3 workflow.py drive config.json", "cwd": str(ROOT / "lumine2"), "tag": "long"},
        ],
    },
    "Hybrid": {
        "icon": "◈",
        "desc": "FPS 走确定性像素检测（零 token），其余原样走 v2。v2 源码零改动。",
        "commands": [
            {"name": "混合自检", "desc": "v2 完整性 + 两侧单测（13+11+21+12）", "cmd": "python3 hybrid.py check", "cwd": str(ROOT / "hybrid")},
            {"name": "瞄准单测", "desc": "test-aim.mjs：确定性瞄准逻辑", "cmd": "node test-aim.mjs", "cwd": str(ROOT / "hybrid")},
            {"name": "固定种子对照", "desc": "detect vs model，seed 7/42/99（不需要推理服务）", "cmd": "python3 compare_aim.py 7 42 99", "cwd": str(ROOT / "hybrid"), "tag": "long"},
            {"name": "FPS 闭环", "desc": "按 fps.json 跑；默认 aim.mode=deterministic", "cmd": "python3 hybrid.py run fps.json", "cwd": str(ROOT / "hybrid"), "tag": "long"},
            {"name": "10 局批测", "desc": "team / random 各档，8 步", "cmd": "python3 tests10.py --modes team,random --steps 8", "cwd": str(ROOT / "hybrid"), "tag": "long"},
            {"name": "生成对照表", "desc": "compare10.py → 对照表", "cmd": "python3 compare10.py", "cwd": str(ROOT / "hybrid")},
        ],
    },
    "Minecraft": {
        "icon": "▣",
        "desc": "HMCL + 原版 26.4，Lumine2 真实 3D 画面判读。已验证：认图强、点名按键才出键。",
        "commands": [
            {"name": "下载游戏本体", "desc": "Mojang API → ~/.minecraft（已完成，重复运行会跳过）", "cmd": "python3 download_mc.py", "cwd": str(ROOT / "minecraft"), "tag": "long"},
            {"name": "启动游戏", "desc": "全屏 1280×720 启动生存世界", "cmd": "python3 launch_mc.py --width 1280 --height 720", "cwd": str(ROOT / "minecraft"), "tag": "long"},
            {"name": "判读主菜单截图", "desc": "dry-run，只判读不执行键鼠", "cmd": 'python3 drive_desktop.py --image runs/mc-menu-1280.png --instruction "描述画面，要开始单人游戏按什么键？" --dry-run --max-tokens 320', "cwd": str(ROOT / "minecraft")},
            {"name": "判读游戏画面截图", "desc": "dry-run，读取第一人称画面 + HUD", "cmd": 'python3 drive_desktop.py --image runs/mc-ingame-1280.png --instruction "描述画面，想向前走近树木按什么键？" --dry-run --max-tokens 320', "cwd": str(ROOT / "minecraft")},
            {"name": "实时判读（dry-run）", "desc": "每步实时截图，只判读不执行（需游戏在前台）", "cmd": 'python3 drive_desktop.py --capture --instruction "描述当前画面，给出下一步按键" --dry-run --max-tokens 320 --steps 1', "cwd": str(ROOT / "minecraft")},
        ],
    },
}

REPORTS = [
    ("项目总览", ROOT / "FINDINGS.md"),
    ("项目结果", ROOT / "RESULT.md"),
    ("项目判定", ROOT / "VERDICT.md"),
    ("v2 发现", ROOT / "v2/FINDINGS-v2.md"),
    ("v2 真实10局", ROOT / "v2/FINDINGS-real10.md"),
    ("v2 结果", ROOT / "v2/RESULT-v2.md"),
    ("v2 判定", ROOT / "v2/VERDICT-v2.md"),
    ("v3 发现", ROOT / "v3/FINDINGS-v3.md"),
    ("v3 训练集外", ROOT / "v3/FINDINGS-heldout.md"),
    ("Hybrid 10局对照", ROOT / "hybrid/FINDINGS-hybrid10.md"),
    ("Lumine2 / Minecraft", ROOT / "minecraft/FINDINGS-mc.md"),
    ("论文与工具精读", ROOT / "papers/FINDINGS-papers.md"),
]


# ---------------------------------------------------------------- 自检输出
def selfcheck_text():
    lines = ["=== Team-Game Lab 环境自检 ===", f"项目根目录: {ROOT}", f"Python(GUI): {PY}", f"Python(MLX): {MLX_PY}", ""]
    checks = [
        ("项目目录", ROOT.exists()),
        ("node 可执行", Path(NODE).exists()),
        ("ego-browser", Path(EGO).exists()),
        ("cliclick", Path(CLICLICK).exists()),
        ("MLX Python", Path(MLX_PY).exists()),
        ("网关 :3000", port_open(3000)),
        ("推理服务 :8909", port_open(8909)),
    ]
    for name, ok in checks:
        lines.append(f"  {'✓' if ok else '✗'} {name}")
    lines += ["", "--- 模块文件 ---"]
    for name, mod in MODULES.items():
        missing = [c["name"] for c in mod["commands"] if c["cmd"].startswith(("python3 ", "node ", "bash ", "./", "ego-browser "))
                   and not (Path(c["cwd"]) / c["cmd"].split()[0].strip('"')).exists()
                   and not shutil.which(c["cmd"].split()[0])]
        lines.append(f"  {name}: {'✓' if not missing else '✗ 缺 ' + ', '.join(missing)}")
    lines += ["", "--- 报告 ---"]
    for label, p in REPORTS:
        lines.append(f"  {'✓' if p.exists() else '✗'} {label}  {p.name}")
    return "\n".join(lines)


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


# ---------------------------------------------------------------- Markdown 轻量渲染
def render_md(text_widget, content):
    text_widget.configure(state="normal")
    text_widget.delete("1.0", "end")
    in_code = False
    code_buf = []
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
            lvl = len(m.group(1))
            text_widget.insert("end", m.group(2) + "\n", f"h{min(lvl,4)}")
            continue
        if line.startswith("|"):
            text_widget.insert("end", line + "\n", "table")
            continue
        if line.startswith(">"):
            text_widget.insert("end", line.lstrip("> ") + "\n", "quote")
            continue
        if re.match(r"^\s*[-*]\s+", line):
            text_widget.insert("end", "    " + line.lstrip() + "\n", "bullet")
            continue
        if re.match(r"^\s*\d+[.)]\s+", line):
            text_widget.insert("end", "    " + line.lstrip() + "\n", "bullet")
            continue
        # 行内加粗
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
        self.current_module = "总览"
        self.cmd_rows = []
        self.report_buttons = []
        # 关窗口时主动收掉正在跑的命令，避免孤儿进程累积
        self.root.protocol("WM_DELETE_WINDOW", self.on_close)
        self.build()
        self._cleanup_orphans()
        self.poll()

    def _cleanup_orphans(self):
        """清理上一次异常退出遗留下来的命令子进程（按命令锁文件记录的 PGID）。"""
        cmd_lock = APP_DIR / ".command-pgid"
        if not cmd_lock.exists():
            return
        try:
            pgid = int(cmd_lock.read_text().strip())
            os.killpg(pgid, 0)  # 探测进程组是否还活着
            os.killpg(pgid, signal.SIGTERM)
            self.term_insert(f"[清理] 已终止上次遗留的命令进程组 pgid={pgid}\n", "warn")
        except (ProcessLookupError, ValueError, FileNotFoundError):
            pass
        except PermissionError:
            pass
        finally:
            cmd_lock.unlink(missing_ok=True)

    def on_close(self):
        with self.proc_lock:
            p = self.proc
        if p and p.poll() is None:
            if messagebox.askyesno("退出", "仍有命令在执行。退出将终止它，确定吗？"):
                try:
                    os.killpg(os.getpgid(p.pid), signal.SIGTERM)
                except Exception:
                    pass
        # 释放单实例锁后销毁窗口
        g = getattr(self.root, "_instance_guard", None)
        self.root.destroy()

    # ---------- UI 构建 ----------
    def build(self):
        self.root.title("Team-Game Lab — 游戏智能体研究控制台")
        self.root.geometry("1440x920")
        self.root.minsize(1080, 700)
        self.root.configure(bg=BG)

        style = ttk.Style()
        style.theme_use("clam")
        style.configure(".", background=BG, foreground=TEXT, font=(FONT, 13), borderwidth=0)
        style.configure("TFrame", background=BG)
        style.configure("Panel.TFrame", background=PANEL)
        style.configure("Card.TFrame", background=PANEL2, relief="flat", borderwidth=1)
        style.configure("TLabel", background=BG, foreground=TEXT, font=(FONT, 13))
        style.configure("Panel.TLabel", background=PANEL, foreground=TEXT, font=(FONT, 13))
        style.configure("Card.TLabel", background=PANEL2, foreground=TEXT, font=(FONT, 13))
        style.configure("Sub.TLabel", background=PANEL2, foreground=SUB, font=(FONT, 11))
        style.configure("Title.TLabel", background=PANEL, foreground=BLUE, font=(FONT, 18, "bold"))
        style.configure("TButton", background=PANEL2, foreground=TEXT, font=(FONT, 12), padding=6)
        style.map("TButton", background=[("active", BORDER)], foreground=[("active", BLUE)])
        style.configure("Accent.TButton", background=BLUE, foreground="#11111b", font=(FONT, 12, "bold"), padding=6)
        style.map("Accent.TButton", background=[("active", TEAL)])
        style.configure("Stop.TButton", background=RED, foreground="#11111b", font=(FONT, 12, "bold"), padding=6)
        style.configure("Nav.TButton", background=PANEL, foreground=SUB, font=(FONT, 14), padding=(14, 10), anchor="w")
        style.map("Nav.TButton", background=[("active", PANEL2)], foreground=[("active", BLUE)])
        style.configure("NavActive.TButton", background=PANEL2, foreground=BLUE, font=(FONT, 14, "bold"), padding=(14, 10), anchor="w")
        style.configure("TEntry", fieldbackground="#181825", foreground=TEXT, insertcolor=TEXT, font=(MONO, 12), borderwidth=1)
        style.configure("Horizontal.TProgressbar", background=BLUE, troughcolor=BORDER)

        # 顶部状态栏
        top = ttk.Frame(self.root, style="Panel.TFrame", height=52)
        top.pack(fill="x", side="top")
        ttk.Label(top, text="  TEAM-GAME LAB", style="Title.TLabel").pack(side="left", padx=(6, 18), pady=0)
        self.status_labels = {}
        for key, label in [("gw", "网关:3000"), ("infer", "推理:8909"), ("node", "node"),
                           ("ego", "ego-browser"), ("click", "cliclick")]:
            f = ttk.Frame(top, style="Panel.TFrame")
            f.pack(side="left", padx=6)
            dot = tk.Label(f, text="●", fg=SUB, bg=PANEL, font=(MONO, 11))
            dot.pack(side="left")
            lbl = ttk.Label(f, text=label, style="Panel.TLabel")
            lbl.pack(side="left", padx=(3, 0))
            self.status_labels[key] = dot
        ttk.Button(top, text="↻ 刷新", style="TButton", command=self.refresh_status).pack(side="right", padx=10)
        self.svc_btn = ttk.Button(top, text="服务: ?", style="TButton", command=self.toggle_service)
        self.svc_btn.pack(side="right", padx=4)

        # 主体：水平 PanedWindow
        main = ttk.PanedWindow(self.root, orient="horizontal")
        main.pack(fill="both", expand=True)

        nav = ttk.Frame(main, style="Panel.TFrame", width=190)
        main.add(nav, weight=0)
        ttk.Label(nav, text="  模块", style="Panel.TLabel", foreground=SUB).pack(anchor="w", pady=(14, 6))
        self.nav_buttons = {}
        for name, mod in MODULES.items():
            b = ttk.Button(nav, text=f" {mod['icon']}  {name}", style="Nav.TButton",
                           command=lambda n=name: self.select_module(n))
            b.pack(fill="x", padx=6, pady=1)
            self.nav_buttons[name] = b
        ttk.Separator(nav, orient="horizontal").pack(fill="x", pady=10)
        b = ttk.Button(nav, text=" ▤  论文与报告", style="Nav.TButton", command=self.select_reports)
        b.pack(fill="x", padx=6, pady=1)
        self.nav_buttons["__reports__"] = b
        ttk.Label(nav, text="\n  本地运行 · 零 API token\n  模型: Qwen3.5-9B (MLX)", style="Panel.TLabel",
                  foreground=SUB, font=(FONT, 10)).pack(anchor="w", pady=(20, 0))

        # 右侧：垂直 PanedWindow（工作区 / 终端）
        right = ttk.PanedWindow(main, orient="vertical")
        main.add(right, weight=1)
        self.right_pane = right
        self.work = ttk.Frame(right, style="Panel.TFrame")
        right.add(self.work, weight=3)
        term = ttk.Frame(right, style="Panel.TFrame")
        right.add(term, weight=2)

        # 工作区标题
        self.work_title = ttk.Label(self.work, text="总览", style="Title.TLabel")
        self.work_title.pack(anchor="w", padx=20, pady=(16, 2))
        self.work_desc = ttk.Label(self.work, text="", style="Panel.TLabel", foreground=SUB, wraplength=1100, justify="left")
        self.work_desc.pack(anchor="w", padx=20, pady=(0, 12))

        # 命令滚动区
        self.canvas = tk.Canvas(self.work, bg=BG, highlightthickness=0)
        sb = ttk.Scrollbar(self.work, orient="vertical", command=self.canvas.yview)
        self.canvas.configure(yscrollcommand=sb.set)
        sb.pack(side="right", fill="y", padx=(0, 6))
        self.canvas.pack(fill="both", expand=True, padx=(16, 0))
        self.cards = ttk.Frame(self.canvas, style="Panel.TFrame")
        self.canvas_win = self.canvas.create_window((0, 0), window=self.cards, anchor="nw")
        self.cards.bind("<Configure>", lambda e: self.canvas.configure(scrollregion=self.canvas.bbox("all")))
        self.canvas.bind("<Configure>", lambda e: self.canvas.itemconfig(self.canvas_win, width=e.width))
        self.canvas.bind_all("<MouseWheel>", lambda e: self.canvas.yview_scroll(int(-1 * (e.delta / 120)), "units"))

        # 服务卡片（只在总览显示）
        self.service_card = ttk.Frame(self.cards, style="Card.TFrame")
        ttk.Label(self.service_card, text="Lumine2 推理服务", style="Card.TLabel", font=(FONT, 14, "bold")).pack(anchor="w", padx=16, pady=(12, 4))
        self.service_info = ttk.Label(self.service_card, text="", style="Sub.TLabel", wraplength=1000)
        self.service_info.pack(anchor="w", padx=16, pady=(0, 6))
        row = ttk.Frame(self.service_card, style="Card.TFrame")
        row.pack(fill="x", padx=16, pady=(0, 12))
        ttk.Button(row, text="启动服务 (8909)", style="Accent.TButton", command=self.start_service).pack(side="left", padx=(0, 8))
        ttk.Button(row, text="停止服务", style="Stop.TButton", command=self.stop_service).pack(side="left", padx=(0, 8))
        ttk.Button(row, text="健康检查", style="TButton", command=self.show_health).pack(side="left")

        # 报告查看区（与命令卡片互斥显示）
        self.reports_view = ttk.Frame(self.work, style="Panel.TFrame")
        rlist = ttk.Frame(self.reports_view, style="Panel.TFrame", width=210)
        rlist.pack(side="left", fill="y", padx=(16, 8), pady=12)
        ttk.Label(rlist, text="报告清单", style="Panel.TLabel", foreground=SUB).pack(anchor="w", pady=(0, 6))
        for label, path in REPORTS:
            b = ttk.Button(rlist, text=f"  {label}", style="Nav.TButton",
                           command=lambda p=path: self.open_report(p))
            b.pack(fill="x", padx=2, pady=1)
        self.report_text = tk.Text(self.reports_view, wrap="word", bg="#181825", fg=TEXT,
                                   font=(FONT, 12), insertbackground=TEXT, relief="flat", padx=14, pady=12)
        self.report_text.pack(side="left", fill="both", expand=True, pady=12)
        self.report_text.configure(state="disabled")
        for tag, cfg in {
            "h1": {"font": (FONT, 18, "bold"), "foreground": BLUE},
            "h2": {"font": (FONT, 15, "bold"), "foreground": TEAL},
            "h3": {"font": (FONT, 13, "bold"), "foreground": YELLOW},
            "h4": {"font": (FONT, 12, "bold"), "foreground": SUB},
            "bold": {"font": (FONT, 12, "bold"), "foreground": TEXT},
            "quote": {"foreground": SUB},
            "bullet": {"foreground": TEXT},
            "table": {"font": (MONO, 10), "foreground": SUB},
            "code": {"font": (MONO, 11), "foreground": GREEN, "background": "#11111b"},
        }.items():
            self.report_text.tag_configure(tag, **cfg)
        btnrow = ttk.Frame(self.reports_view, style="Panel.TFrame")
        btnrow.pack(side="right", fill="y", padx=(4, 16), pady=12)
        ttk.Button(btnrow, text="系统打开", style="TButton", command=self.open_report_external).pack(pady=2)
        ttk.Button(btnrow, text="复制全文", style="TButton", command=self.copy_report).pack(pady=2)
        self.current_report = None

        # 终端
        hdr = ttk.Frame(term, style="Panel.TFrame", height=34)
        hdr.pack(fill="x")
        ttk.Label(hdr, text="  输出终端", style="Panel.TLabel", foreground=TEAL, font=(FONT, 12, "bold")).pack(side="left")
        self.term_running = ttk.Label(hdr, text="  就绪", style="Panel.TLabel", foreground=SUB)
        self.term_running.pack(side="left", padx=10)
        ttk.Button(hdr, text="清空", style="TButton", command=lambda: self.term.delete("1.0", "end")).pack(side="right", padx=4)
        ttk.Button(hdr, text="复制输出", style="TButton", command=self.copy_term).pack(side="right", padx=4)
        self.stop_btn = ttk.Button(hdr, text="■ 停止", style="Stop.TButton", command=self.stop_command, state="disabled")
        self.stop_btn.pack(side="right", padx=4)

        self.term = tk.Text(term, wrap="word", bg="#11111b", fg=TEXT, font=(MONO, 12),
                            insertbackground=TEXT, relief="flat", padx=12, pady=8)
        self.term.pack(fill="both", expand=True, padx=8, pady=(0, 8))
        for tag, color in [("cmd", BLUE), ("ok", GREEN), ("err", RED), ("warn", YELLOW), ("info", SUB), ("out", TEXT)]:
            self.term.tag_configure(tag, foreground=color)

        self.select_module("总览")
        self.refresh_status()
        # 延迟设置分隔条，等窗口布局稳定后生效
        self.root.after(200, self._set_initial_sash)

    def _set_initial_sash(self):
        try:
            self.right_pane.sashpos(0, int(self.right_pane.winfo_height() * 0.62))
        except Exception:
            pass

    # ---------- 状态 ----------
    def refresh_status(self):
        states = {
            "gw": port_open(3000),
            "infer": service_health() is not None,
            "node": Path(NODE).exists(),
            "ego": Path(EGO).exists(),
            "click": Path(CLICLICK).exists(),
        }
        for key, dot in self.status_labels.items():
            ok = states.get(key, False)
            dot.config(fg=GREEN if ok else RED)
            dot._ok = ok
        h = service_health()
        if h:
            self.svc_btn.config(text=f"服务: 运行 ({h.get('model', 'MLX')})")
            self.service_info.config(text=f"运行中 · {json.dumps(h, ensure_ascii=False)}")
        else:
            self.svc_btn.config(text="服务: 未启动")
            self.service_info.config(text="未启动。点击「启动服务」用 MLX 加载权重（首次约 3 秒）。")
        if self.current_module == "总览":
            self._update_health_label()

    def _update_health_label(self):
        pass

    def toggle_service(self):
        if service_health():
            self.stop_service()
        else:
            self.start_service()

    def start_service(self):
        if service_health():
            messagebox.showinfo("服务", "推理服务已在运行。")
            return
        log = ROOT / "minecraft/runs/app-service.log"
        log.parent.mkdir(parents=True, exist_ok=True)
        lf = open(log, "ab")
        try:
            p = subprocess.Popen([PY, str(ROOT / "lumine2/workflow.py"), "serve", "--port", "8909"],
                                 cwd=str(ROOT / "lumine2"), stdout=lf, stderr=subprocess.STDOUT,
                                 env=ENV, start_new_session=True)
            STATE_FILE.write_text(json.dumps({"pid": p.pid}, indent=2))
            self.term_insert(f"[service] 启动推理服务 pid={p.pid}，日志 {log}\n", "cmd")
            for _ in range(40):
                if service_health():
                    self.term_insert("[service] ✓ 服务就绪\n", "ok")
                    break
                time.sleep(0.5)
            else:
                self.term_insert("[service] ✗ 40 秒内未就绪，请查看日志\n", "err")
        except Exception as e:
            self.term_insert(f"[service] ✗ {e}\n", "err")
        self.refresh_status()

    def stop_service(self):
        pid = None
        if STATE_FILE.exists():
            try:
                pid = json.loads(STATE_FILE.read_text()).get("pid")
            except Exception:
                pass
        if not pid:
            messagebox.showinfo("服务", "没有本控制台启动的服务记录。若服务由外部启动，请在终端中手动停止。")
            return
        try:
            os.killpg(os.getpgid(pid), signal.SIGTERM)
            self.term_insert(f"[service] 已停止 pid={pid}\n", "warn")
            STATE_FILE.unlink(missing_ok=True)
        except Exception as e:
            self.term_insert(f"[service] 停止失败: {e}\n", "err")
        self.refresh_status()

    def show_health(self):
        h = service_health()
        self.term_insert("[health] " + (json.dumps(h, ensure_ascii=False, indent=2) if h else "未启动") + "\n",
                         "ok" if h else "warn")

    # ---------- 模块切换 ----------
    def select_module(self, name):
        self.current_module = name
        self.reports_view.pack_forget()
        self.canvas.pack(fill="both", expand=True, padx=(16, 0))
        self.service_card.pack_forget()
        self.work_title.config(text=f"{MODULES[name]['icon']}  {name}")
        self.work_desc.config(text=MODULES[name]["desc"])
        for w in list(self.cards.winfo_children()):
            if w is not self.service_card:
                w.destroy()
        self.cmd_rows = []
        if name == "总览":
            self.service_card.pack(fill="x", padx=4, pady=(0, 16))
            self.refresh_status()
        for cmd in MODULES[name]["commands"]:
            self._add_command_card(cmd)
        for n, b in self.nav_buttons.items():
            b.config(style="NavActive.TButton" if n == name else "Nav.TButton")
        self.canvas.yview_moveto(0)

    def _add_command_card(self, cmd):
        card = ttk.Frame(self.cards, style="Card.TFrame")
        card.pack(fill="x", padx=4, pady=(0, 10), ipady=8)
        head = ttk.Frame(card, style="Card.TFrame")
        head.pack(fill="x", padx=16, pady=(8, 2))
        ttk.Label(head, text=cmd["name"], style="Card.TLabel", font=(FONT, 14, "bold")).pack(side="left")
        if cmd.get("tag") == "long":
            ttk.Label(head, text="  长任务", style="Card.TLabel", foreground=YELLOW, font=(FONT, 10)).pack(side="left")
        ttk.Label(card, text=cmd["desc"], style="Sub.TLabel", wraplength=1000, justify="left").pack(anchor="w", padx=16, pady=(0, 6))
        erow = ttk.Frame(card, style="Card.TFrame")
        erow.pack(fill="x", padx=16, pady=(0, 8))
        var = tk.StringVar(value=cmd["cmd"])
        ent = ttk.Entry(erow, textvariable=var, font=(MONO, 12))
        ent.pack(side="left", fill="x", expand=True, padx=(0, 8))
        ttk.Label(erow, text=f"cwd: {Path(cmd['cwd']).name}", style="Sub.TLabel").pack(side="left", padx=(0, 8))
        run = ttk.Button(erow, text="▶ 运行", style="Accent.TButton",
                         command=lambda v=var, c=cmd["cwd"], n=cmd["name"]: self.run_command(v.get(), c, n))
        run.pack(side="left")
        self.cmd_rows.append((card, ent))

    # ---------- 报告 ----------
    def select_reports(self):
        self.current_module = "__reports__"
        self.canvas.pack_forget()
        self.service_card.pack_forget()
        self.reports_view.pack(fill="both", expand=True)
        self.work_title.config(text="▤  论文与报告")
        self.work_desc.config(text="12 份 Findings / Result / Verdict，覆盖 v1 → v3 → Lumine2 → Hybrid → Minecraft → 论文精读。")
        for n, b in self.nav_buttons.items():
            b.config(style="NavActive.TButton" if n == "__reports__" else "Nav.TButton")
        if not self.current_report:
            self.open_report(REPORTS[-1][1])

    def open_report(self, path):
        self.current_report = path
        try:
            content = path.read_text(encoding="utf-8")
        except Exception as e:
            content = f"无法读取: {e}"
        render_md(self.report_text, content)
        self.work_desc.config(text=f"{path}  ·  {len(content)} 字符")

    def open_report_external(self):
        if self.current_report:
            subprocess.run(["open", str(self.current_report)])

    def copy_report(self):
        if not self.current_report:
            return
        self.root.clipboard_clear()
        self.root.clipboard_append(self.current_report.read_text(encoding="utf-8"))

    # ---------- 命令执行 ----------
    def run_command(self, cmd, cwd, name):
        with self.proc_lock:
            if self.proc and self.proc.poll() is None:
                messagebox.showwarning("忙碌", "已有命令在执行，请先停止或等待完成。")
                return
        self.term_insert(f"\n$ cd {cwd}\n$ {cmd}\n", "cmd")
        self.term_running.config(text=f"  运行中: {name}", foreground=YELLOW)
        self.stop_btn.config(state="normal")
        t = threading.Thread(target=self._worker, args=(cmd, cwd), daemon=True)
        t.start()

    def _worker(self, cmd, cwd):
        try:
            p = subprocess.Popen(cmd, shell=True, cwd=cwd, stdout=subprocess.PIPE,
                                 stderr=subprocess.STDOUT, text=True, bufsize=1, env=ENV,
                                 start_new_session=True)
            with self.proc_lock:
                self.proc = p
            # 记录进程组，供异常退出/下次启动时清理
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
                    self.term_running.config(text="  就绪" if ok else f"  失败 ({val})",
                                             foreground=SUB if ok else RED)
                    self.stop_btn.config(state="disabled")
                    with self.proc_lock:
                        self.proc = None
        except queue.Empty:
            pass
        self.root.after(80, self.poll)

    @staticmethod
    def _classify(line):
        if any(k in line for k in ("✗", "FAIL", "Error", "error:", "Traceback", "Exception", "✘")):
            return "err"
        if any(k in line for k in ("✓", "PASS", "OK", "成功", "已就绪")):
            return "ok"
        if any(k in line for k in ("警告", "WARN", "skip", "跳过", "[service]", "[停止]", "[完成]")):
            return "warn"
        return "out"

    def term_insert(self, text, tag="out"):
        self.term.configure(state="normal")
        self.term.insert("end", text, tag)
        self.term.see("end")
        self.term.configure(state="disabled")

    def copy_term(self):
        self.root.clipboard_clear()
        self.root.clipboard_append(self.term.get("1.0", "end"))


# ---------------------------------------------------------------- 入口
def main():
    if "--selfcheck" in sys.argv:
        print(selfcheck_text())
        return
    # 单实例守卫：必须在创建任何窗口之前
    guard = SingleInstance()
    if not guard.acquire():
        print("Team-Game Lab 已在运行，已激活现有窗口。")
        return
    root = tk.Tk()
    root.withdraw()  # 先隐藏，等布局完成再显示，避免闪烁
    root._instance_guard = guard
    app = App(root)
    root.after(0, root.deiconify)
    root.mainloop()


if __name__ == "__main__":
    main()
