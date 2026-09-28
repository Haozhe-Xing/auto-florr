#!/usr/bin/env python3
"""
Convert ego-game-runs deck annotations into a multimodal SFT dataset for
Qwen3-VL fine-tuning (region classification: deck box regression as JSON).

Input : <EGO_RUNS_DIR 或仓库内 florr-runs>/{train,val}.jsonl
        each line: {frame, target:{regions:[{name,box}]}, ...}
        (frame is a filename under <data-dir>/florr.io/<frame>)

Output: <out-dir>/{train,val}.json   (one JSON object per line)
        each line: {
          "messages": [
            {"role":"user","content":[{"type":"image","image":"<abs path>"},
                                      {"type":"text","text":"<PROMPT>"}]},
            {"role":"assistant","content":[{"type":"text","text":"<target json>"}]}
          ],
          "images": ["<abs path>"]
        }

The training script (train_lora.py) reads these directly.
"""
import json
import os
import argparse

REPO = os.environ.get("EGO_REPO") or os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))

DATA_DEFAULT = os.environ.get("EGO_RUNS_DIR", os.path.join(REPO, "florr-runs"))

PROMPT = (
    "这是一张 florr.io 游戏画面的截图。请识别画面中的卡组（deck）区域，"
    "输出其归一化边界框 [x1, y1, x2, y2]（坐标范围 0~1，以画面左上角为原点）。"
    "只输出 JSON，不要任何多余文字："
    '{"regions":[{"name":"deck","box":[x1,y1,x2,y2]}]}'
)


def build_record(rec, data_dir):
    frame = rec.get("frame")
    if not frame:
        return None
    img = os.path.join(data_dir, "florr.io", frame)
    if not os.path.exists(img):
        return None
    target = rec.get("target")
    if not target:
        return None
    answer = json.dumps(target, ensure_ascii=False)
    messages = [
        {
            "role": "user",
            "content": [
                {"type": "image", "image": img},
                {"type": "text", "text": PROMPT},
            ],
        },
        {
            "role": "assistant",
            "content": [{"type": "text", "text": answer}],
        },
    ]
    return {"messages": messages, "images": [img]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data-dir", default=DATA_DEFAULT)
    ap.add_argument("--out-dir", default=os.path.join(DATA_DEFAULT, "finetune"))
    ap.add_argument("--train-src", default="train.jsonl")
    ap.add_argument("--val-src", default="val.jsonl")
    args = ap.parse_args()

    os.makedirs(args.out_dir, exist_ok=True)
    summary = []
    for split, src_name in (("train", args.train_src), ("val", args.val_src)):
        src = os.path.join(args.data_dir, src_name)
        if not os.path.exists(src):
            print(f"[warn] missing {src}, skip")
            continue
        out = []
        skipped = 0
        with open(src) as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                rec = json.loads(line)
                r = build_record(rec, args.data_dir)
                if r is None:
                    skipped += 1
                    continue
                out.append(r)
        dst = os.path.join(args.out_dir, f"{split}.json")
        with open(dst, "w") as f:
            for r in out:
                f.write(json.dumps(r, ensure_ascii=False) + "\n")
        summary.append(f"{split}: wrote {len(out)} -> {dst} (skipped {skipped})")
    print("\n".join(summary))


if __name__ == "__main__":
    main()
