#!/usr/bin/env python3
"""模型库：扫描本机可用模型 → 选择 → 统一决策接口。

三类来源，界面用同一套结构展示：
  mlx     本地 MLX 权重（Lumine2 · Qwen3.5-9B 视觉），原生输出 6 段动作协议（可直接驱动游戏）
  ollama  Ollama 本地模型；带 vision 的给结构化意图（宿主映射成动作），纯文本的只能看字

CLI（GUI 也走这些命令）：
  python3 models.py list                 # JSON：全部可用模型
  python3 models.py current              # JSON：当前选择
  python3 models.py set <id>             # 切换并落盘
  python3 models.py probe <id>           # 探测可用性（服务/权重）
  python3 models.py ask <id> <图片> "指令"  # 单次决策，返回 thought + action
"""
import argparse
import base64
import json
import re
import time
import urllib.request
from pathlib import Path

SRC = Path(__file__).resolve().parent          # 脚本所在目录（开发态或 .app bundle 内）
ROOT = Path.home() / ".dsh" / "team-game"      # 数据与引擎固定锚在项目目录，不随 bundle 漂移
APP = ROOT / "app"
LUMINE2 = ROOT / "lumine2"
MODELS_DIR = ROOT / "models"
STATE = APP / ".active-model.json"
OLLAMA = "http://127.0.0.1:11434"
ACT = "http://127.0.0.1:8909/act"

INTENT_PROMPT = (
    "你是游戏操作决策器。看清画面后只输出一个 JSON，不要任何解释文字。格式：\n"
    '{"thought":"一句话说明你要做什么","mouse":{"dx":0,"dy":0,"wheel":0},"keys":["W"]}\n'
    "规则：dx/dy 是鼠标相对移动像素，范围 -150..150；wheel 是滚轮格数；"
    "keys 是接下来 33 毫秒内的按键序列，可用的键：W A S D Space Shift Ctrl Enter Esc Tab E Q F R 1 2 3 4 5 0-9；"
    "不用鼠标就把 dx/dy 设 0，不用键盘就给空数组。必须只输出 JSON。"
)


def http_json(url, payload=None, timeout=8):
    data = json.dumps(payload, ensure_ascii=False).encode() if payload is not None else None
    req = urllib.request.Request(url, data=data, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read())


# ---------------------------------------------------------------- 扫描
def ollama_models():
    try:
        d = http_json(f"{OLLAMA}/api/tags", timeout=2)
    except Exception:
        return []
    out = []
    for m in d.get("models", []):
        caps = m.get("capabilities") or []
        if "embedding" in caps:
            continue
        det = m.get("details") or {}
        vision = "vision" in caps
        out.append({
            "id": f"ollama:{m['name']}",
            "name": m["name"],
            "source": "Ollama",
            "kind": "ollama",
            "params": det.get("parameter_size", "?"),
            "quant": det.get("quantization_level", ""),
            "sizeGB": round(m.get("size", 0) / 1e9, 1),
            "vision": vision,
            "drive": "intent" if vision else "none",
            "ready": True,
            "note": "看画面给意图（宿主转动作）" if vision else "纯文本，不能看图",
        })
    return out


def _mlx_weights(path):
    idx = path / "model.safetensors.index.json"
    if idx.exists():
        try:
            return sorted(set(json.loads(idx.read_text())["weight_map"].values()))
        except Exception:
            return []
    return sorted(p.name for p in path.glob("*.safetensors"))


def mlx_models():
    cands = [("lumine2", LUMINE2)]
    if MODELS_DIR.exists():
        for p in sorted(MODELS_DIR.iterdir()):
            if p.is_dir() and (p / "config.json").exists():
                cands.append((p.name, p))
    out = []
    for mid, path in cands:
        cfg_p = path / "config.json"
        if not cfg_p.exists():
            continue
        try:
            cfg = json.loads(cfg_p.read_text())
        except Exception:
            continue
        shards = _mlx_weights(path)
        missing = [s for s in shards if not (path / s).exists()]
        size = sum((path / s).stat().st_size for s in shards if (path / s).exists())
        vision = cfg.get("image_token_id") is not None or "vision_config" in cfg
        arch = (cfg.get("architectures") or ["?"])[0]
        is_lumine = mid == "lumine2"
        out.append({
            "id": f"mlx:{mid}",
            "name": "Lumine2 · Qwen3.5-9B" if is_lumine else mid,
            "source": "MLX 本地",
            "kind": "mlx",
            "path": str(path),
            "params": "9B" if is_lumine else arch,
            "quant": cfg.get("dtype", ""),
            "sizeGB": round(size / 1e9, 1),
            "vision": vision,
            "drive": "native",
            "ready": not missing,
            "note": "原生动作协议，可直接驱动游戏" if not missing else f"权重缺失 {len(missing)} 个分片",
        })
    return out


def list_models():
    return mlx_models() + ollama_models()


def get(cid):
    return next((m for m in list_models() if m["id"] == cid), None)


def current():
    saved = None
    if STATE.exists():
        try:
            saved = json.loads(STATE.read_text()).get("id")
        except Exception:
            saved = None
    if saved:
        m = get(saved)
        if m:
            return m
    models = list_models()
    for m in models:
        if m["kind"] == "mlx" and m.get("ready"):
            return m
    return models[0] if models else None


def set_current(cid):
    m = get(cid)
    if not m:
        raise SystemExit(f"未知模型: {cid}")
    STATE.parent.mkdir(parents=True, exist_ok=True)
    STATE.write_text(json.dumps({"id": cid}, ensure_ascii=False, indent=2))
    return m


