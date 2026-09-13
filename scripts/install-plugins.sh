#!/usr/bin/env bash
# install-plugins.sh —— 一键安装 dsh 电脑控制插件（优先复用现成插件）
# 用法： DSH_PROFILE=headless bash scripts/install-plugins.sh
#
# 实测结论（2026-09-13）：
#   ✅ dsh-tool-computer@0.4.0  自包含 seam + Playwright provider + computer_* 工具，可用
#   ❌ dsh-ego-browser@0.8.0     与 dsh 0.1.2-rc.1 不兼容（缺 settingsNamespace 导出），勿装
#   ❌ @yeesy369/dsh-tool-browser 依赖未被任何插件注册的 ctx.browser 服务，无法激活
set -euo pipefail

PROFILE="${DSH_PROFILE:-headless}"
PROFILE_DIR="$HOME/.dsh/profiles/$PROFILE"
WEB_DIR="$HOME/.dsh/profiles/web"
PLUGIN="dsh-tool-computer"
VERSION="^0.4.0"

echo ">> 目标 profile: $PROFILE ($PROFILE_DIR)"

if [ -f "$PROFILE_DIR/package.json" ] && grep -q "dsh-ego-browser" "$PROFILE_DIR/package.json"; then
  echo "!! 检测到 dsh-ego-browser 声明 —— 它与 dsh 0.1.2-rc.1 不兼容，将被移除。"
  echo "   （原因：需要 @deepseek-ai/dsh-settings 导出 settingsNamespace，而本机版本没有）"
fi

# 1) 确保插件在 web profile 的依赖树里存在
if [ ! -d "$WEB_DIR/node_modules/$PLUGIN" ]; then
  echo ">> web profile 缺少 $PLUGIN，尝试安装…"
  dsh plugin --profile web add "$PLUGIN"
else
  echo ">> $PLUGIN 已存在于 web 依赖树。"
fi

mkdir -p "$PROFILE_DIR"

# 2) 复用 web 的完整依赖树（dsh plugin add 走 pnpm 常常只落部分包，导致缺 schemastery 之类）
if [ -e "$PROFILE_DIR/node_modules" ] && [ ! -L "$PROFILE_DIR/node_modules" ]; then
  BK="$PROFILE_DIR/node_modules.bak.$(date +%s)"
  echo ">> 备份既有 node_modules -> $BK"
  mv "$PROFILE_DIR/node_modules" "$BK"
fi
if [ ! -e "$PROFILE_DIR/node_modules" ]; then
  echo ">> 软链 node_modules -> ../web/node_modules（规避依赖缺失）"
  ln -s ../web/node_modules "$PROFILE_DIR/node_modules"
fi

# 3) 在 package.json 里声明依赖与 bundles（插件自带 bundle patch，无需改 cordis.patch.yml）
python3 - "$PROFILE_DIR/package.json" "$PROFILE" "$PLUGIN" "$VERSION" <<'PY'
import json, os, sys

path, profile, plugin, version = sys.argv[1:5]
want = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-headless", plugin]

pkg = {}
if os.path.exists(path):
    with open(path) as f:
        try:
            pkg = json.load(f)
        except json.JSONDecodeError:
            print("!! package.json 不是合法 JSON，将重建")

# 清掉不兼容的旧插件声明
for key in ("dependencies", "devDependencies", "peerDependencies"):
    if key in pkg and isinstance(pkg[key], dict):
        pkg[key].pop("dsh-ego-browser", None)
        pkg[key].pop("@yeesy369/dsh-tool-browser", None)
bundles = pkg.get("dsh", {}).get("profile", {}).get("bundles", [])
for bad in ("dsh-ego-browser", "@yeesy369/dsh-tool-browser"):
    if bad in bundles:
        bundles.remove(bad)

pkg["name"] = pkg.get("name", f"dsh-profile-{profile}")
pkg["private"] = True
deps = pkg.setdefault("dependencies", {})
deps[plugin] = version

dsh = pkg.setdefault("dsh", {}).setdefault("profile", {})
merged = list(dsh.get("bundles", []))
for b in want:
    if b not in merged:
        merged.append(b)
dsh["bundles"] = merged
dsh.setdefault("patchReload", "startup")

os.makedirs(os.path.dirname(path), exist_ok=True)
with open(path, "w") as f:
    json.dump(pkg, f, indent=2)
    f.write("\n")
print(">> package.json 已更新：", ", ".join(merged))
PY

cat <<EOF

>> 完成。[$PROFILE] profile bundles:
$(python3 -c "import json;print('\n'.join('   - '+b for b in json.load(open('$PROFILE_DIR/package.json'))['dsh']['profile']['bundles']))")

>> ★ 别忘了：要「看得见图」，还必须在 ~/.dsh/settings.yaml 声明图像模态
   llm-pi-ai:
     providers:
       local:
         defaultInput: ["text", "image"]
   否则 dsh 会把截图图像块剥掉，抛 "does not support image input"。

>> 无需 EGO_LINUX_CHROME，也无需下载 Playwright Chromium：
   provider 默认 channel:"chrome" + headless:true，直接拉起本机 Google Chrome。

>> 回归验证（注意 unset 代理，本机走 VPN 直连）：
   env -u HTTP_PROXY -u HTTPS_PROXY -u http_proxy -u https_proxy \\
     dsh --profile $PROFILE "打开 https://example.com 并截图，说明你是否真的看到图像并描述颜色与排版"
EOF
