#!/bin/bash
set -eu
cd "$(dirname "$0")"
export PATH="$(dirname "$(ls "$HOME"/.workbuddy/binaries/node/platforms/darwin-arm64/versions/*/bin/node|tail -1)"):$HOME/modelscope-env/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export PYTHONDONTWRITEBYTECODE=1
exec "$HOME/modelscope-env/bin/python" -u main.py "$@"
