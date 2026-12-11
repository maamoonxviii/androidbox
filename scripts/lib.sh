# Shared helpers for the setup scripts. Source it: . "$(dirname "$0")/lib.sh"
# Works in Git Bash on Windows and on Linux/macOS.
set -eu
# In Git Bash use a Windows-style path (D:/...): the Windows adb.exe can't read /d/... paths.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && { pwd -W 2>/dev/null || pwd; })"
[ -f "$ROOT/config.env" ] || { echo "No config.env: cp config.env.example config.env, then fill it in." >&2; exit 1; }
. "$ROOT/config.env"
export MSYS_NO_PATHCONV=1   # stop Git Bash rewriting /data/... paths

# adb: prefer one on PATH, else the copy that 00-download.sh fetches into .cache/.
if command -v adb >/dev/null 2>&1; then ADB=adb
elif [ -x "$ROOT/.cache/platform-tools/adb.exe" ]; then ADB="$ROOT/.cache/platform-tools/adb.exe"
else ADB="$ROOT/.cache/platform-tools/adb"; fi

# Which address to use: BOX=lan or BOX=ts (default: Tailscale if it answers, else LAN).
box_target() {
  case "${BOX:-auto}" in
    lan) echo "$BOX_LAN_IP:$BOX_ADB_PORT" ;;
    ts) echo "$BOX_TS_IP:$BOX_ADB_PORT" ;;
    *) if "$ADB" connect "$BOX_TS_IP:$BOX_ADB_PORT" 2>/dev/null | grep -q "connected to"; then echo "$BOX_TS_IP:$BOX_ADB_PORT"
       else echo "$BOX_LAN_IP:$BOX_ADB_PORT"; fi ;;
  esac
}
connect_box() {
  T="$(box_target)"
  "$ADB" connect "$T" >/dev/null 2>&1 || true
  "$ADB" -s "$T" get-state >/dev/null 2>&1 || { echo "Can't reach the box at $T over ADB." >&2; exit 1; }
  echo "Using box at $T"
}
a() { "$ADB" -s "$T" "$@"; }
sh_box() { "$ADB" -s "$T" shell "$@" < /dev/null | tr -d '\r'; }
# Push a local script and run it as root (the firmware ships /system/xbin/su for the adb shell).
root_script() { a push "$1" /data/local/tmp/_run.sh >/dev/null && sh_box "su 0 sh /data/local/tmp/_run.sh; rm -f /data/local/tmp/_run.sh"; }
say() { printf '\n== %s\n' "$*"; }
