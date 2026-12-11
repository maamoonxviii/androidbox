#!/usr/bin/env bash
# Uninstall vendor junk, Google tracking extras and unused AOSP apps (list: box/debloat.txt).
# Uses `pm uninstall --user 0`, which is reversible with scripts/restore-debloat.sh.
. "$(dirname "$0")/lib.sh"
connect_box
grep -vE '^\s*(#|$)' "$ROOT/box/debloat.txt" | while read -r pkg; do
  printf '%-55s %s\n' "$pkg" "$(sh_box "pm uninstall --user 0 $pkg 2>&1")"
done
say "Remaining packages: $(sh_box 'pm list packages | wc -l')"
