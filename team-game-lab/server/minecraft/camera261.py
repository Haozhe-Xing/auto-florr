#!/usr/bin/env python3
"""从官方版本 JSON 构造启动命令并运行 Minecraft（离线账号，Mac arm64）。

不依赖 HMCL GUI 点击；用 ~/.minecraft 里已下载的原版文件直接启动。
HMCL 也能识别同一目录。启动前会等 download_mc.py 完成（game jar + libraries 齐备）。

用法：python3 launch_mc.py [--version 26.4] [--windowed] [--demo]
"""
import argparse, json, pathlib, subprocess, sys, uuid

MC = pathlib.Path.home() / ".minecraft"


def applies(rule, features=None):
    features = features or set()
    if "os" in rule:
        o = rule["os"]
        if "name" in o and o["name"] != "osx":
            return False
        if "arch" in o and o["arch"] != "arm64":
            return False
    # features（is_demo_user / has_quick_plays_support / is_quick_play_* / has_custom_resolution）
    # 默认全不启用：否则 --quickPlayPath 会被展开，MC 报 "Only one quick play option"。
    if "features" in rule:
        for feat, want in rule["features"].items():
            if (feat in features) != bool(want):
                return False
    return True


def expand(v, args, vals):
    out = []
    for a in args:
        if isinstance(a, dict):
            if not all(applies(r, vals.get("__features__")) for r in a.get("rules", [])):
                continue
            val = a["value"]
            out.extend(expand(v, val if isinstance(val, list) else [val], vals))
        elif isinstance(a, str):
            s = a
            for k, vv in vals.items():
                s = s.replace("${" + k + "}", str(vv))
            out.append(s)
        else:
            out.append(str(a))
    return out


PathHere = pathlib.Path(__file__).resolve().parent / 'vanilla-view'
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--version", default=None)
    ap.add_argument("--windowed", action="store_true")
    ap.add_argument("--demo", action="store_true", help="启动后立即进入 demo（--demo 参数）")
    ap.add_argument("--width", type=int, default=1280)
    ap.add_argument("--height", type=int, default=720)
    a = ap.parse_args()

    ver = a.version
    if not ver:
        import urllib.request
        manifest = json.loads(urllib.request.urlopen(
            "https://launchermeta.mojang.com/mc/game/version_manifest_v2.json", timeout=30).read())
        ver = manifest["latest"]["release"]
    vdir = MC / "versions" / ver
    v = json.load(open(vdir / f"{ver}.json", encoding="utf-8"))
    jar = vdir / f"{ver}.jar"
    if not jar.exists():
        raise SystemExit(f"game jar 不存在: {jar}（先跑 download_mc.py）")

    aid = v.get("assetIndex", {}).get("id", ver)
    vals = {
        "auth_player_name": "AutoPlayCam",
        "version_name": ver,
        "game_directory": str(PathHere),
        "assets_root": str(MC / "assets"),
        "assets_index_name": aid,
        "auth_uuid": uuid.uuid4().hex,
        "auth_access_token": "0",
        "user_type": "legacy",
        "version_type": "release",
        "clientid": "",
        "auth_xuid": "0",
        "resolution_width": a.width,
        "resolution_height": a.height,
        # 这四个必须显式置空，否则字面的 ${quickPlay*} 会被当成多个 quick play 选项而崩溃。
        "quickPlaySingleplayer": "",
        "quickPlayMultiplayer": "",
        "quickPlayRealms": "",
        "quickPlayPath": "",
        "game_assets": str(MC / "assets" / "virtual" / aid),
        "classpath": str(jar),
        "natives_directory": str(MC / "libraries"),
        "launcher_name": "hmcl",
        "launcher_version": "3.13.2",
    }
    libs = MC / "libraries"
    # Java classpath 的 `dir/*` 只匹配直接子层 jar；官方库在深层嵌套目录，必须递归展开。
    from download_mc import lib_allowed
    all_jars = [str(libs / l["downloads"]["artifact"]["path"]) for l in v["libraries"] if lib_allowed(l)]
    cp = str(jar) + ":" + ":".join(all_jars)
    print(f"CLASSPATH jars={len(all_jars)}", flush=True)
    jvm = ["java"]
    # 官方 jvm arguments（含 -XstartOnFirstThread for macOS）
    for x in expand(v, v.get("arguments", {}).get("jvm", []), vals):
        if x in ("-Djava.library.path=${natives_directory}",):
            continue
        jvm.append(x)
    jvm += ["-Xmx4G", "-Xms1G", "-cp", cp, v.get("mainClass", "net.minecraft.client.main.Main")]
    game = expand(v, v.get("arguments", {}).get("game", []), vals)
    if a.windowed:
        game += ["--width", str(a.width), "--height", str(a.height)]
    if a.demo:
        game += ["--demo"]
    cmd = jvm + game + ['--quickPlayMultiplayer','127.0.0.1:25565']
    print("LAUNCH " + json.dumps({"version": ver, "cmd": cmd[:12], "gameArgs": game[:14]}, ensure_ascii=False), flush=True)
    subprocess.run(cmd, cwd=str(PathHere))


if __name__ == "__main__":
    main()
