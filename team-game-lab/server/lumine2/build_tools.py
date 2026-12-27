#!/usr/bin/env python3
"""根据 Lumine2 模型配置 + 官方动作协议，生成网页操控工具清单 tools.json。

来源全部读取真实文件，不手写常量：
  - config.json                      模型架构 / 词表 / 视觉配置
  - src/.../action_protocol.py       OBS_FPS / ACTION_FPS / NUM_CHUNK / 键白名单 / 位移上限

用法：
  ~/modelscope-env/bin/python build_tools.py
"""
import json, sys, datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent
PROTO = ROOT / "src/Lumine2-main/client/lumine2_client/model/action_protocol.py"
sys.path.insert(0, str(PROTO.parent))
import action_protocol as AP  # noqa: E402


def build():
    cfg = json.loads((ROOT / "config.json").read_text(encoding="utf-8"))
    tc = cfg.get("text_config", {})
    vc = cfg.get("vision_config", {})
    keys = sorted(AP.FORMAT_MAPPING.keys())
    chunk_ms = round(1000 / AP.ACTION_FPS, 3)
    obs_ms = round(1000 / AP.OBS_FPS, 3)

    model = {
        "name": "Lumine2 / " + (cfg.get("architectures") or [cfg.get("model_type")])[0],
        "modelType": cfg.get("model_type"),
        "architectures": cfg.get("architectures"),
        "hiddenSize": tc.get("hidden_size"),
        "vocabSize": tc.get("vocab_size"),
        "vision": {"hiddenSize": vc.get("hidden_size"), "depth": vc.get("depth"),
                   "patchSize": vc.get("patch_size"), "mergeSize": vc.get("spatial_merge_size")},
        "weightDir": str(ROOT),
    }
    protocol = {
        "obsFps": AP.OBS_FPS, "actionFps": AP.ACTION_FPS,
        "numChunk": AP.NUM_CHUNK, "chunkMs": chunk_ms, "obsMs": obs_ms,
        "maxMouseDelta": AP.MAX_MOUSE_DELTA, "maxWheelDelta": AP.MAX_WHEEL_DELTA,
        "actionTokens": ["<|action_start|>", "<|action_sep|>", "<|action_end|>",
                         "<|thought_start|>", "<|thought_end|>"],
    }

    def schema(props, required):
        return {"type": "object", "properties": props, "required": required, "additionalProperties": False}

    tools = [
        {
            "name": "mouse_delta",
            "source": "model",
            "description": "模型 dx/dy 总量按官方 split_evenly 摊到 6 个 33ms 切片；执行时相对位移→浏览器绝对坐标。",
            "schema": schema({"dx": {"type": "integer", "minimum": -AP.MAX_MOUSE_DELTA, "maximum": AP.MAX_MOUSE_DELTA},
                              "dy": {"type": "integer", "minimum": -AP.MAX_MOUSE_DELTA, "maximum": AP.MAX_MOUSE_DELTA},
                              "slice": {"type": "integer", "minimum": 0, "maximum": AP.NUM_CHUNK - 1}}, ["dx", "dy", "slice"]),
        },
        {
            "name": "mouse_wheel",
            "source": "model",
            "description": "模型 wheel 总量（|wheel|<=120），切片同 split_evenly。",
            "schema": schema({"clicks": {"type": "integer", "minimum": -AP.MAX_WHEEL_DELTA, "maximum": AP.MAX_WHEEL_DELTA},
                              "slice": {"type": "integer", "minimum": 0, "maximum": AP.NUM_CHUNK - 1}}, ["clicks", "slice"]),
        },
        {
            "name": "mouse_button",
            "source": "model",
            "description": "LB/RB/MB 在对应 33ms 切片按下并松开；网页上 LB 映射为一次 click。",
            "schema": schema({"button": {"enum": ["LB", "RB", "MB"]},
                              "slice": {"type": "integer", "minimum": 0, "maximum": AP.NUM_CHUNK - 1}}, ["button", "slice"]),
        },
        {
            "name": "key_tap",
            "source": "model",
            "description": f"单键在 33ms 切片内 down→up；键名必须来自模型协议的 {len(keys)} 键白名单。",
            "schema": schema({"key": {"enum": keys},
                              "slice": {"type": "integer", "minimum": 0, "maximum": AP.NUM_CHUNK - 1}}, ["key", "slice"]),
        },
        {
            "name": "click_at",
            "source": "host",
            "description": "宿主补齐：按绝对视口像素点击。模型说要点按钮却不出 LB 时，由 DOM/坐标探测补齐入口动作。",
            "schema": schema({"x": {"type": "number"}, "y": {"type": "number"},
                              "label": {"type": "string"}}, ["x", "y"]),
        },
        {
            "name": "key_press",
            "source": "host",
            "description": "宿主补齐：单键按下（v2 的离散按键通道）。",
            "schema": schema({"key": {"type": "string"}}, ["key"]),
        },
        {
            "name": "drag",
            "source": "host",
            "description": "宿主补齐：分步拖拽（v2 已验证 12 步 + settle 的画布拖拽序列）。",
            "schema": schema({"from": {"type": "object"}, "to": {"type": "object"},
                              "steps": {"type": "integer", "default": 12}}, ["from", "to"]),
        },
        {
            "name": "hold",
            "source": "host",
            "description": "宿主补齐：按下→等待→松开（长按）。",
            "schema": schema({"x": {"type": "number"}, "y": {"type": "number"},
                              "ms": {"type": "integer", "default": 300}}, ["x", "y"]),
        },
        {
            "name": "type",
            "source": "host",
            "description": "宿主补齐：输入文本（typing 通道）。",
            "schema": schema({"text": {"type": "string"}}, ["text"]),
        },
    ]

    out = {
        "generatedAt": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
        "model": model,
        "protocol": protocol,
        "keys": {"count": len(keys), "allowed": keys,
                 "mapping": {k: AP.FORMAT_MAPPING[k] for k in keys}},
        "tools": tools,
        "mapping": {
            "model dx/dy/wheel/keys_33ms[6]": ["mouse_delta", "mouse_wheel", "mouse_button", "key_tap"],
            "v2 pointer/keys/typing + drag/hold": ["click_at", "key_press", "drag", "hold", "type"],
        },
        "limitations": [
            "模型输出的是相对位移；网页菜单需要绝对落点，入口用 host.click_at 补齐。",
            "官方 5Hz/200ms；本机 MLX 4-35s/步，不可用于实时连续闭环。",
        ],
    }
    p = ROOT / "tools.json"
    p.write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"wrote {p}: {len(tools)} tools, {len(keys)} keys, "
          f"{obs_ms}ms obs / {chunk_ms}ms x{AP.NUM_CHUNK} action")


if __name__ == "__main__":
    build()
