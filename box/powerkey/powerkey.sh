#!/system/bin/sh
# Power button = sleep/wake toggle. This firmware sets a short power press to "do nothing"
# (SHORT_PRESS_POWER_NOTHING), so nothing happened on the remote or the dashboard. This watches every
# input device (IR remote, Bluetooth remote, the dashboard's virtual key presses) for a power key press:
# awake -> sleep (HDMI off, Wi-Fi/Tailscale stay up), asleep -> wake. Started at boot by powerkey.rc.
LOG=/data/local/tmp/powerkey.log
# Stay reachable while asleep: without a wake lock the kernel suspends a few moments after Sleep, which
# turns Wi-Fi (and so Tailscale) off; the box then can't be woken remotely and needs replugging.
# Holding this lock keeps it out of suspend (picture still off), and Doze off keeps Tailscale's network.
echo tvbox_stay_online > /sys/power/wake_lock
dumpsys deviceidle disable >/dev/null 2>&1
settings put global wifi_sleep_policy 2
: > $LOG
last=0
getevent -ql | while read -r dev type code value; do
  [ "$type" = EV_KEY ] && [ "$value" = DOWN ] || continue
  case "$code" in KEY_POWER|KEY_POWER2) ;; *) continue ;; esac
  now=$(date +%s)
  [ $((now - last)) -lt 2 ] && continue   # one press, not key repeats
  last=$now
  # Android itself wakes the box on a power press while asleep (it only ignores the press while awake),
  # so a wake-up in the last 1.5 s means this press just woke it: leave it awake.
  p=$(dumpsys power)
  state=$(echo "$p" | grep -m1 -o 'mWakefulness=[A-Za-z]*')
  ago=$(echo "$p" | grep -m1 'mLastWakeTime=' | sed -n 's/.*(\([0-9]*\) ms ago).*/\1/p')
  if [ "$state" != mWakefulness=Awake ]; then act=WAKEUP
  elif [ -n "$ago" ] && [ "$ago" -lt 1500 ]; then act=none
  else act=SLEEP; fi
  echo "$(date '+%F %T') $dev power pressed, $state, woke ${ago}ms ago -> $act" >> $LOG
  [ "$act" = none ] || input keyevent KEYCODE_$act
done
