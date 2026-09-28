#!/usr/bin/env python3
"""
Download Qwen3-VL-8B-Instruct from ModelScope into the local data layer.

HuggingFace is unreachable from this sandbox (connection timeout); ModelScope's
/resolve/master/ file CDN is reachable, so we use the modelscope SDK.

Output dir (default): <EGO_RUNS_DIR 或仓库内 florr-runs>/models/Qwen3-VL-8B-Instruct
"""
import os
import argparse

REPO = os.environ.get("EGO_REPO") or os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))

DEFAULT_OUT = os.environ.get("EGO_RUNS_DIR", os.path.join(REPO, "florr-runs")) + "/models/Qwen3-VL-8B-Instruct"
MODEL_ID = "Qwen/Qwen3-VL-8B-Instruct"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model-id", default=MODEL_ID)
    ap.add_argument("--local-dir", default=DEFAULT_OUT)
    args = ap.parse_args()

    from modelscope import snapshot_download

    path = snapshot_download(args.model_id, local_dir=args.local_dir, revision="master")
    print(f"[download] done -> {path}")


if __name__ == "__main__":
    main()
