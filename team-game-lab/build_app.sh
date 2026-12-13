#!/bin/bash
# 构建 Team-Game-Lab.app —— 纯 .app bundle，零 py2app 依赖。
set -euo pipefail

APP="$HOME/.dsh/team-game/app/AutoPlay.app"
SRC="$HOME/.dsh/team-game/app/console_app.py"
PY="/Users/claw/.workbuddy/binaries/python/versions/3.13.12/bin/python3"

rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"

cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>AutoPlay</string>
  <key>CFBundleDisplayName</key><string>AutoPlay</string>
  <key>CFBundleIdentifier</key><string>local.dsh.team-game-lab</string>
  <key>CFBundleVersion</key><string>1.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>launcher</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>LSUIElement</key><false/>
</dict></plist>
PLIST

cp "$SRC" "$APP/Contents/Resources/console_app.py"
cp "$(dirname "$SRC")/autoplay.py" "$APP/Contents/Resources/autoplay.py"
cp "$(dirname "$SRC")/static_server.py" "$APP/Contents/Resources/static_server.py"

cat > "$APP/Contents/MacOS/launcher" <<'LAUNCH'
#!/bin/bash
# Finder 启动时 PATH 很干净，这里显式补全所有工具链路径。
export PATH="/Users/claw/.workbuddy/binaries/python/versions/3.13.12/bin:/Users/claw/.workbuddy/binaries/node/platforms/darwin-arm64/versions/22.23.4-6/bin:/Users/claw/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
PY="/Users/claw/.workbuddy/binaries/python/versions/3.13.12/bin/python3"
APPRES="$(cd "$(dirname "$0")/../Resources" && pwd)"
exec "$PY" "$APPRES/console_app.py" "$@"
LAUNCH
chmod +x "$APP/Contents/MacOS/launcher"

# 生成图标：用 tkinter 无法画离屏图，改用一个最小 PNG 生成脚本 + sips 转 icns
python3 - "$APP/Contents/Resources/AppIcon.png" <<'PY'
import struct, zlib, sys
# 512x512 渐变方块 + 中心 "◎" 网格感图标（纯标准库写 PNG）
W = H = 512
rows = []
for y in range(H):
    row = bytearray()
    for x in range(W):
        # 背景：深蓝紫渐变
        t = y / H
        r = int(30 + 20 * t); g = int(30 + 20 * t); b = int(46 + 30 * t)
        cx, cy = x - W/2, y - H/2
        dist = (cx*cx + cy*cy) ** 0.5
        # 中心圆环
        if 120 < dist < 150:
            r, g, b = 137, 180, 250
        elif 60 < dist < 92:
            r, g, b = 148, 226, 213
        elif dist < 40:
            r, g, b = 166, 227, 161
        # 四角网格点
        for gx, gy in [(90,90),(90,422),(422,90),(422,422)]:
            if (x-gx)**2 + (y-gy)**2 < 12**2:
                r, g, b = 249, 226, 175
        row += bytes((r, g, b))
    rows.append(bytes(row))
raw = b''.join(b'\x00' + r for r in rows)
def chunk(t, d):
    return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
png = (b'\x89PNG\r\n\x1a\n'
       + chunk(b'IHDR', struct.pack('>IIBBBBB', W, H, 8, 2, 0, 0, 0))
       + chunk(b'IDAT', zlib.compress(raw, 9))
       + chunk(b'IEND', b''))
open(sys.argv[1], 'wb').write(png)
PY
sips -s format icns "$APP/Contents/Resources/AppIcon.png" --out "$APP/Contents/Resources/AppIcon.icns" >/dev/null 2>&1 \
  || { echo "WARN: icns 生成失败，使用 PNG 作为图标"; cp "$APP/Contents/Resources/AppIcon.png" "$APP/Contents/Resources/AppIcon.icns"; }
rm -f "$APP/Contents/Resources/AppIcon.png"

# 注册 Launch Services（让 Finder 认识新 app）
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$APP" 2>/dev/null || true

echo "BUILT: $APP"
echo "启动: open \"$APP\""
