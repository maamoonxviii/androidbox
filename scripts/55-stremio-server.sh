#!/usr/bin/env bash
# Point Stremio on the box at an external streaming server (STREMIO_SERVER_URL in config.env), so the
# weak box only plays video and the torrent work happens elsewhere. Open Stremio and sign in once first.
# Same as Stremio → Settings → Streaming server URL.
. "$(dirname "$0")/lib.sh"
[ -n "${STREMIO_SERVER_URL:-}" ] || { echo "STREMIO_SERVER_URL is empty in config.env, nothing to do."; exit 0; }
connect_box
F=/data/data/com.stremio.one/shared_prefs/core.xml
sh_box "su 0 test -f $F" || { echo "Open Stremio on the TV and sign in once, then run this again."; exit 1; }
sh_box "su 0 sh -c 'am force-stop com.stremio.one; sed -i \"s#streamingServerUrl&quot;:&quot;[^&]*&quot;#streamingServerUrl\\&quot;:\\&quot;$STREMIO_SERVER_URL\\&quot;#\" $F; restorecon $F; grep -o \"streamingServerUrl[^,]*\" $F'"
echo "Stremio will use $STREMIO_SERVER_URL from its next start."
