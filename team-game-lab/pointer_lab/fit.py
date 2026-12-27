"""Train a spatial pointer readout, optionally adapting the Lumine2 visual merger."""
import json, random
from pathlib import Path
import mlx.core as mx
import mlx.nn as nn
from mlx.optimizers import AdamW
from mlx_vlm import load
from mlx_vlm.utils import prepare_inputs
from PIL import Image
from limits import check

GRID = (24, 15)
ROOT = Path.home() / ".dsh/team-game/lumine2"
GAMES = ("star", "orchard", "switch", "harbor")


def guard():
    check(mx.get_peak_memory() / 2**30)


def init():
    mx.set_memory_limit(12 * 2**30)
    mx.set_cache_limit(128 * 2**20)
    model, processor = load(str(ROOT), lazy=True)
    tower = model.vision_tower
    tower.eval()
    out = tower.merger.linear_fc2
    tower.merger.linear_fc2 = nn.Identity()
    return tower, out, processor, model.config.image_token_index


def extract(encoder, path):
    tower, project, p, token = encoder
    image = Image.open(path).convert("RGB").resize((GRID[0] * 32, GRID[1] * 32))
    inp = prepare_inputs(
        p,
        images=[image],
        prompts=["<|vision_start|><|image_pad|><|vision_end|>"],
        image_token_index=token,
        add_special_tokens=False,
    )
    grid = inp["image_grid_thw"]
    assert grid.tolist() == [[1, 2 * GRID[1], 2 * GRID[0]]], grid
    h, _ = tower(inp["pixel_values"].astype(tower.patch_embed.proj.weight.dtype), grid)
    z = project(h)
    mx.eval(h, z)
    return h, z


def rms(x):
    return x * mx.rsqrt(mx.mean(x * x, axis=-1, keepdims=True) + 1e-6)


def forward(params, h, z):
    z = z.astype(mx.float32)
    if "A" in params:
        z = z + (h.astype(mx.float32) @ params["A"]) @ params["B"]
    result = rms(z) @ params["W"] + params["bias"]
    # Keep the regression gradient small. Clipping during training locked offsets at corners.
    return result[..., 0], result[..., 1:] / 16


def train(cache, adapt):
    mx.random.seed(53)
    rng = random.Random(53)
    h, z, labels, offsets = cache
    params = dict(
        W=mx.random.normal((z.shape[-1], 3)) * 0.001, bias=mx.array([-5.0, 0.0, 0.0])
    )
    if adapt:
        params.update(
            A=mx.random.normal((h.shape[-1], 8)) * 0.01, B=mx.zeros((8, z.shape[-1]))
        )
    opt = AdamW(learning_rate=0.0007)

    def loss(params, indices):
        logits, pred = forward(params, h[indices], z[indices])
        target = labels[indices]
        scores = mx.concatenate([logits, mx.zeros((len(indices), 1))], axis=-1)
        ce = nn.losses.cross_entropy(scores, target, reduction="mean")
        selected = pred[mx.arange(len(indices)), mx.minimum(target, pred.shape[1] - 1)]
        return ce + 3 * mx.mean(
            mx.square(selected - offsets[indices]) * (target < pred.shape[1])[:, None]
        )

    step = mx.value_and_grad(loss)
    order = list(range(len(labels)))
    for e in range(16):
        guard()
        rng.shuffle(order)
        losses = []
        for i in range(0, len(order), 12):
            v, g = step(params, mx.array(order[i : i + 12]))
            params = opt.apply_gradients(g, params)
            mx.eval(params, opt.state)
            losses.append(v.item())
        if not all(0 <= v < 200 for v in losses):
            raise RuntimeError("training diverged")
        if e % 3 == 0:
            print(
                "merger" if adapt else "head",
                e + 1,
                round(sum(losses) / len(losses), 4),
                flush=True,
            )
    return params


def labels(row):
    w, h = GRID
    if row["target"] is None:
        return w * h, [0.0, 0.0]
    assert row["hit"]
    x, y = (t / s * n for t, s, n in zip(row["target"], row["size"], GRID))
    return int(y) * w + int(x), [x % 1 - 0.5, y % 1 - 0.5]


def predict(model, features, size):
    score, offset = forward(model, *features)
    best = score.argmax().item()
    if score[best].item() <= 0:
        return None
    x, y = mx.clip(offset[best], -0.5, 0.5).tolist()
    row, col = divmod(best, GRID[0])
    return dict(
        x=max(1, min(size[0] - 1, round((col + 0.5 + x) * size[0] / GRID[0]))),
        y=max(1, min(size[1] - 1, round((row + 0.5 + y) * size[1] / GRID[1]))),
        press=True,
    )


def records(splits):
    for name in splits:
        for game in GAMES:
            for row in json.loads((Path(name) / (game + ".json")).read_text()):
                yield row, Path(name) / (row["index"] + ".png")


def main():
    guard()
    enc = init()
    data = []
    for r, path in records(["train", "negatives"]):
        if len(data) % 8 == 0:
            print("features", len(data), flush=True)
            guard()
        data.append((*extract(enc, path), *labels(r)))
    h, z, y, d = zip(*data)
    cache = mx.stack(h), mx.stack(z), mx.array(y), mx.array(d)
    mx.eval(*cache)
    del h, z, data
    models = {}
    for name, adapt in [("head", False), ("merger", True)]:
        models[name] = train(cache, adapt)
        mx.save_safetensors(
            name + ".safetensors",
            models[name],
            metadata={
                "base": "Lumine2 BF16 visual merger.linear_fc2",
                "grid": "24x15",
                "readout": "pointer_lab/fit.py",
            },
        )
    del cache
    mx.clear_cache()
    actions = {k: {} for k in models}
    for r, path in records(["eval", "blank"]):
        guard()
        features = extract(enc, path)
        for name, model in models.items():
            actions[name][r["index"]] = predict(model, features, r["size"])
    for name, predictions in actions.items():
        Path(name + ".json").write_text(json.dumps(predictions))
    guard()


if __name__ == "__main__":
    main()
