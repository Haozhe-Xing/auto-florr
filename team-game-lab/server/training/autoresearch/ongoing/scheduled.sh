#!/bin/bash
set -eu
cd "$(dirname "$0")"
if [ -f STOP ] || [ -f ../STOP ];then exit 0;fi
if [ -f schedule.log ] && [ "$(stat -f %z schedule.log)" -gt 2097152 ]; then mv -f schedule.log schedule.previous.log;fi
exec >>schedule.log 2>&1
date -u
verify_round() {
 local n="$1" dir f temp
 ./start.sh replay "$n"
 for dir in runs/replay-"$n"-*; do
   [ -f "$dir/match.json" ] || continue
   for f in lora.safetensors validation.json manifest.json; do
     if [ ! "runs/$n/$f" -ef "$dir/$f" ] && cmp -s "runs/$n/$f" "$dir/$f"; then
       temp="$dir/$f.$$.link"
       ln "runs/$n/$f" "$temp" && mv -f "$temp" "$dir/$f"
     fi
   done
 done
}
if [ -f request-check ] ; then
 n="$(cat request-check)"
 [[ "$n" =~ ^[0-9]+$ ]] || exit 1
 mv request-check "runs/$n/replay-request"
 verify_round "$n"
 exit 0
fi
./start.sh
n=$(ls -d runs/[0-9]* |sort -r |head -1)
if [ -f "$n/report.json" ]; then verify_round "${n##*/}"; fi
