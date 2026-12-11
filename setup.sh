#!/usr/bin/env bash
# Full setup of a fresh box, in order. Each step can also be run on its own from scripts/.
# Prerequisites: box on home Wi-Fi with USB debugging on (see README), config.env filled in (copy of config.env.example).
set -eu
cd "$(dirname "$0")"
pause() { read -r -p "$1 Press Enter to continue... " _; }

./scripts/00-download.sh
BOX=lan ./scripts/10-launcher-and-apps.sh
pause "Log into Tailscale on the TV and update BOX_TS_IP in config.env."
. ./config.env
./scripts/20-debloat.sh
./scripts/30-privacy.sh
./scripts/40-firewall.sh
./scripts/45-powerkey.sh
./scripts/50-stremio.sh
pause "Open Stremio on the TV and sign in."
./scripts/55-stremio-server.sh
./scripts/60-dashboard.sh
pause "Open Moonlight on the TV once."
./scripts/65-moonlight.sh
./scripts/70-fix-launcher.sh
echo
echo "Done. Reboot the box once to confirm the firewall and Tailscale come back on their own."
