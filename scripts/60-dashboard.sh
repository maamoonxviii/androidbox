#!/usr/bin/env bash
# Deploy the remote-control dashboard (Node + ws-scrcpy, Docker) to the server in config.env and
# publish it over Tailscale HTTPS. The compose file's @-placeholders are filled in from config.env here.
# A random password is created in $SERVER_DIR/.env on first deploy.
. "$(dirname "$0")/lib.sh"
SRC="$ROOT/server/tvbox-remote"
TMP="$ROOT/.cache/tvbox-remote"; rm -rf "$TMP"; cp -r "$SRC" "$TMP"
sed -i -e "s|@BOX_LAN_IP@|$BOX_LAN_IP|g" -e "s|@BOX_TS_IP@|$BOX_TS_IP|g" -e "s|@BOX_ADB_PORT@|$BOX_ADB_PORT|g" -e "s|@SERVER_TS_IP@|$SERVER_TS_IP|g" -e "s|@SERVER_TS_NAME@|$SERVER_TS_NAME|g" -e "s|@SERVER_DIR@|$SERVER_DIR|g" -e "s|@DASH_PORT@|$DASH_PORT|g" -e "s|@DASH_HTTPS_PORT@|$DASH_HTTPS_PORT|g" -e "s|@DASH_LOCAL_PORT@|$DASH_LOCAL_PORT|g" \
  "$TMP/docker-compose.yml"
if grep -q "@[A-Z_]*@" "$TMP/docker-compose.yml"; then echo "Unfilled @TOKEN@ left in the compose file" >&2; exit 1; fi
say "Copying to $SERVER_SSH:$SERVER_DIR"
ssh "$SERVER_SSH" "mkdir -p '$SERVER_DIR/data' && rm -rf '$SERVER_DIR/dash'"
# Seed the saved screen presets (e.g. "CRT TV preset") unless the server already has its own.
scp -q "$SRC/presets/screen-presets.json" "$SERVER_SSH:/tmp/screen-presets.json" && ssh "$SERVER_SSH" "[ -f '$SERVER_DIR/data/screen-presets.json' ] || cp /tmp/screen-presets.json '$SERVER_DIR/data/'; rm -f /tmp/screen-presets.json"
scp -q -r "$TMP/." "$SERVER_SSH:$SERVER_DIR/"
PW=$(python -I -c "import secrets,string; a=string.ascii_letters+string.digits; print('-'.join(''.join(secrets.choice(a) for _ in range(5)) for _ in range(4)))")
ssh "$SERVER_SSH" "cd '$SERVER_DIR' && umask 077 && { [ -f .env ] || printf 'DASH_PASS=%s\n' '$PW' > .env; }"
say "Building image and starting container"
ssh "$SERVER_SSH" "cd '$SERVER_DIR' && docker build -t tvbox-remote:latest . && docker compose up -d --force-recreate"
ssh "$SERVER_SSH" "tailscale serve --bg --https=$DASH_HTTPS_PORT http://127.0.0.1:$DASH_LOCAL_PORT"
ssh "$SERVER_SSH" "until curl -sf -o /dev/null https://$SERVER_TS_NAME:$DASH_HTTPS_PORT/login.html; do sleep 2; done"
cat <<EOF2

Dashboard: http://$SERVER_TS_IP:$DASH_PORT  (also https://$SERVER_TS_NAME:$DASH_HTTPS_PORT; password: ssh $SERVER_SSH cat $SERVER_DIR/.env)
To show it on the CasaOS dashboard (needs sudo on the server):
  ssh -t $SERVER_SSH "sudo mkdir -p /var/lib/casaos/apps/tvbox-remote && sudo cp $SERVER_DIR/docker-compose.yml /var/lib/casaos/apps/tvbox-remote/ && sudo systemctl restart casaos-app-management"
EOF2
