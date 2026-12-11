#!/usr/bin/env bash
# Install Stremio with seeding disabled, patched from the Stremio installed on the box
# (install/update it from the Play Store first). This repo ships no Stremio binaries.
#
#   ./scripts/50-stremio.sh              patch, sign and install
#   ./scripts/50-stremio.sh --reinstall  install the last build again (.cache/stremio/out)
#
# Signing runs in a throwaway Docker container on the server in config.env. Your own signing key
# (.cache/stremio/stremio-patch.jks + stremio-patch.pass) is created on the first build; keep it, so later
# re-patched versions install as updates instead of needing an uninstall. Never commit or share it.
. "$(dirname "$0")/lib.sh"
connect_box
W="$ROOT/.cache/stremio"; mkdir -p "$W"

if [ "${1:-}" != "--reinstall" ]; then
  say "Pulling the installed Stremio from the box"
  rm -f "$W"/*.apk
  for p in $(sh_box "pm path com.stremio.one" | sed 's/package://'); do a pull "$p" "$W/" >/dev/null; done
  ls "$W"/*.apk
  say "Patching server.js"
  python -I "$ROOT/stremio/patch_server.py" "$W/base.apk" "$W/server.js"
  say "Signing on $SERVER_SSH"
  ssh "$SERVER_SSH" "rm -rf /tmp/stremio-build && mkdir -p -m 700 /tmp/stremio-build"
  scp -q "$W"/*.apk "$W/server.js" "$ROOT/stremio/build-sign.sh" "$SERVER_SSH:/tmp/stremio-build/"
  [ -f "$W/stremio-patch.jks" ] && scp -q "$W/stremio-patch.jks" "$W/stremio-patch.pass" "$SERVER_SSH:/tmp/stremio-build/"
  ssh "$SERVER_SSH" "cd /tmp/stremio-build && docker run --rm -v \"\$PWD\":/w debian:bookworm sh /w/build-sign.sh"
  mkdir -p "$W/out" && rm -f "$W/out"/*
  scp -q "$SERVER_SSH:/tmp/stremio-build/out/*.apk" "$W/out/"
  scp -q "$SERVER_SSH:/tmp/stremio-build/stremio-patch.jks" "$SERVER_SSH:/tmp/stremio-build/stremio-patch.pass" "$W/"
  ssh "$SERVER_SSH" "rm -rf /tmp/stremio-build"
fi
ls "$W/out/"*.apk >/dev/null 2>&1 || { echo "No build in $W/out; run without --reinstall." >&2; exit 1; }

say "Installing (the Play Store version must be removed first: different signature)"
CUR=$(sh_box "dumpsys package com.stremio.one | grep -m1 'signatures'" || true)
if [ -n "$CUR" ]; then
  read -r -p "Stremio is installed. Uninstall it first (loses its login/settings)? [y/N] " ok
  [ "$ok" = y ] && sh_box "pm uninstall com.stremio.one"
fi
sh_box "rm -rf /data/local/tmp/stremio; mkdir -p /data/local/tmp/stremio"
a push "$W/out/"*.apk /data/local/tmp/stremio/
a push "$ROOT/stremio/install-on-box.sh" /data/local/tmp/stremio-install.sh >/dev/null
sh_box "sh /data/local/tmp/stremio-install.sh; rm -f /data/local/tmp/stremio-install.sh"
