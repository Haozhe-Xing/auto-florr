#!/usr/bin/env python3
"""
vision-probe.py —— 验证本地端点的视觉模型能否处理图像输入。
用法：
  LOCAL_API_KEY=xxx python3 scripts/vision-probe.py
  python3 scripts/vision-probe.py --model qwen2.5vl:3b

注意：
  - token 来自环境变量 LOCAL_API_KEY（不写死）。
  - 使用"正常尺寸"的测试图；1x1 等极小 PNG 会被图像加载器拒（与模型能力无关）。
"""
import base64, json, struct, sys, zlib, urllib.request, argparse

BASE = "http://openmac-studio.taila46635.ts.net:3000/v1"
TOKEN = ""  # 由环境变量注入


def make_png(w=32, h=32, color=(40, 120, 220)):
    """生成一张合法 RGB PNG（避免 1x1 退化图被拒）。"""
    raw = bytearray()
    for _ in range(h):
        raw.append(0)
        for _ in range(w):
            raw += bytes(color)
    def chunk(typ, data):
        c = typ + data
        return struct.pack(">I", len(data)) + c + struct.pack(">I", zlib.crc32(c) & 0xffffffff)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(bytes(raw))) + chunk(b"IEND", b""))


def probe(model, data_url):
    payload = {"model": model, "max_tokens": 20, "messages": [{"role": "user", "content": [
        {"type": "text", "text": "What color is this image? Answer in one word."},
        {"type": "image_url", "image_url": {"url": data_url}}]}]}
    req = urllib.request.Request(BASE + "/chat/completions", data=json.dumps(payload).encode(),
                                headers={"Content-Type": "application/json", "Authorization": "Bearer " + TOKEN})
    try:
        with urllib.request.urlopen(req, timeout=90) as r:
            body = json.loads(r.read().decode())
        return "[OK]   %s -> %r" % (model, body.get("choices", [{}])[0].get("message", {}).get("content", ""))
    except urllib.error.HTTPError as e:
        return "[FAIL] %s: HTTP %d %s" % (model, e.code, e.read().decode()[:200])
    except Exception as e:  # noqa
        return "[ERR]  %s: %s: %s" % (model, type(e).__name__, str(e)[:200])


def main():
    global TOKEN
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default="qwen2.5vl:3b")
    ap.add_argument("--models", default=None, help="逗号分隔，覆盖默认")
    args = ap.parse_args()
    TOKEN = (lambda: __import__("os").environ.get("LOCAL_API_KEY", ""))()
    if not TOKEN:
        print("[WARN] LOCAL_API_KEY 未设置，端点可能拒绝请求（/v1/models 不需要，但 chat 需要）")
    models = args.models.split(",") if args.models else [args.model]
    data_url = "data:image/png;base64," + base64.b64encode(make_png()).decode()
    print("BASE:", BASE)
    for m in models:
        print(probe(m.strip(), data_url))


if __name__ == "__main__":
    main()
