#!/bin/bash
# 确保 ego lite 已启动且 CLI 可用。幂等，可放心重复调用。
# 属于 ego-browser-core —— 任何需要浏览器的插件都先调它。
set -uo pipefail

APP="/Applications/ego lite.app"
CLI="${HOME}/.local/bin/ego-browser"

# 1) 没在跑就拉起（不要重复 open -a，避免多实例）
if ! pgrep -f "ego lite.app/Contents/MacOS" >/dev/null 2>&1; then
  echo "[ego-up] 启动 ego lite ..." >&2
  open -a "ego lite"
fi

# 2) 轮询等待 CLI 就绪（app 冷启动需要几秒）
for _ in $(seq 1 40); do
  # 注意：ego-browser 的 console.log 全部走 stderr，必须 2>&1 否则永远 grep 不到
  if [ -x "$CLI" ] && printf 'console.log("EGO_READY")\n' | "$CLI" nodejs 2>&1 | grep -q EGO_READY; then
    echo "[ego-up] ready" >&2
    exit 0
  fi
  sleep 1
done

echo "[ego-up] 超时：ego lite 未就绪。检查 $APP 是否存在、或手动运行 $CLI help" >&2
exit 1
