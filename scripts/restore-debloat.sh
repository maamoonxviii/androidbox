#!/usr/bin/env bash
# Bring back everything 20-debloat.sh removed (except the four factory apps deleted from /system).
. "$(dirname "$0")/lib.sh"
connect_box
grep -vE '^\s*(#|$)' "$ROOT/box/debloat.txt" | while read -r pkg; do
  printf '%-55s %s\n' "$pkg" "$(sh_box "cmd package install-existing $pkg 2>&1")"
done
