#!/usr/bin/env bash
# Download Google's ADB tools (if adb isn't installed) and the pinned app APKs, verifying checksums.
. "$(dirname "$0")/lib.sh"
mkdir -p "$ROOT/.cache/apks"
cd "$ROOT/.cache"

if ! command -v adb >/dev/null 2>&1 && [ ! -e platform-tools ]; then
  say "Downloading Google platform-tools"
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*) os=windows ;; Darwin) os=darwin ;; *) os=linux ;;
  esac
  curl -fsSL -o pt.zip "https://dl.google.com/android/repository/platform-tools-latest-$os.zip"
  unzip -q pt.zip && rm pt.zip
fi

fetch() { # name url sha256
  f="apks/$1"
  if [ ! -f "$f" ] || ! echo "$3  $f" | sha256sum -c --status; then
    say "Downloading $1"; curl -fsSL -o "$f" "$2"
  fi
  echo "$3  $f" | sha256sum -c - || { echo "Checksum mismatch for $1 - refusing to use it." >&2; exit 1; }
}
fetch flauncher.apk "$FLAUNCHER_URL" "$FLAUNCHER_SHA256"
fetch tailscale.apk "$TAILSCALE_URL" "$TAILSCALE_SHA256"
fetch moonlight.apk "$MOONLIGHT_URL" "$MOONLIGHT_SHA256"
say "Downloads ready in .cache/"
