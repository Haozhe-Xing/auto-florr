#!/usr/bin/env python3
"""dashboard-alerts.py —— 把一套事件喂给 dashboard.py::health_check，打印告警 JSON。

为什么单独做成 CLI：health_check 的规则是"静默退化"的第一道防线（第③类天赋 bug 就是它
第一次跑就揪出来的），但它**没有可离线断言**的入口 —— 2026-09-21 就吃过一次亏：
`sallocated` 被读数塌陷误读抬高，规则③因此漏报了"23 点一个没花出去"的真事故。
把入口做出来，`test-dashboard.mjs` 才能在部署前把每条规则钉住。

用法：
    echo '[{...事件...}]' | dashboard-alerts.py
    dashboard-alerts.py events.json          # 一个 JSON 数组文件
    dashboard-alerts.py daemon-1790008008.log  # **JSONL 也吃**（一行一个 JSON，= 线上日志的格式）
输出：{"alerts":[{"level":"bad","text":"..."}], "ok":true}
"""
import importlib.util
import json
import os
import sys

# 不要在 skills 目录里拉出 __pycache__：这个目录是被版本管理/同步的，落缓存文件是噪音。
sys.dont_write_bytecode = True

HERE = os.path.dirname(os.path.abspath(__file__))


def load_dashboard():
    spec = importlib.util.spec_from_file_location("dash", os.path.join(HERE, "dashboard.py"))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def parse_events(raw):
    """吃两种输入：① 一个 JSON（对象或数组）；② **JSONL**（一行一个 JSON）。

    为什么要支持 JSONL：线上日志就是 JSONL。2026-09-22 拿真日志跑这条命令时直接
    `JSONDecodeError: Extra data: line 2 column 1` —— 而"拿真日志复核告警规则"恰恰是
    这个 CLI 存在的主要理由（见文件头：样本要真，否则等于没验）。坏行/半行直接跳过：
    日志是**边写边读**的，最后一行很可能只写了一半。
    """
    try:
        ev = json.loads(raw)
        return ev if isinstance(ev, list) else [ev]
    except json.JSONDecodeError:
        out = []
        for line in raw.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                out.append(json.loads(line))
            except json.JSONDecodeError:
                continue
        return out


def main():
    raw = open(sys.argv[1], encoding="utf-8").read() if len(sys.argv) > 1 else sys.stdin.read()
    ev = parse_events(raw)
    dash = load_dashboard()
    decisions = [e for e in ev if e.get("event") == "decision"]
    rnd = {"talents": sum((e.get("allocated") or 0) for e in ev if e.get("event") == "talents")}
    out = dash.health_check(ev, decisions, rnd)
    print(json.dumps({"alerts": out or [], "ok": True}, ensure_ascii=False))


if __name__ == "__main__":
    main()
