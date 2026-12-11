#!/usr/bin/env bash
# Install FLauncher (and make it the home screen) plus Tailscale and Moonlight.
# Run this BEFORE debloating so the box never ends up without a launcher.
. "$(dirname "$0")/lib.sh"
connect_box
for apk in flauncher tailscale moonlight; do
  say "Installing $apk"; a install -r "$ROOT/.cache/apks/$apk.apk"
done
say "Setting FLauncher as home screen"
sh_box "cmd package set-home-activity me.efesser.flauncher/.MainActivity"
say "Making Tailscale an always-on VPN"
sh_box "settings put secure always_on_vpn_app com.tailscale.ipn; settings put secure always_on_vpn_lockdown 0"
sh_box "monkey -p com.tailscale.ipn 1 >/dev/null 2>&1" || true
cat <<'EOF'

Tailscale is open on the TV. Log in there (QR code or link), allow the VPN prompt,
then in the Tailscale admin console disable key expiry for the box.
Put the box's Tailscale IP into config.env as BOX_TS_IP before running 40-firewall.sh.
EOF
