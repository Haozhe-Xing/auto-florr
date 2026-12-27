"""Check paired renders and count actual browser rewards, including missed actions."""
import json
import math
import argparse
from pathlib import Path
from statistics import mean, median

from PIL import Image, ImageChops

GAMES = ("star", "orchard", "switch", "harbor")


def field(folder, row):
    x, y = row["origin"]
    with Image.open(folder / (row["index"] + ".png")) as im:
        if list(im.size) != row["size"]:
            raise ValueError("Screenshot scale mismatch")
        return im.crop((x - 449, y - 254, x + 449, y + 254))


def score(arm, paired_browser=False):
    actions = json.loads(Path(arm + ".json").read_text())
    hits = dict.fromkeys(GAMES, 0)
    errors = []
    seen = set()
    presses = false = negatives = moves = 0
    for split in ("eval", "blank"):
        src, dst = Path(split), Path(arm + "_" + split)
        for game in GAMES:
            file = game + ".json"
            for ref, row in zip(
                json.loads((src / file).read_text()),
                json.loads((dst / file).read_text()),
                strict=True,
            ):
                idx = ref["index"]
                if idx in seen or any(
                    row[k] != ref[k]
                    for k in ("index", "target", "size", "origin", "game")
                ):
                    raise ValueError("Unpaired scene " + idx)
                seen.add(idx)
                cmd = actions[idx]
                render = Path("base_" + split) if paired_browser else src
                diff = ImageChops.difference(field(render, ref), field(dst, row))
                if (
                    row.get("command") != cmd
                    or max(hi for lo, hi in diff.getextrema()) > 1
                ):
                    raise ValueError("Action or field mismatch " + idx)
                press = bool(cmd and cmd["press"])
                hit = row["after"] == row["before"] + 1
                if hit != row["hit"] or (hit and not press):
                    raise ValueError("Invalid reward " + idx)
                if split == "blank":
                    if row["target"] or hit:
                        raise ValueError("Unexpected target " + idx)
                    false += press
                    negatives += 1
                    continue
                hits[game] += hit
                presses += press
                moves += bool(cmd)
                pos = [cmd["x"], cmd["y"]] if cmd else row["origin"]
                errors.append(math.dist(row["target"][:2], pos))
    if set(actions) != seen:
        raise ValueError("Incomplete replay")
    total = sum(hits.values())
    return dict(
        hits=total,
        games=hits,
        targets=len(errors),
        moves=moves,
        presses=presses,
        false_presses=false,
        blanks=negatives,
        mean_px=round(mean(errors), 2),
        median_px=round(median(errors), 2),
        f1=round(2 * total / (len(errors) + presses + false), 4),
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--chrome", action="store_true")
    args = parser.parse_args()
    metrics = {
        arm: score(arm, paired_browser=args.chrome)
        for arm in ("base", "head", "merger")
    }
    Path("metrics.json").write_text(json.dumps(metrics, indent=2))
    print(metrics)
