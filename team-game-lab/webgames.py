#!/usr/bin/env python3
"""网页游戏库：内置本地页面 + 在线网址 + 用户添加（持久化）。

字段：
  id/name/icon/source/engine/steps/url/note
  engine = v2（通用 DOM 探测） | fps（确定性像素瞄准）
用户添加的网址存 app/.webgames.json，engine 由 autoplay 按 id 判定（默认 v2）。

CLI：
  python3 webgames.py list
  python3 webgames.py add <url> [名称]
"""
import argparse
import json
from pathlib import Path

ROOT = Path.home() / ".dsh" / "team-game"
APP = ROOT / "app"
CUSTOM = APP / ".webgames.json"
STATIC = "http://127.0.0.1:8899"

BUILTIN = [
    {"id": "lights", "name": "灭灯", "icon": "💡", "source": "本地网页", "engine": "v2",
     "steps": 48, "url": f"{STATIC}/lights.html", "note": "点灯全灭"},
    {"id": "mine", "name": "扫雷", "icon": "💣", "source": "本地网页", "engine": "v2",
     "steps": 16, "url": f"{STATIC}/mine.html", "note": "翻格避雷"},
    {"id": "target", "name": "精准点击", "icon": "🎯", "source": "本地网页", "engine": "v2",
     "steps": 8, "url": f"{STATIC}/target.html", "note": "追点目标"},
    {"id": "runner", "name": "跑酷", "icon": "🏃", "source": "本地网页", "engine": "v2",
     "steps": 60, "url": f"{STATIC}/runner.html", "note": "实时闪避"},
    {"id": "coord", "name": "坐标归位", "icon": "➕", "source": "本地网页", "engine": "v2",
     "steps": 12, "url": f"{STATIC}/coord.html", "note": "三点归位"},
    {"id": "dock", "name": "星港", "icon": "◇", "source": "本地网页", "engine": "v2",
     "steps": 8, "url": f"{STATIC}/dock.html", "note": "拖拽停靠"},
    {"id": "fps", "name": "3D 射击", "icon": "🔫", "source": "本地网页", "engine": "fps",
     "steps": 8, "url": "", "note": "像素瞄准，零模型开销"},
    {"id": "g2048", "name": "2048", "icon": "🔢", "source": "在线", "engine": "v2",
     "steps": 12, "url": "https://gabrielecirulli.github.io/2048/", "note": "方向键合成"},
]


def custom():
    if not CUSTOM.exists():
        return []
    try:
        raw = json.loads(CUSTOM.read_text())
    except Exception:
        return []
    out = []
    for i, item in enumerate(raw):
        out.append({
            "id": item.get("id") or f"custom{i}",
            "name": item.get("name") or f"自定义 {i+1}",
            "icon": item.get("icon", "🌐"),
            "source": "自定义",
            "engine": item.get("engine", "v2"),
            "steps": int(item.get("steps", 12)),
            "url": item["url"],
            "note": item.get("note", "用户添加的网址"),
            "custom": True,
        })
    return out


def list_games():
    return BUILTIN + custom()


def add(url, name=None):
    if not url.startswith(("http://", "https://", "file://")):
        raise SystemExit("网址需以 http/https/file 开头")
    raw = []
    if CUSTOM.exists():
        try:
            raw = json.loads(CUSTOM.read_text())
        except Exception:
            raw = []
    idx = len(raw)
    raw.append({"id": f"custom{idx}", "name": name or f"游戏网页 {idx+1}", "url": url,
                "engine": "v2", "steps": 12})
    CUSTOM.write_text(json.dumps(raw, ensure_ascii=False, indent=2))
    return raw[-1]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["list", "add"])
    ap.add_argument("args", nargs="*")
    a = ap.parse_args()
    if a.action == "list":
        print(json.dumps(list_games(), ensure_ascii=False))
        return 0
    if a.action == "add":
        if not a.args:
            raise SystemExit("用法: webgames.py add <url> [名称]")
        print(json.dumps(add(a.args[0], a.args[1] if len(a.args) > 1 else None), ensure_ascii=False))
        return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
