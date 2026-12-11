#!/bin/sh
# Runs INSIDE a debian:bookworm container with the work dir mounted at /w:
#   docker run --rm -v "$PWD":/w debian:bookworm sh /w/build-sign.sh
# Expects in /w: base.apk, split_config.*.apk (originals), server.js (patched),
# and optionally stremio-patch.jks + stremio-patch.pass (reuse them so future updates install over the old one).
# Without them, a new key with a random password is created; keep both files (never commit them).
set -e
apt-get update -qq && apt-get install -y -qq --no-install-recommends apksigner zipalign zip unzip default-jre-headless >/dev/null
cd /w
if [ ! -f stremio-patch.jks ]; then
  head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n' > stremio-patch.pass
fi
PASS=$(cat stremio-patch.pass)
[ -f stremio-patch.jks ] || keytool -genkeypair -keystore stremio-patch.jks -storepass $PASS -keypass $PASS \
  -alias stremio -keyalg RSA -keysize 2048 -validity 36500 -dname "CN=stremio-nosed" >/dev/null 2>&1
rm -rf out work && mkdir -p out work/assets
cp server.js work/assets/server.js && cp base.apk work/base.apk
(cd work && zip -q -0 base.apk assets/server.js)
unzip -p work/base.apk assets/server.js | grep -q "uploads disabled" || { echo "patched server.js not in APK" >&2; exit 1; }
for f in work/base.apk split_config.*.apk; do
  n=$(basename "$f"); cp "$f" "work/u_$n"
  (cd work && zip -q -d "u_$n" "META-INF/*.SF" "META-INF/*.RSA" "META-INF/*.EC" "META-INF/MANIFEST.MF" 2>/dev/null || true)
  zipalign -p -f 4 "work/u_$n" "out/$n"
  apksigner sign --ks stremio-patch.jks --ks-pass pass:$PASS --key-pass pass:$PASS --ks-key-alias stremio "out/$n"
  apksigner verify "out/$n" && echo "signed $n"
done
rm -rf work out/*.idsig; chmod -R a+rw /w
