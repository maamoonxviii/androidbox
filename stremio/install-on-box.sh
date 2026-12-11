#!/system/bin/sh
# Runs ON THE BOX. Installs the split APKs already pushed to /data/local/tmp/stremio.
# Big installs over a slow link hang with `adb install-multiple`; a local pm session is reliable.
cd /data/local/tmp/stremio || exit 1
S=$(pm install-create -r | sed 's/.*\[\([0-9]*\)\].*/\1/')
echo "session=$S"
for f in *.apk; do pm install-write -S $(stat -c %s "$f") "$S" "$f" "$f" || exit 2; done
pm install-commit "$S" && cd / && rm -rf /data/local/tmp/stremio
pm list packages | grep stremio
