#!/usr/bin/env python3
"""本地游戏检测（类似 GameHub / UU 加速器的"扫描已安装游戏"）。

扫描来源：
  /Applications、~/Applications        —— 按 Info.plist 分类与发行商标识识别游戏
  Minecraft                             —— ~/.minecraft/versions/*（本体无需 .app）
  Steam                                 —— steamapps/common 与 libraryfolders.vdf 里的其他库
  手动添加                              —— app/.local-games.json 里记录的 .app

CLI：
  python3 localgames.py scan            # JSON：检测到的本地游戏
  python3 localgames.py launch <id>     # 启动（open -a / launch_mc.py）
"""
import argparse
import json
import plistlib
import re
import subprocess
import sys
from pathlib import Path

SRC = Path(__file__).resolve().parent          # 脚本目录（可能是 bundle 内）
ROOT = Path.home() / ".dsh" / "team-game"      # 数据锚点固定
APP = ROOT / "app"
ICON_DIR = APP / "icons"
MANUAL = APP / ".local-games.json"
MC_DIR = Path.home() / ".minecraft"
MC_LAUNCH = ROOT / "minecraft" / "launch_mc.py"
STEAM = Path.home() / "Library" / "Application Support" / "Steam"

# 已知游戏发行商 bundle 前缀（避免把聊天/办公软件当游戏）
PUBLISHERS = (
    "com.hottagames", "com.mihoyo", "com.blizzard", "com.valve", "com.epicgames",
    "com.rockstargames", "com.ea", "com.ubisoft", "com.riotgames", "com.supercell",
    "com.paradox", "com.cdprojekt", "com.bethesda", "com.2k", "com.sega",
    "com.konami", "com.capcom", "com.square-enix", "com.tencent.tmgp", "com.netease.game",
)
NAME_HINTS = (
    "minecraft", "我的世界", "异环", "原神", "崩坏", "幻塔", "鸣潮", "绝区零", "三角洲",
    "steam", "epic games", "league of legends", "warcraft", "diablo", "overwatch",
    "starcraft", "hearthstone", "counter-strike", "dota", "civilization", "sims",
    "hollow knight", "stardew", "terraria", "among us", "roblox",
)


def _icon(app: Path, bundle: str):
    """把 .app 的 icns 转成 png 缓存（tkinter 只能显示 png/gif）。"""
    ICON_DIR.mkdir(parents=True, exist_ok=True)
    safe = re.sub(r"[^A-Za-z0-9_.-]", "_", bundle or app.stem)
    out = ICON_DIR / f"{safe}.png"
    if out.exists():
        return str(out)
    res = app / "Contents" / "Resources"
    src = None
    try:
        info = plistlib.loads((app / "Contents" / "Info.plist").read_bytes())
        icon = info.get("CFBundleIconFile")
        if icon:
            cand = res / (icon if str(icon).endswith(".icns") else f"{icon}.icns")
            if cand.exists():
                src = cand
    except Exception:
        pass
    if src is None and res.is_dir():
        ics = sorted(res.glob("*.icns"))
        if ics:
            src = ics[0]
    if src is None:
        return None
    subprocess.run(["sips", "-s", "format", "png", "-Z", "96", str(src), "--out", str(out)],
                   capture_output=True)
    return str(out) if out.exists() else None


def scan_apps():
    items = []
    for base in [Path("/Applications"), Path.home() / "Applications"]:
        if not base.is_dir():
            continue
        for app in sorted(base.glob("*.app")):
            info_p = app / "Contents" / "Info.plist"
            if not info_p.exists():
                continue
            try:
                info = plistlib.loads(info_p.read_bytes())
            except Exception:
                continue
            bundle = str(info.get("CFBundleIdentifier", ""))
            name = str(info.get("CFBundleDisplayName") or info.get("CFBundleName") or app.stem)
            category = str(info.get("LSApplicationCategoryType", ""))
            low = (name + " " + bundle).lower()
            is_game = (
                category == "public.app-category.games"
                or any(bundle.lower().startswith(p) for p in PUBLISHERS)
                or any(h in low for h in NAME_HINTS)
            )
            if not is_game:
                continue
            items.append({
                "id": f"app:{bundle or app.stem}",
                "name": name,
                "source": "应用" if base == Path("/Applications") else "用户应用",
                "kind": "app",
                "path": str(app),
                "icon": _icon(app, bundle),
                "launch": str(app),
                "note": "视觉驱动：截图判断 + 键鼠执行",
                "playable": True,
            })
    return items