def probe(cid):
    m = get(cid)
    if not m:
        return {"id": cid, "ok": False, "error": "未知模型"}
    if m["kind"] == "mlx":
        try:
            h = http_json("http://127.0.0.1:8909/", timeout=2)
            return {"id": cid, "ok": bool(h.get("loaded")), "detail": h,
                    "hint": "服务在跑但未加载权重" if not h.get("loaded") else "已加载"}
        except Exception:
            return {"id": cid, "ok": False, "hint": "推理服务未启动（点「启动模型」）"}
    if m["kind"] == "ollama":
        try:
            h = http_json(f"{OLLAMA}/api/tags", timeout=2)
            names = [x["name"] for x in h.get("models", [])]
            return {"id": cid, "ok": m["name"] in names, "hint": "Ollama 在线"}
        except Exception:
            return {"id": cid, "ok": False, "hint": "Ollama 未运行"}
    return {"id": cid, "ok": False}


# ---------------------------------------------------------------- 决策
def _norm_intent(obj):
    """把模型给的 JSON 意图规范成动作结构；不合法就返回 None。"""
    if not isinstance(obj, dict):
        return None

    def as_int(v, lo=-10000, hi=10000):
        try:
            return max(lo, min(hi, int(float(v))))
        except Exception:
            return 0

    mouse = obj.get("mouse") or {}
    if not isinstance(mouse, dict):
        mouse = {}
    keys = obj.get("keys") or obj.get("key") or []
    if isinstance(keys, str):
        keys = re.split(r"[\s,+]+", keys.strip())
    if not isinstance(keys, list):
        keys = []
    clean = []
    for k in keys[:8]:
        k = str(k).strip()
        if not k:
            continue
        clean.append(k)
    slices = [[k] for k in clean[:6]] if clean else []
    return {
        "thought": str(obj.get("thought", ""))[:200],
        "mouse": {"dx": as_int(mouse.get("dx", 0), -10000, 10000),
                  "dy": as_int(mouse.get("dy", 0), -10000, 10000),
                  "wheel": as_int(mouse.get("wheel", 0), -120, 120)},
        "keys_33ms": slices,
    }


def _parse_json(raw):
    txt = (raw or "").strip()
    try:
        return json.loads(txt)
    except Exception:
        pass
    m = re.search(r"\{.*\}", txt, re.S)
    if m:
        try:
            return json.loads(m.group(0))
        except Exception:
            return None
    return None


def decide_mlx(frames, instruction, history=None, max_tokens=96, mode="Adaptive Thinking", timeout=240):
    payload = {"frames": [str(f) for f in frames], "instruction": instruction,
               "history": history or [], "maxTokens": max_tokens, "mode": mode}
    t0 = time.time()
    d = http_json(ACT, payload, timeout=timeout)
    d["sec"] = round(time.time() - t0, 2)
    d["provider"] = "mlx"
    return d


def decide_ollama(model, frames, instruction, history=None, max_tokens=256, timeout=240):
    imgs = [base64.b64encode(Path(f).read_bytes()).decode() for f in list(frames)[-2:]]
    ctx = ""
    if history:
        ctx = "\n最近动作：" + " | ".join(str(h)[:120] for h in history[-2:])
    payload = {
        "model": model["name"], "stream": False, "format": "json",
        "messages": [
            {"role": "system", "content": INTENT_PROMPT},
            {"role": "user", "content": instruction + ctx, "images": imgs},
        ],
        "options": {"temperature": 0, "num_predict": max_tokens},
    }
    t0 = time.time()
    d = http_json(f"{OLLAMA}/api/chat", payload, timeout=timeout)
    raw = (d.get("message") or {}).get("content", "") or ""
    action = _norm_intent(_parse_json(raw))
    return {"ok": True, "provider": "ollama", "model": model["name"], "raw": raw,
            "action": action, "parseError": None if action else "无法解析为 JSON 动作",
            "sec": round(time.time() - t0, 2)}


def decide(model, frames, instruction, history=None, max_tokens=96, mode="Adaptive Thinking"):
    if model is None:
        raise ValueError("没有可用模型")
    if model["kind"] == "mlx":
        return decide_mlx(frames, instruction, history, max_tokens, mode)
    if model["kind"] == "ollama" and model.get("vision"):
        return decide_ollama(model, frames, instruction, history, max_tokens=max(max_tokens, 256))
    raise ValueError(f"{model['name']} 不能看图，无法参与游戏决策")


# ---------------------------------------------------------------- CLI
def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("action", choices=["list", "current", "set", "probe", "ask"])
    ap.add_argument("args", nargs="*")
    a = ap.parse_args()
    if a.action == "list":
        print(json.dumps(list_models(), ensure_ascii=False))
        return 0
    if a.action == "current":
        m = current()
        print(json.dumps(m, ensure_ascii=False))
        return 0 if m else 1
    if a.action == "set":
        if not a.args:
            raise SystemExit("用法: models.py set <id>")
        print(json.dumps(set_current(a.args[0]), ensure_ascii=False))
        return 0
    if a.action == "probe":
        cid = a.args[0] if a.args else (current() or {}).get("id")
        print(json.dumps(probe(cid), ensure_ascii=False))
        return 0
    if a.action == "ask":
        if len(a.args) < 2:
            raise SystemExit("用法: models.py ask <id> <图片> <指令>")
        m = get(a.args[0])
        r = decide(m, [a.args[1]], a.args[2])
        print(json.dumps(r, ensure_ascii=False))
        return 0
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
