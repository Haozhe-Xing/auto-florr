"""Run original Lumine2 action generation using the same 4-bit base as MC."""
import json, sys, time
from pathlib import Path
from PIL import Image
import mlx.core as mx
import mlx.nn as nn
from mlx_vlm import load, generate
from limits import check

root = Path.home() / ".dsh/team-game/lumine2"
sys.path.insert(0, str(root))
from mini_demo import default_prompt, parse_action


class Last(nn.Module):
    def __init__(self, head):
        super().__init__()
        self.head = head

    def __call__(self, x):
        return self.head(x[:, -1:, :])


def main():
    mx.set_memory_limit(12 * 2**30)
    mx.set_cache_limit(128 * 2**20)
    m, p = load(str(root), lazy=True)
    lm = m.language_model
    for layer in lm.model.layers:
        nn.quantize(
            layer,
            bits=4,
            group_size=64,
            class_predicate=lambda k, v: isinstance(v, nn.Linear)
            and v.weight.shape[-1] % 64 == 0,
        )
        mx.eval(layer.parameters())
    lm.lm_head = Last(nn.QuantizedLinear.from_linear(lm.lm_head, bits=8, group_size=64))
    m.eval()
    mx.eval(m.parameters())
    goals = {
        "star": "单击金色星星",
        "orchard": "单击橙色果实",
        "switch": "单击青色发亮开关",
        "harbor": "按住左键把白色船拖入绿色港口",
    }
    actions = {}
    for split in ("eval", "blank"):
        for game, goal in goals.items():
            for r in json.loads((Path(split) / (game + ".json")).read_text()):
                check(mx.get_peak_memory() / 2**30)
                name = r["index"]
                x, y = r["origin"]
                instruction = (
                    f'{goal}，没有目标时不操作。鼠标位于({x},{y})，视口尺寸{r["size"]}，输出相对位移，点击或拖动要使用 LB。'
                )
                prompt = (
                    "<|im_start|>system\n"
                    + default_prompt(instruction, "Instant")
                    + "<|im_end|>\n<|im_start|>user\n<|vision_start|><|image_pad|><|vision_end|><|im_end|>\n<|im_start|>assistant\n"
                )
                image = Image.open(Path(split) / (name + ".png")).convert("RGB")
                image.thumbnail((768, 448))
                start = time.monotonic()
                out = generate(
                    m, p, prompt, [image], temperature=0.0, max_tokens=64, verbose=False
                )
                seconds = time.monotonic() - start
                command = None
                try:
                    a = parse_action(out.text)
                    keys = set(sum(a["keys_33ms"], []))
                    dx, dy = a["mouse"]["dx"], a["mouse"]["dy"]
                    if (
                        not keys - {"LB"}
                        and (dx or dy or keys)
                        and not a["mouse"]["wheel"]
                    ):
                        command = dict(
                            x=max(1, min(r["size"][0] - 1, x + dx)),
                            y=max(1, min(r["size"][1] - 1, y + dy)),
                            press="LB" in keys,
                        )
                except ValueError:
                    pass
                actions[name] = command
                print(name, round(seconds, 3), command, flush=True)
                Path("base.json").write_text(json.dumps(actions))
                check(mx.get_peak_memory() / 2**30)


if __name__ == "__main__":
    main()
