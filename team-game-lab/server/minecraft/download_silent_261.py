#!/usr/bin/env python3
"""下载官方原版 Minecraft（Java Edition）到标准 ~/.minecraft 目录。

用 Mojang 官方 API，HMCL 可直接识别该目录里的版本。
规则/natives 按 macOS arm64 过滤；并发下载 libraries + assets；支持跳过已完成文件。
用法：python3 download_mc.py [版本号，默认 latest release]
"""
import json, os, sys, hashlib, urllib.request, concurrent.futures, pathlib, time

MC = pathlib.Path.home() / ".minecraft"
MANIFEST = "https://launchermeta.mojang.com/mc/game/version_manifest_v2.json"
RESOURCES = "https://resources.download.minecraft.net"
UA = {"User-Agent": "Mozilla/5.0 (mc-download/1.0)"}


def get(url, timeout=60):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def get_json(url):
    return json.loads(get(url))


def sha1_ok(path, expected):
    if not path.exists() or not expected:
        return False
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest() == expected


def fetch(url, dest, expected=None, retries=3):
    dest = pathlib.Path(dest)
    if sha1_ok(dest, expected):
        return "skip"
    dest.parent.mkdir(parents=True, exist_ok=True)
    last = None
    for i in range(retries):
        try:
            data = get(url, timeout=120)
            if len(data) < 32:
                raise ValueError(f"too small {len(data)}B")
            if expected and hashlib.sha1(data).hexdigest() != expected:
                raise ValueError("sha1 mismatch")
            dest.write_bytes(data)
            return "ok"
        except Exception as e:
            last = e
            time.sleep(1 + i)
    raise RuntimeError(f"{url}: {last}")


def applies(rule):
    if "os" not in rule:
        return True
    o = rule["os"]
    if "name" in o and o["name"] != "osx":
        return False
    if "arch" in o and o["arch"] != "arm64":
        return False
    return True


def lib_allowed(lib):
    rules = lib.get("rules")
    if not rules:
        return True
    allowed = False
    for r in rules:
        if applies(r):
            allowed = r.get("action") == "allow"
    return allowed


def main():
    ver_arg = sys.argv[1] if len(sys.argv) > 1 else None
    print("[1/5] 拉版本清单 ...", flush=True)
    manifest = get_json(MANIFEST)
    ver = ver_arg or manifest["latest"]["release"]
    entry = next((v for v in manifest["versions"] if v["id"] == ver), None)
    if not entry:
        raise SystemExit(f"版本 {ver} 不存在")
    print(f"  目标版本 {ver} ({entry['type']})", flush=True)

    print("[2/5] 拉版本 JSON ...", flush=True)
    v = get_json(entry["url"])
    vdir = MC / "versions" / ver
    vdir.mkdir(parents=True, exist_ok=True)
    (vdir / f"{ver}.json").write_text(json.dumps(v), encoding="utf-8")

    tasks = []  # (url, dest, sha1, label)
    dl = v.get("downloads", {}).get("client")
    if dl:
        tasks.append((dl["url"], vdir / f"{ver}.jar", dl.get("sha1"), "client.jar"))

    print("[3/5] 筛选 libraries（macOS arm64） ...", flush=True)
    for lib in v.get("libraries", []):
        if not lib_allowed(lib):
            continue
        dls = lib.get("downloads", {})
        natives = lib.get("natives", {})
        if natives:
            cls = natives.get("osx") or natives.get("osx-arm64")
            art = dls.get("classifiers", {}).get(cls)
            if art:
                tasks.append((art["url"], MC / "libraries" / art["path"], art.get("sha1"), "native:" + cls))
        elif "artifact" in dls:
            art = dls["artifact"]
            tasks.append((art["url"], MC / "libraries" / art["path"], art.get("sha1"), "lib"))

    print(f"  client + libraries: {len(tasks)} 个文件", flush=True)

    def run_batch(items, label):
        counts = {"ok": 0, "skip": 0, "fail": 0}
        with concurrent.futures.ThreadPoolExecutor(max_workers=12) as ex:
            futs = {ex.submit(fetch, u, d, s): (u, d, tag) for u, d, s, tag in items}
            for fut in concurrent.futures.as_completed(futs):
                u, d, tag = futs[fut]
                try:
                    r = fut.result()
                    counts[r] = counts.get(r, 0) + 1
                except Exception as e:
                    counts["fail"] += 1
                    print(f"  FAIL {tag} {d.name}: {str(e)[:120]}", flush=True)
        print(f"  {label}: ok={counts.get('ok',0)} skip={counts.get('skip',0)} fail={counts.get('fail',0)}", flush=True)
        return counts

    c1 = run_batch(tasks, "libraries")

    print("[4/5] 下载 assets ...", flush=True)
    ai = v.get("assetIndex", {})
    aid = ai.get("id")
    if ai.get("url"):
        idx_path = MC / "assets" / "indexes" / f"{aid}.json"
        idx_path.parent.mkdir(parents=True, exist_ok=True)
        idx_bytes = get(ai["url"])
        idx_path.write_bytes(idx_bytes)
        idx = json.loads(idx_bytes)
        atasks = []
        for name, obj in idx.get("objects", {}).items():
            if name.endswith(".ogg"): continue
            h = obj["hash"]
            atasks.append((f"{RESOURCES}/{h[:2]}/{h}", MC / "assets" / "objects" / h[:2] / h,
                           h, "asset"))
        print(f"  asset objects: {len(atasks)} 个", flush=True)
        c2 = run_batch(atasks, "assets")
    else:
        c2 = {"fail": 0}

    print("[5/5] 完成", flush=True)
    print(json.dumps({"version": ver, "gameJar": str(vdir / f"{ver}.jar"),
                      "assetIndex": aid,
                      "libFail": c1.get("fail", 0), "assetFail": c2.get("fail", 0)},
                     ensure_ascii=False, indent=2))
    return 1 if (c1.get("fail", 0) or c2.get("fail", 0)) else 0


if __name__ == "__main__":
    sys.exit(main())
