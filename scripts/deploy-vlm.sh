#!/usr/bin/env bash
# deploy-vlm.sh —— 部署轻量 VLM（qwen2.5vl:3b）用于快速屏幕感知
# 用法： bash scripts/deploy-vlm.sh
set -euo pipefail

MODEL="${1:-qwen2.5vl:3b}"
OLLAMA_HOST="${OLLAMA_HOST:-http://openmac-studio.taila46635.ts.net:11434}"

echo ">> 拉取 Ollama 模型: $MODEL"
ollama pull "$MODEL"

echo ">> 确认模型已出现在 Ollama 后端"
curl -s "$OLLAMA_HOST/api/tags" | python3 -c "import sys,json; names=[m['name'] for m in json.load(sys.stdin).get('models',[])]; print('OK' if '$MODEL' in names else 'MISSING', names)"

echo ">> 完成。该模型会自动出现在 :3000 网关，可被 dsh 通过 OpenAI 兼容接口调用。"
