#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
label=local.autoplay.lumine-research
p=$HOME/Library/LaunchAgents/$label.plist
domain=gui/$(id -u)
plutil -lint idle/$label.plist
cp "$p" idle/previous.plist
launchctl bootout "$domain/$label"
cp idle/$label.plist "$p"
if ! launchctl bootstrap "$domain" "$p";then
 cp idle/previous.plist "$p"
 launchctl bootstrap "$domain" "$p"
 exit 1
fi
launchctl print "$domain/$label" |grep -E 'interval|program =|state ='
