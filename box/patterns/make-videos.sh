#!/usr/bin/env bash
# Turns the 4:3 pattern pictures (rendered from patterns.html at 1440x1080) into 3-hour still videos for the
# dashboard's test pattern button. They're stretched to 1920x1080: the HDMI-to-SCART converter squeezes the
# picture back onto the 4:3 tube, so circles end up round and grid boxes square.
set -euo pipefail
cd "$(dirname "$0")"
OUT=../../server/tvbox-remote/dash/assets
for k in card grid; do
  ffmpeg -v error -y -loop 1 -framerate 2 -i "crt-$k-4x3.png" -t 10800 \
    -vf "scale=1920:1080:flags=lanczos,format=yuv420p" -c:v libx264 -tune stillimage -preset medium -crf 16 -g 600 -r 2 \
    -movflags +faststart "$OUT/crt-$k.mp4"
done
ls -la "$OUT"/crt-*.mp4
