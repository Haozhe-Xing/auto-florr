#!/usr/bin/env python3
"""混合路由入口：FPS 走 Lumine2 视觉瞄准管线，其余站点原封不动走 v2。

设计约束：
- v2 的 run.mjs / lib/*.mjs 一行不改（check-nogame.sh 仍 PASS）。
- 路由只认配置里的 lane 字段，不按 URL/游戏名硬编码分支。
- FPS lane 用本地零 token 的 act_server；v2 lane 用原有 harness。

用法：
  python3 hybrid.py check
  python3 hybrid.py example --lane fps   > fps.json
  python3 hybrid.py example --lane v2    > v2.json
  python3 hybrid.py run <config.json>
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
GAME = ROOT.parent
V2 = GAME / "v2"
LUMINE2 = GAME / "lumine2"
FPS_CONFIG = ROOT / ".fps-config.json"
DEFAULT_PORT = 8909


def health(port=DEFAULT_PORT):
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/", timeout=3) as r:
            return json.loads(r.read())
    except Exception:
        return None


def run_v2(cfg):
    """原样转发到 v2：备份 run.json，写入本次配置，跑完恢复。"""
    saved = V2 / "run.json"
    backup = saved.with_suffix(".json.hybrid-backup")
    if saved.exists():
        shutil.copy2(saved, backup)
    try:
        saved.write_text(json.dumps(cfg.get("v2", {}), ensure_ascii=False, indent=2))
        print(f"[hybrid] lane=v2 url={cfg.get('v2', {}).get('url')}", flush=True)
        p = subprocess.run(["ego-browser", "nodejs"], cwd=str(V2),
                           input=(V2 / "run.mjs").read_text(), text=True,
                           timeout=float(cfg.get("timeoutSec", 900)))
        return p.returncode
    finally:
        if backup.exists():
            shutil.move(str(backup), str(saved))


def run_fps(cfg):
    lanes = cfg.get("fps", {})
    # ego-browser 的 nodejs 不透传自定义 env，写固定路径供驱动读取。
    FPS_CONFIG.write_text(json.dumps(lanes, ensure_ascii=False, indent=2))
    port = int(lanes.get("port", DEFAULT_PORT))
    h = health(port)
    if not h or not h.get("loaded"):
        print(f"[hybrid] 推理服务未就绪（端口 {port}）；"
              f"请先运行: python3 {LUMINE2/'workflow.py'} serve --port {port}", file=sys.stderr)
        return 2
    print(f"[hybrid] lane=fps url={lanes.get('url')} "
          f"steps={lanes.get('steps',8)} autoFire={lanes.get('autoFire',True)}", flush=True)
    p = subprocess.run(["ego-browser", "nodejs"], cwd=str(ROOT),
                       input=(ROOT / "fps_lane.mjs").read_text(), text=True,
                       timeout=float(cfg.get("timeoutSec", 1200)))
    return p.returncode


def cmd_check(_a):
    ok = True
    print("== 混合方案自检 ==")
    for f in (V2 / "run.mjs", V2 / "lib" / "probe.mjs", LUMINE2 / "workflow.py",
              LUMINE2 / "tools.mjs", ROOT / "fps_lane.mjs"):
        good = f.exists()
        ok &= good
        print(f"  {'OK ' if good else 'MISS'} {f}")
    p = subprocess.run(["zsh", str(V2 / "check-nogame.sh")], cwd=str(V2),
                       capture_output=True, text=True)
    nogame = p.returncode == 0
    ok &= nogame
    print(f"  v2 check-nogame: {'PASS' if nogame else 'FAIL'}")
    h = health()
    print(f"  Lumine2 服务: {h or '未启动'}")
    for t in (ROOT / "test-hybrid.mjs", ROOT / "test-aim.mjs",
              LUMINE2 / "test-tools.mjs", LUMINE2 / "test-gate.mjs"):
        if not t.exists():
            continue
        r = subprocess.run(["node", str(t)], capture_output=True, text=True)
        good = r.returncode == 0
        ok &= good
        tail = (r.stdout.strip().splitlines() or [""])[-1]
        print(f"  {t.name}: {'PASS' if good else 'FAIL'} {tail}")
    return 0 if ok else 1


def cmd_example(a):
    if a.lane == "fps":
        cfg = {
            "lane": "fps",
            "timeoutSec": 600,
            "fps": {
                # 默认 detect：页面内像素检测找最近敌人、零 token、不调用 /act。
                # 换成 Lumine2 模型瞄准只需把 aim.mode 改成 "model"（需推理服务在端口上）。
                "url": f"file://{ROOT}/testpage/fps3d.html?seed=7",
                "port": DEFAULT_PORT,
                "runId": "hybrid-fps-detect-01",
                "warmupMs": 2000,
                "steps": 8,
                "blockRepeatMs": 1200,  # 每 33ms 重新检测一次，闭环追踪移动目标
                "autoFire": True,       # 到位后停移动、持续左键开火
                "autoMove": "none",
                "aim": {
                    "mode": "deterministic",  # deterministic/detect | model
                    "sampleStep": 4,          # 页面采样步长（px）
                    "maxStep": 46,            # 单次位移上限，小步逼近防过冲
                    "minClusterPixels": 6,
                    "excludeRadius": 52       # 跳过准星自身白点
                },
                "entry": {"preclickSteps": [], "ready": {"enabled": False}}
            }
        }
    else:
        cfg = {
            "lane": "v2",
            "timeoutSec": 900,
            "v2": {
                "url": "https://cardgames.io/solitaire/",
                "name": "rt-solitaire", "mode": "team", "steps": 8,
                "maxMs": 240000, "reuseSpec": False
            }
        }
    print(json.dumps(cfg, ensure_ascii=False, indent=2))


def cmd_run(a):
    cfg = json.loads(Path(a.config).read_text())
    lane = cfg.get("lane", "v2")
    if lane == "fps":
        return run_fps(cfg)
    if lane == "v2":
        return run_v2(cfg)
    print(f"[hybrid] 未知 lane: {lane}", file=sys.stderr)
    return 2


def main():
    ap = argparse.ArgumentParser(description="FPS→Lumine2，其余→v2 的混合路由")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("check").set_defaults(fn=cmd_check)
    ex = sub.add_parser("example")
    ex.add_argument("--lane", choices=["fps", "v2"], default="fps")
    ex.set_defaults(fn=cmd_example)
    rn = sub.add_parser("run")
    rn.add_argument("config")
    rn.set_defaults(fn=cmd_run)
    a = ap.parse_args()
    return a.fn(a)


if __name__ == "__main__":
    sys.exit(main())
