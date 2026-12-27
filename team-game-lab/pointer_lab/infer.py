"""Load saved visual adapters and measure warm per-frame inference."""
import json
from pathlib import Path
from time import monotonic

import mlx.core as mx
from fit import extract, guard, init, predict, records


def main():
    guard()
    encoder = init()
    for arm in ("head", "merger"):
        weights = mx.load(arm + ".safetensors")
        answers = {}
        times = []
        for row, path in records(("eval", "blank")):
            guard()
            start = monotonic()
            features = extract(encoder, path)
            answers[row["index"]] = predict(weights, features, row["size"])
            times.append(round(monotonic() - start, 4))
        Path(arm + ".json").write_text(json.dumps(answers))
        Path(arm + ".times.json").write_text(json.dumps(times))
    guard()


if __name__ == "__main__":
    main()
