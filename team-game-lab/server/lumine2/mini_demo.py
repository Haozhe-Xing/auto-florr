#!/usr/bin/env python3
"""Lumine2 最小推理 demo（本机 MLX，无 CUDA server）。

输入：一张游戏截图 + 一句任务指令
输出：模型原始 token 串 + 解析出的 6 段键鼠动作

用法（用 modelscope-env 的 python）：
  ~/modelscope-env/bin/python mini_demo.py <截图路径> "<任务指令>" [--max-tokens 80]

来源：
- 架构/权重：https://huggingface.co/LumineResearch/Lumine2 (arXiv:2612.02332)
- prompt 模板：server/sash/assets/default_prompt.txt（随仓库下载在 src/Lumine2-main/）
- 动作解析：server/sash/protocol/action_validation.py
"""
import sys, os, re, argparse, json
from pathlib import Path

ROOT = Path(__file__).resolve().parent
MODEL = ROOT  # 权重与 tokenizer 都在本目录
sys.path.insert(0, str(ROOT))
# 键白名单必须从官方协议读，不手写：手写版曾漏 LALT/LCTRL/LSHIFT（86 vs 89）。
PROTO_DIR = ROOT / "src/Lumine2-main/client/lumine2_client/model"
if PROTO_DIR.exists():
    sys.path.insert(0, str(PROTO_DIR))

ACTION_TOKENS = {
    "thought_start": "<|thought_start|>", "thought_end": "<|thought_end|>",
    "action_start": "<|action_start|>", "action_end": "<|action_end|>",
    "action_sep": "<|action_sep|>",
}
try:
    import action_protocol as _ap
    VALID_KEYS = set(_ap.FORMAT_MAPPING)          # 89 键，与官方 parse_output 完全一致
except ImportError:
    VALID_KEYS = set("LB RB MB LALT LCTRL LSHIFT Zero One Two Three Four Five Six Seven Eight Nine "
                     "A B C D E F G H I J K L M N O P Q R S T U V W X Y Z "
                     "F1 F2 F3 F4 F5 F6 F7 F8 F9 F10 F11 F12 "
                     "Caps Esc Escape Alt Ctrl Shift RAlt RCtrl RShift Space Tab "
                     "Backspace Enter PrintScreen Insert Delete PageUp PageDown "
                     "End Home Left Up Right Down ; = , - . / ` [ \\ ] '".split())


def parse_action(text):
    """复刻官方 action_validation.parse_output 的核心：抽 thought + 6 段动作。"""
    a, b = text.find(ACTION_TOKENS["action_start"]), text.find(ACTION_TOKENS["action_end"])
    if a < 0 or b < 0:
        raise ValueError("无 <|action_start|>...<|action_end|> 动作块")
    thought = ""
    ts, te = text.find(ACTION_TOKENS["thought_start"]), text.find(ACTION_TOKENS["thought_end"])
    if 0 <= ts < a and te > ts:
        thought = text[ts + len(ACTION_TOKENS["thought_start"]):te]
    body = text[a + len(ACTION_TOKENS["action_start"]):b].strip()
    parts = body.split(ACTION_TOKENS["action_sep"])
    # 官方允许 1..6 个键盘切片（缺的切片补空，但 dx/dy 仍摊满 6 段）
    if not (2 <= len(parts) <= 7):
        raise ValueError(f"动作段数 {len(parts)} 不在 2..7")
    head = parts[0].split()
    if len(head) != 3:
        raise ValueError(f"鼠标头 {parts[0]!r} 不是 dx dy wheel")
    dx, dy, wheel = map(int, head)
    if abs(dx) > 10000 or abs(dy) > 10000 or abs(wheel) > 120:
        raise ValueError("dx/dy/wheel 超出官方上限")
    slices = []
    for chunk in parts[1:]:
        keys = chunk.split()
        bad = [k for k in keys if k not in VALID_KEYS]
        if bad:
            raise ValueError(f"非法按键 {bad}（合法词表 {len(VALID_KEYS)} 键）")
        slices.append(keys)
    while len(slices) < 6:
        slices.append([])
    return {"thought": thought, "mouse": {"dx": dx, "dy": dy, "wheel": wheel}, "keys_33ms": slices}


def default_prompt(instruction, mode="Adaptive Thinking"):
    tpl = ROOT / "src/Lumine2-main/server/sash/assets/default_prompt.txt"
    if tpl.exists():
        return tpl.read_text(encoding="utf-8").replace("<thinking_mode>", mode).replace("<instruction>", instruction)
    # 内嵌兜底（与官方 default_prompt.txt 同构的精简版）
    return f"""你是熟练的 PC 玩家，看屏幕用键鼠操作。每 200ms 一帧，规划接下来 200ms 的动作（6 个 33ms 切片）。
运行模式：{mode}
目标：{instruction}
输出格式：Instant 或无需思考时 <|action_start|>dx dy wheel<|action_sep|>k1<|action_sep|>k2<|action_sep|>k3<|action_sep|>k4<|action_sep|>k5<|action_sep|>k6<|action_end|>；需要思考时前面加 <|thought_start|>思考<|thought_end|>。
只输出符合条件的纯字符串，不换行、不解释。"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("image")
    ap.add_argument("instruction")
    ap.add_argument("--max-tokens", type=int, default=96)
    ap.add_argument("--mode", default="Adaptive Thinking")
    args = ap.parse_args()

    from mlx_vlm import load, generate
    from mlx_vlm.prompt_utils import apply_chat_template
    from mlx_vlm.utils import load_config

    print(f"[*] 加载模型 {MODEL} ...", flush=True)
    model, processor = load(str(MODEL), lazy=True)
    config = load_config(str(MODEL))

    sys_prompt = default_prompt(args.instruction, args.mode)
    # 官方 server 每轮只发 system + 当前帧（历史由 SASH/KV cache 维护）
    messages = [
        {"role": "system", "content": sys_prompt},
        {"role": "user", "content": [{"type": "image", "image": args.image}]},
    ]
    formatted = apply_chat_template(processor, config, messages, add_generation_prompt=True,
                                    num_images=1)
    print(f"[*] prompt 长度 {len(formatted)} 字符，开始生成 ...", flush=True)
    out = generate(model, processor, formatted, args.image,
                   max_tokens=args.max_tokens, temp=0.0, verbose=False)
    text = out if isinstance(out, str) else out.text  # GenerationResult.text
    print("\n=== 原始输出 ===")
    print(text)
    print("\n=== 解析动作 ===")
    try:
        print(json.dumps(parse_action(text), ensure_ascii=False, indent=2))
    except ValueError as e:
        print("解析失败:", e)
        print("（这本身是有效结论：说明 MLX 直连路径下格式/解码与官方 server 不等价）")


if __name__ == "__main__":
    main()
