#!/usr/bin/env bash
# Installs the power-button helper (short press = sleep/wake) as a boot service.
. "$(dirname "$0")/lib.sh"
connect_box
a push "$ROOT/box/powerkey/powerkey.sh" /data/local/tmp/powerkey.sh >/dev/null
a push "$ROOT/box/powerkey/powerkey.rc" /data/local/tmp/powerkey.rc >/dev/null
sh_box "su 0 sh -c '
mount -o rw,remount / || exit 1
cp /data/local/tmp/powerkey.sh /system/bin/powerkey.sh && chmod 755 /system/bin/powerkey.sh
cp /data/local/tmp/powerkey.rc /system/etc/init/powerkey.rc && chmod 644 /system/etc/init/powerkey.rc
chcon u:object_r:system_file:s0 /system/bin/powerkey.sh /system/etc/init/powerkey.rc
sync; rm -f /data/local/tmp/powerkey.sh /data/local/tmp/powerkey.rc
mount -o ro,remount / 2>/dev/null
pkill -f \"sh /system/bin/powerkey[.]sh$\"; pkill -f \"^getevent -ql$\"; nohup /system/bin/sh /system/bin/powerkey.sh >/dev/null 2>&1 </dev/null &
'"
# Holding power used to shut the box down without asking; once off, only the IR remote can start it again.
sh_box "settings put global power_button_long_press 0"
# Never drift into sleep on its own while powered (Sleep from the remote/dashboard still works).
sh_box "settings put global stay_on_while_plugged_in 7"
# Snappier feel on this slow box: animations at half length (0 turns them off, 1 is Android's default).
sh_box "settings put global window_animation_scale 0.5; settings put global transition_animation_scale 0.5; settings put global animator_duration_scale 0.5"
echo "Power button helper installed (starts at every boot); holding power no longer shuts the box down."
