#!/usr/bin/env bash
# install-plugins.sh —— 一键安装 dsh 控制插件（优先复用现成插件）
# 用法： bash scripts/install-plugins.sh
set -euo pipefail

PROFILE="${DSH_PROFILE:-web}"

echo ">> 安装 ego-browser（ego lite 浏览器，提供 ego_* 工具）"
dsh plugin --profile "$PROFILE" add dsh-ego-browser || {
  echo "[WARN] dsh-ego-browser 的 postinstall 钩子在部分 dsh 版本会非致命失败（fix-tool-conflicts.sh 空脚本）。"
  echo "[WARN] 包文件通常已安装于 ~/.dsh/profiles/$PROFILE/node_modules/dsh-ego-browser，插件主体可用。"
  echo "[WARN] 如需社区源码版（可固定 commit）可改用："
  echo "        dsh plugin --profile $PROFILE add github:Fisfzy/ego-browser#41f791af9dcf29f1b14102add921a545f9e6c0c8"
}

echo ">> 安装完成。请完全退出并重启 dsh，使 /ego-browser Skill 重新加载。"
echo ">> 然后授予辅助功能 / 屏幕录制权限（见 docs/DEPLOY.md §6）。"
