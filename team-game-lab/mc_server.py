#!/usr/bin/env python3
"""AutoPlay 内置本地 Minecraft 服务端管理（纯标准库，零桌面占用）。

设计约束：
  * 固定使用 ~/.dsh/team-game/minecraft/server-26.1（Mineflayer 可解的 26.1 协议），
    offline 模式，只为协议 bot 提供世界，绝不启动/激活任何客户端窗口；
  * 目标端口已在监听时直接复用，不重复起第二个 java；
  * 只回收由本模块启动的服务端进程组，用户自建的 MC 服不受影响；
  * 日志落盘到 ~/.dsh/team-game/app/mc-server.log，便于排障。
"""
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path.home() / ".dsh" / "team-game"
SERVER_DIR = ROOT / "minecraft" / "server-26.1"
APP_DIR = ROOT / "app"
STATE_FILE = APP_DIR / ".mc-server-state.json"
LOG_FILE = APP_DIR / "mc-server.log"
DEFAULT_PORT = 25565
VERSION = "26.1"


def port_open(port, host="127.0.0.1", timeout=0.4):
    try:
        with socket.create_connection((host, int(port)), timeout=timeout):
            return True
    except OSError:
        return False


def managed_pid():
    """返回本模块启动且仍存活的服务端 pid；否则清理陈旧状态并返回 None。"""
    try:
        data = json.loads(STATE_FILE.read_text())
        pid = int(data.get("pid") or 0)
        if pid <= 0:
            return None
        os.killpg(os.getpgid(pid), 0)
        return pid
    except (OSError, ValueError, TypeError, KeyError):
        STATE_FILE.unlink(missing_ok=True)
        return None


def status(port=DEFAULT_PORT):
    pid = managed_pid()
    return {
        "ok": True,
        "version": VERSION,
        "port": int(port),
        "dir": str(SERVER_DIR),
        "log": str(LOG_FILE),
        "running": port_open(port),
        "managed": bool(pid),
        "pid": pid,
        "hint": ("本地离线服务端就绪（协议 26.1，零桌面占用）" if port_open(port)
                 else "本地服务端未启动，点「启动本地 MC 服」或开始 MC 后台玩时自动拉起"),
    }


def _ensure_config(port):
    """确保 EULA 已接受、离线模式、监听目标端口。"""
    SERVER_DIR.mkdir(parents=True, exist_ok=True)
    eula = SERVER_DIR / "eula.txt"
    if not eula.exists() or "eula=true" not in eula.read_text(errors="ignore").lower():
        eula.write_text("eula=true\n", encoding="utf-8")
    props = SERVER_DIR / "server.properties"
    lines = props.read_text(errors="ignore").splitlines() if props.exists() else []
    keys = {"online-mode": "false", "server-port": str(int(port))}
    out = []
    seen = set()
    for line in lines:
        k = line.split("=", 1)[0].strip()
        if k in keys:
            out.append(f"{k}={keys[k]}")
            seen.add(k)
        else:
            out.append(line)
    for k, v in keys.items():
        if k not in seen:
            out.append(f"{k}={v}")
    props.write_text("\n".join(out) + "\n", encoding="utf-8")


def _log_tail(limit=600):
    try:
        return LOG_FILE.read_text(errors="ignore")[-limit:]
    except OSError:
        return ""


def start(port=DEFAULT_PORT, wait=60.0):
    """确保本地服务端在线；已在跑则直接复用。"""
    port = int(port)
    if port_open(port):
        return {"ok": True, "reused": True, "status": status(port)}
    jar = SERVER_DIR / "server.jar"
    if not jar.is_file():
        return {"ok": False, "error": f"未找到服务端：{jar}"}
    java = shutil.which("java") or "/usr/bin/java"
    if not Path(java).exists():
        return {"ok": False, "error": "未找到 java，无法启动本地 MC 服务端"}
    try:
        _ensure_config(port)
    except OSError as e:
        return {"ok": False, "error": f"写入服务端配置失败：{e}"}

    APP_DIR.mkdir(parents=True, exist_ok=True)
    env = os.environ.copy()
    env.pop("PYTHONPATH", None)
    env.pop("PYTHONSTARTUP", None)
    lf = open(LOG_FILE, "ab")
    try:
        p = subprocess.Popen(
            [java, "-Xmx2G", "-Xms512M", "-jar", "server.jar", "nogui"],
            cwd=str(SERVER_DIR), stdout=lf, stderr=subprocess.STDOUT,
            env=env, start_new_session=True)
    except OSError as e:
        lf.close()
        return {"ok": False, "error": f"启动 java 失败：{e}"}
    try:
        STATE_FILE.write_text(json.dumps({"pid": p.pid, "port": port}, indent=2),
                              encoding="utf-8")
    except OSError:
        pass

    deadline = time.time() + max(1.0, float(wait))
    while time.time() < deadline:
        if port_open(port):
            lf.close()
            return {"ok": True, "reused": False, "status": status(port)}
        if p.poll() is not None:
            lf.close()
            STATE_FILE.unlink(missing_ok=True)
            return {"ok": False, "error": f"服务端启动即退出（rc={p.returncode}）：{_log_tail()[-300:]}"}
        time.sleep(0.25)
    lf.close()
    STATE_FILE.unlink(missing_ok=True)
    return {"ok": False, "error": f"等待服务端就绪超时（{wait}s），详见 {LOG_FILE}"}


def stop(expected_pid=None):
    """仅停止由本模块启动的服务端；外部服不动。"""
    pid = managed_pid()
    if not pid or (expected_pid is not None and pid != expected_pid):
        return {"ok": True, "stopped": False, "error": None}
    try:
        os.killpg(os.getpgid(pid), signal.SIGTERM)
    except OSError as e:
        return {"ok": False, "stopped": False, "error": str(e)}
    for _ in range(40):
        try:
            os.killpg(os.getpgid(pid), 0)
        except OSError:
            break
        time.sleep(0.2)
    else:
        try:
            os.killpg(os.getpgid(pid), signal.SIGKILL)
        except OSError:
            pass
    STATE_FILE.unlink(missing_ok=True)
    return {"ok": True, "stopped": True, "error": None}


def _main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else "status"
    port = DEFAULT_PORT
    if "--port" in sys.argv:
        try:
            port = int(sys.argv[sys.argv.index("--port") + 1])
        except (ValueError, IndexError):
            pass
    if cmd == "start":
        r = start(port)
    elif cmd == "stop":
        expected = None
        if "--expected-pid" in sys.argv:
            expected = int(sys.argv[sys.argv.index("--expected-pid") + 1])
        r = stop(expected)
    else:
        r = status(port)
    print(json.dumps(r, ensure_ascii=False))
    return 0 if r.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(_main())
