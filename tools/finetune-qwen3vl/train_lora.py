#!/usr/bin/env python3
"""
LoRA fine-tune of Qwen3-VL-8B-Instruct for florr.io deck region classification.

Runs locally on Apple Silicon (MPS) or CPU. No CUDA/bitsandbytes needed:
we load the model in float32 (fits in the 256 GB unified memory of an M3 Ultra)
and train a small LoRA adapter.

Usage:
  # smoke test (2 steps, no save) to prove the pipeline runs
  python train_lora.py --model-dir <base> --smoke

  # real training
  python train_lora.py --model-dir <base> --out-dir ./qwen3vl-deck-lora \
      --epochs 6 --per-device-batch-size 1 --grad-accum 4 --lr 2e-4 --rank 16
"""
import argparse
import json
import os
import sys

import torch
from PIL import Image
from torch.utils.data import Dataset

REPO = os.environ.get("EGO_REPO") or os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))

# MPS robustness: fall back to CPU for any op not implemented on Metal.
os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")

PROMPT = (
    "这是一张 florr.io 游戏画面的截图。请识别画面中的卡组（deck）区域，"
    "输出其归一化边界框 [x1, y1, x2, y2]（坐标范围 0~1，以画面左上角为原点）。"
    "只输出 JSON，不要任何多余文字："
    '{"regions":[{"name":"deck","box":[x1,y1,x2,y2]}]}'
)


def pick_device(req):
    if req != "auto":
        return torch.device(req)
    if torch.backends.mps.is_available():
        return torch.device("mps")
    return torch.device("cpu")


class DeckSFT(Dataset):
    def __init__(self, path):
        self.rows = []
        with open(path) as f:
            for line in f:
                line = line.strip()
                if line:
                    self.rows.append(json.loads(line))

    def __len__(self):
        return len(self.rows)

    def __getitem__(self, i):
        return self.rows[i]


