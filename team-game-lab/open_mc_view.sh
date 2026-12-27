#!/bin/bash
# Display the existing AutoTeam_A feed. No second login or additional controls.
set -eu
cd "$(dirname "$0")"
app="$HOME/Applications/AutoPlay MC.app"
mkdir -p -m 700 "$HOME/.dsh/team-game/mc-view" "$app/Contents/MacOS"
if [[ ! -x "$app/Contents/MacOS/MCView" || mc_view.swift -nt "$app/Contents/MacOS/MCView" ]]; then
    swiftc mc_view.swift -o "$app/Contents/MacOS/MCView"
    cat > "$app/Contents/Info.plist" <<'PLIST'
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>local.autoplay.mcview</string>
<key>CFBundleExecutable</key><string>MCView</string>
<key>CFBundleName</key><string>AutoPlay MC</string>
<key>CFBundlePackageType</key><string>APPL</string>
</dict></plist>
PLIST
fi
open "$app"
