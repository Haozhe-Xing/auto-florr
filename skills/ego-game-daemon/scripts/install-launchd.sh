#!/bin/bash
# 把 florr autopilot 变成**真·常驻**：登录即起、崩溃自动拉回，不再依赖每 8 小时手动重拉。
#
# ⚠️ 必须由你自己在「终端.app」里跑（不是 agent 工具环境）。原因不是权限：
#    agent 那边的 shell 连不上 launchd —— `launchctl list` 输出为空、`bootstrap` 一律
#    返回 "Input/output error"（exit 5），出沙箱也一样。那是 session 隔离，不是 sudo 能解决的。
#
# ⚠️ 跑之前确认没有手动拉着的 autopilot：
#      bash <本脚本所在目录>/killer.sh                       # 把 daemon 和 autopilot 全清
#         （找不到 killer.sh 就跳过；残留不清会起第二个实例 —— #28：两个 daemon 抢同一个浏览器页面）
#
# 用法：bash <本脚本所在目录>/install-launchd.sh

set -euo pipefail

PLIST="$HOME/Library/LaunchAgents/com.florr.autopilot.plist"
LABEL="com.florr.autopilot"
UID_NUM="$(id -u)"   # 这台机器上 claw 是 503（不是常见的 501），别照抄别人的

echo "== plist 校验 =="
plutil -lint "$PLIST"

echo "== 先清掉可能存在的旧注册 =="
launchctl bootout "gui/$UID_NUM/$LABEL" 2>/dev/null || echo "  （本来就没注册，跳过）"

echo "== 注册 =="
launchctl bootstrap "gui/$UID_NUM" "$PLIST"

sleep 3
echo "== 验证 =="
if launchctl list | grep -q "$LABEL"; then
  launchctl list | grep "$LABEL"
  echo
  echo "✅ 已常驻：KeepAlive + RunAtLoad（崩溃 10s 内拉回，重启机器后登录即起）"
  echo "   stdout/stderr → ~/.ego-game/runs/launchd-florr-autopilot.{out,err}.log"
  echo "   排障：launchctl list | grep florr ; 或 launchctl kickstart -k gui/$UID_NUM/$LABEL"
else
  echo "❌ 没注册上。先检查：这个终端是不是在你自己的 GUI 会话里（ssh 进去的不算）。"
  exit 1
fi
