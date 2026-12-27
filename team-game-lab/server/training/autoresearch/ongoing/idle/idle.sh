#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
export PATH="$(dirname "$(ls "$HOME"/.workbuddy/binaries/node/platforms/darwin-arm64/versions/*/bin/node|tail -1)"):$HOME/modelscope-env/bin:$HOME/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export PYTHONDONTWRITEBYTECODE=1
if [ -f idle/output.log ] && [ "$(stat -f %z idle/output.log)" -gt 1048576 ]; then mv -f idle/output.log idle/previous.log; fi
exec >> idle/output.log 2>&1
exec "$HOME/modelscope-env/bin/python" -u idle/watch.py "$@"
