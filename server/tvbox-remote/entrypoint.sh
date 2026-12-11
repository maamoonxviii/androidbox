#!/bin/sh
# Keep ADB attached to the TV box, run ws-scrcpy (internal :8000) and the dashboard (:8080).
#
# The fast home-network address is only used after proving it reaches the same box as Tailscale
# (which authenticates the device): a random token is written over Tailscale and read back over the
# home network. A look-alike device on the Wi-Fi therefore never receives keys or typed text.
# Without a match the dashboard stays on Tailscale (slower: the box encrypts in software).
adb start-server
TS="$TVBOX"   # Tailscale address (authenticated)
LAN=""
for c in $(echo "${TVBOX_CANDIDATES:-}" | tr ',' ' '); do [ "$c" != "$TS" ] && LAN="$c"; done

verify_lan() {
  [ -n "$LAN" ] || return 1
  adb connect "$TS" >/dev/null 2>&1; adb connect "$LAN" >/dev/null 2>&1
  tok=$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')
  adb -s "$TS" shell "echo $tok > /data/local/tmp/.tvbox_id" >/dev/null 2>&1 || return 1
  got=$(adb -s "$LAN" shell cat /data/local/tmp/.tvbox_id 2>/dev/null | tr -d '\r\n')
  adb -s "$TS" shell rm -f /data/local/tmp/.tvbox_id >/dev/null 2>&1
  [ "$got" = "$tok" ]
}

if verify_lan; then TVBOX=$LAN; echo "box: $LAN (home network, verified over Tailscale)"
else TVBOX=$TS; adb disconnect "$LAN" >/dev/null 2>&1; echo "box: $TS (Tailscale; home network unverified)"; fi
export TVBOX

# Reconnect when the link drops; a dropped home-network link is re-verified before it's trusted again.
( while true; do
    if ! adb devices | grep -q "^${TVBOX}\s*device"; then
      if [ "$TVBOX" = "$LAN" ] && ! verify_lan; then echo "home network link failed verification; restarting on Tailscale"; kill 1; fi
      adb connect "$TVBOX" >/dev/null 2>&1
    fi
    sleep 20
  done ) &
( cd /opt/ws-scrcpy/dist && while true; do node ./index.js; sleep 3; done ) &
exec node /opt/dash/server.js
