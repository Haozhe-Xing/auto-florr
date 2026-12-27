#!/bin/bash
set -eu
cd "$(dirname "$0")"
export PATH="$(dirname "$(ls "$HOME"/.workbuddy/binaries/node/platforms/darwin-arm64/versions/*/bin/node|tail -1)"):$HOME/modelscope-env/bin:/opt/homebrew/bin:$PATH"
exec "$HOME/modelscope-env/bin/python" -u cycle.py