class Collator:
    def __init__(self, processor, device):
        self.processor = processor
        self.device = device

    def _proc(self, text, image):
        return self.processor(
            text=text, images=image, return_tensors="pt", padding=False
        )

    def __call__(self, batch):
        input_ids, attn, labels, pix, grid, mtids = [], [], [], [], [], []
        for ex in batch:
            messages = ex["messages"]
            user_msg, asst_msg = messages[0], messages[1]
            image = Image.open(ex["images"][0]).convert("RGB")

            full_text = self.processor.apply_chat_template(
                messages, tokenize=False, add_generation_prompt=False
            )
            prompt_text = self.processor.apply_chat_template(
                [user_msg], tokenize=False, add_generation_prompt=True
            )
            full = self._proc(full_text, image)
            prompt = self._proc(prompt_text, image)

            ids = full["input_ids"][0]
            lab = ids.clone()
            plen = prompt["input_ids"].shape[1]
            if plen > ids.shape[0]:
                plen = ids.shape[0]
            lab[:plen] = -100  # mask the prompt, train only on the answer

            input_ids.append(ids)
            attn.append(full["attention_mask"][0])
            labels.append(lab)
            pix.append(full["pixel_values"])
            grid.append(full["image_grid_thw"])
            mtids.append(full["mm_token_type_ids"][0])

        # pad to max length in batch (batch=1 in practice; safe either way)
        maxlen = max(t.shape[0] for t in input_ids)
        pad_id = self.processor.tokenizer.pad_token_id or 0

        def pad1d(t):
            if t.shape[0] < maxlen:
                return torch.cat([t, torch.full((maxlen - t.shape[0],), pad_id, dtype=t.dtype)])
            return t

        def padlab(t):
            if t.shape[0] < maxlen:
                return torch.cat([t, torch.full((maxlen - t.shape[0],), -100, dtype=t.dtype)])
            return t

        def padmtid(t):
            if t.shape[0] < maxlen:
                return torch.cat([t, torch.full((maxlen - t.shape[0],), 0, dtype=t.dtype)])
            return t

        out = {
            "input_ids": torch.stack([pad1d(t) for t in input_ids]),
            "attention_mask": torch.stack([pad1d(t) for t in attn]),
            "labels": torch.stack([padlab(t) for t in labels]),
            "pixel_values": torch.cat(pix, dim=0),
            "image_grid_thw": torch.cat(grid, dim=0),
            "mm_token_type_ids": torch.stack([padmtid(t) for t in mtids]),
        }
        return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--model-dir", required=True, help="Qwen3-VL-8B base dir")
    ap.add_argument("--data-dir", default=os.environ.get("EGO_RUNS_DIR", os.path.join(REPO, "florr-runs")) + "/finetune")
    ap.add_argument("--out-dir", default="./qwen3vl-deck-lora")
    ap.add_argument("--epochs", type=float, default=6)
    ap.add_argument("--per-device-batch-size", type=int, default=1)
    ap.add_argument("--grad-accum", type=int, default=4)
    ap.add_argument("--lr", type=float, default=2e-4)
    ap.add_argument("--rank", type=int, default=16)
    ap.add_argument("--alpha", type=int, default=32)
    ap.add_argument("--device", default="auto")
    ap.add_argument("--logging-steps", type=int, default=5)
    ap.add_argument("--max-steps", type=int, default=-1, help="-1 = use epochs")
    ap.add_argument("--smoke", action="store_true", help="2-step dry run, no save")
    args = ap.parse_args()

    device = pick_device(args.device)
    print(f"[device] {device}  (mps_available={torch.backends.mps.is_available()})")

    from transformers import AutoModelForImageTextToText, AutoProcessor, TrainingArguments
    from transformers.trainer import Trainer
    from peft import LoraConfig, get_peft_model, TaskType

    dtype = torch.float32  # MPS has no stable bf16 training; fp32 is safe in 256GB
    processor = AutoProcessor.from_pretrained(args.model_dir)
    model = AutoModelForImageTextToText.from_pretrained(
        args.model_dir, torch_dtype=dtype, attn_implementation="sdpa"
    )
    model.config.use_cache = False
    model.to(device)

    lora = LoraConfig(
        task_type=TaskType.CAUSAL_LM,
        r=args.rank,
        lora_alpha=args.alpha,
        lora_dropout=0.05,
        bias="none",
        target_modules=[
            "q_proj", "k_proj", "v_proj", "o_proj",
            "gate_proj", "up_proj", "down_proj",
        ],
    )
    model = get_peft_model(model, lora)
    model.print_trainable_parameters()

    train_ds = DeckSFT(os.path.join(args.data_dir, "train.json"))
    eval_ds = DeckSFT(os.path.join(args.data_dir, "val.json"))
    collator = Collator(processor, device)

    if args.smoke:
        args.max_steps = 2
        args.epochs = 100  # irrelevant when max_steps set
        args.logging_steps = 1
        args.out_dir = args.out_dir + "-smoke"

    targs = TrainingArguments(
        output_dir=args.out_dir,
        num_train_epochs=args.epochs,
        max_steps=args.max_steps,
        per_device_train_batch_size=args.per_device_batch_size,
        per_device_eval_batch_size=1,
        gradient_accumulation_steps=args.grad_accum,
        learning_rate=args.lr,
        warmup_steps=8,
        lr_scheduler_type="cosine",
        logging_steps=args.logging_steps,
        eval_strategy="no",
        save_strategy="no" if args.smoke else "epoch",
        save_total_limit=2,
        bf16=False,
        fp16=False,
        report_to="none",
        remove_unused_columns=False,
        dataloader_num_workers=0,
        gradient_checkpointing=False,
    )

    trainer = Trainer(
        model=model,
        args=targs,
        train_dataset=train_ds,
        eval_dataset=eval_ds,
        data_collator=collator,
    )

    print("[train] starting" + (" (SMOKE)" if args.smoke else ""))
    trainer.train()

    if not args.smoke:
        trainer.save_model(args.out_dir)
        print(f"[train] saved adapter -> {args.out_dir}")


if __name__ == "__main__":
    main()