def scan_minecraft():
    if not MC_DIR.is_dir():
        return []
    versions = MC_DIR / "versions"
    items = []
    if versions.is_dir():
        for v in sorted(versions.iterdir()):
            jar = v / f"{v.name}.jar"
            if not jar.exists():
                continue
            items.append({
                "id": f"minecraft:{v.name}",
                "name": f"Minecraft {v.name}",
                "source": "Minecraft",
                "kind": "minecraft",
                "path": str(v),
                "version": v.name,
                "icon": None,
                "launch": str(MC_LAUNCH),
                "note": "已离线可启动，视觉驱动已验证能出键",
                "playable": True,
            })
    if not items:
        items.append({
            "id": "minecraft:default", "name": "Minecraft", "source": "Minecraft",
            "kind": "minecraft", "path": str(MC_DIR), "icon": None,
            "launch": str(MC_LAUNCH), "note": "已检测到游戏目录", "playable": MC_LAUNCH.exists(),
        })
    return items


def _steam_libraries():
    libs = []
    if not STEAM.exists():
        return libs
    libs.append(STEAM / "steamapps" / "common")
    vdf = STEAM / "steamapps" / "libraryfolders.vdf"
    if vdf.exists():
        try:
            txt = vdf.read_text(errors="ignore")
            for m in re.finditer(r'"path"\s+"([^"]+)"', txt):
                libs.append(Path(m.group(1)) / "steamapps" / "common")
        except Exception:
            pass
    return libs


def scan_steam():
    items = []
    for lib in _steam_libraries():
        if not lib.is_dir():
            continue
        for game in sorted(lib.iterdir()):
            if not game.is_dir() or game.name.startswith("."):
                continue
            items.append({
                "id": f"steam:{game.name}",
                "name": game.name,
                "source": "Steam",
                "kind": "app",
                "path": str(game),
                "icon": None,
                "launch": str(game),
                "note": "Steam 库游戏：视觉驱动",
                "playable": True,
            })
    return items


def scan_manual():
    if not MANUAL.exists():
        return []
    try:
        raw = json.loads(MANUAL.read_text())
    except Exception:
        return []
    out = []
    for p in raw:
        app = Path(p)
        if not app.exists():
            continue
        out.append({
            "id": f"manual:{app.stem}",
            "name": app.stem,
            "source": "手动添加",
            "kind": "app",
            "path": str(app),
            "icon": _icon(app, app.stem),
            "launch": str(app),
            "note": "手动添加的应用",
            "playable": True,
        })
    return out


def scan():
    seen, out = set(), []
    for group in (scan_apps(), scan_minecraft(), scan_steam(), scan_manual()):
        for it in group:
            if it["id"] in seen:
                continue
            seen.add(it["id"])
            out.append(it)
    return out


def add_manual(path):
    app = Path(path)
    if not app.exists():
        raise SystemExit(f"路径不存在: {app}")
    cur = []
    if MANUAL.exists():
        try:
            cur = json.loads(MANUAL.read_text())
        except Exception:
            cur = []
    if str(app) not in cur:
        cur.append(str(app))
        MANUAL.write_text(json.dumps(cur, ensure_ascii=False, indent=2))
    return str(app)


def launch(item):
    if item["kind"] == "minecraft":
        if not MC_LAUNCH.exists():
            raise SystemExit("缺少 Minecraft 启动脚本")
        subprocess.Popen([sys.executable, str(MC_LAUNCH), "--width", "1280", "--height", "720"],
                         cwd=str(MC_LAUNCH.parent), start_new_session=True)
        return "launched minecraft"
    subprocess.run(["open", item["launch"]], check=False)
    return f"opened {item['launch']}"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["scan", "launch", "add"])
    ap.add_argument("target", nargs="?")
    a = ap.parse_args()
    if a.action == "scan":
        print(json.dumps(scan(), ensure_ascii=False))
        return 0
    if a.action == "add":
        if not a.target:
            raise SystemExit("用法: localgames.py add /Applications/某游戏.app")
        print(add_manual(a.target))
        return 0
    if a.action == "launch":
        it = next((x for x in scan() if x["id"] == a.target), None)
        if not it:
            raise SystemExit(f"未检测到: {a.target}")
        print(launch(it))
        return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
