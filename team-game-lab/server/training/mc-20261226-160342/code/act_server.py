#!/usr/bin/env python3
"""Lumine2 推理服务：常驻加载一次权重，接收最近 N 帧 + 历史动作，返回下一段键鼠动作。

本机 MLX 直连（无官方 CUDA server）。协议对齐官方 server/sash：
  system = default_prompt.txt（含当前目标）
  user[image_0] assistant[action_0] ... user[image_k] -> generate action_k

用法：
  ~/modelscope-env/bin/python act_server.py --port 8899
"""
import argparse, json, time, sys, traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from concurrent.futures import ThreadPoolExecutor
worker = ThreadPoolExecutor(max_workers=1)
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
from mini_demo import parse_action, default_prompt, ACTION_TOKENS  # noqa: E402

EMPTY_ACTION = (
    ACTION_TOKENS["action_start"] + "0 0 0" +
    ACTION_TOKENS["action_sep"] * 6 + ACTION_TOKENS["action_end"]
)

MODEL = None
PROCESSOR = None
CONFIG = None
LOAD_SEC = 0.0


def load_model():
    global MODEL, PROCESSOR, CONFIG, LOAD_SEC
    if MODEL is not None:
        return
    t = time.time()
    from mlx_vlm import load
    from mlx_vlm.utils import load_config
    MODEL, PROCESSOR = load(str(ROOT), lazy=True)
    CONFIG = load_config(str(ROOT))
    LOAD_SEC = time.time() - t
    print(f"[act_server] model loaded in {LOAD_SEC:.1f}s", flush=True)


def infer(frames, instruction, history, max_tokens=96, mode="Adaptive Thinking", temperature=0.0):
    load_model()
    from mlx_vlm import generate

    fs = [str(f) for f in frames]
    for f in fs:
        if not Path(f).exists():
            raise FileNotFoundError(f)
    hist = list(history or [])
    # 不允许用伪造空动作补齐：那会让模型把“自己一直在发空动作”当历史，陷入自回归空循环。
    # 帧 k 对应动作 k-1，所以历史动作数必须恰好是帧数-1。
    if len(hist) != len(fs) - 1:
        raise ValueError(f"history/frames mismatch: {len(hist)} actions for {len(fs)} frames")

    sys_prompt = default_prompt(instruction, mode)
    # The local tokenizer has no Jinja template. Reproduce sash's role and vision
    # delimiters, with one image placeholder per frame and no generic think prefix.
    formatted = f"<|im_start|>system\n{sys_prompt}<|im_end|>\n"
    for i in range(len(fs)):
        formatted += ("<|im_start|>user\n<|vision_start|><|image_pad|><|vision_end|>"
                      "<|im_end|>\n<|im_start|>assistant\n")
        if i < len(hist):
            parse_action(hist[i])
            formatted += hist[i] + "<|im_end|>\n"
    t0 = time.time()
    out = generate(MODEL, PROCESSOR, formatted, fs,
                   max_tokens=max_tokens, temperature=temperature, top_p=0.99 if temperature else 1.0, verbose=False)
    text = out if isinstance(out, str) else out.text
    try:
        action = parse_action(text)
        err = None
    except ValueError as e:
        action, err = None, str(e)
    return {
        "raw": text,
        "action": action,
        "parseError": err,
        "frames": len(fs),
        "inferSec": round(time.time() - t0, 2),
        "loadSec": round(LOAD_SEC, 1),
    }


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print("[http] " + (fmt % args), flush=True)

    def _send(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        self._send(200, {"ok": True, "loaded": MODEL is not None,
                         "loadSec": round(LOAD_SEC, 1)})

    def do_POST(self):
        try:
            n = int(self.headers.get("Content-Length", "0"))
            req = json.loads(self.rfile.read(n) or b"{}")
            if self.path == "/reset":
                return self._send(200, {"ok": True, "note": "stateless: no KV to reset"})
            if self.path != "/act":
                return self._send(404, {"error": "unknown path"})
            frames = req.get("frames") or []
            if not isinstance(frames, list) or not frames:
                return self._send(400, {"error": "frames must be non-empty list"})
            r = worker.submit(infer, frames, req.get("instruction", ""), req.get("history"),
                      int(req.get("maxTokens", 96)), req.get("mode", "Adaptive Thinking"),
                      max(0.0,min(1.0,float(req.get("temperature",0))))).result()
            r["ok"] = True
            self._send(200, r)
        except Exception as e:
            traceback.print_exc()
            self._send(500, {"ok": False, "error": str(e)[:400]})


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8909)
    ap.add_argument("--preload", action="store_true")
    a = ap.parse_args()
    if a.preload:
        worker.submit(load_model).result()
    # One MLX thread owns both model initialization and inference.
    ThreadingHTTPServer(("127.0.0.1", a.port), Handler).serve_forever()
