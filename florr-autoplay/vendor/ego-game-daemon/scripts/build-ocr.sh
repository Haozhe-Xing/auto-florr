#!/bin/bash
# build-ocr.sh —— 编译「专用文字识别器」（macOS Vision，离线）。
#
# 为什么要自带这一步：读卡名靠的是 macOS 内置的文字识别引擎，不是一个能 pip 装的包 ——
# 它只有 Swift 接口，所以这里把 `bin/ocr-text.swift` 编成一个几十 KB 的独立可执行文件。
# 换机器 / 升级系统后跑一次即可；没编出来也不会让挂机崩（ocr.mjs 检测不到就整条跳过，
# 退化成"只有模型认字"的旧行为，日志里 petal_names 的 ocrRead 会是 0）。
#
# 用法：
#   bash build-ocr.sh              # 编到 ~/.workbuddy/bin/ocr-text（默认，PATH 友好）
#   bash build-ocr.sh --self-test  # 编完再拿一张真帧跑一遍，确认真能读出字
set -uo pipefail

SKILL_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$SKILL_DIR/bin/ocr-text.swift"
OUT="${OCR_BIN:-$HOME/.dsh/bin/ocr-text}"

if ! command -v swiftc >/dev/null 2>&1; then
  echo "✗ 找不到 swiftc —— 先装 Xcode 命令行工具：xcode-select --install" >&2
  exit 1
fi
if [ ! -f "$SRC" ]; then
  echo "✗ 找不到源码 $SRC" >&2
  exit 1
fi

mkdir -p "$(dirname "$OUT")"
swiftc -O "$SRC" -o "$OUT" || { echo "✗ 编译失败" >&2; exit 1; }
echo "✓ 已编译：$OUT"
echo "  用法：$OUT <图片...>        # 每行一个 JSON，含 text / conf / 归一化框"

if [ "${1:-}" = "--self-test" ]; then
  echo
  echo "── 自检：拿最新真帧读卡组 ──"
  # 🔴 活帧目录：EGO_RUNS_DIR 优先，否则 ~/.dsh/florr-runs（不再落 WorkBuddy）
  FRAME="${EGO_RUNS_DIR:-$HOME/.dsh/florr-runs}/florr.io/latest.png"
  if [ ! -f "$FRAME" ]; then
    echo "· 没有真帧（$FRAME）→ 只做冒烟：读一张全白图，期望不报错"
    TMP="$(mktemp /tmp/ocr-blank-XXXX.png)"
    /usr/bin/python3 - "$TMP" <<'PY'
import struct, zlib, sys
w = h = 32
raw = b"".join(b"\x00" + b"\xff" * (w * 3) for _ in range(h))
def chunk(t, d):
    c = t + d
    return struct.pack(">I", len(d)) + c + struct.pack(">I", zlib.crc32(c) & 0xFFFFFFFF)
png = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0))
       + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))
open(sys.argv[1], "wb").write(png)
PY
    "$OUT" "$TMP" && echo "✓ 冒烟通过" || { echo "✗ 冒烟失败"; exit 1; }
    rm -f "$TMP"
  else
    node "$SKILL_DIR/scripts/probe-ocr.mjs" || exit 1
  fi
fi
