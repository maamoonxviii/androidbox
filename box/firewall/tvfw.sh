#!/system/bin/sh
# Block new inbound TCP on Wi-Fi/Ethernet; allow loopback and Tailscale (tun*).
# Escape hatch: create /sdcard/tvfw-off (or /data/media/0/tvfw-off) and reboot.
[ -e /data/media/0/tvfw-off ] && exit 0
# The dashboard server on the home network talks to the box directly (Tailscale's software
# encryption on this weak CPU caps it at ~10 Mbit/s, too little for the live picture).
# Only ADB (8888) is opened, and only for that IP *and* its network card's MAC, so another device
# on the Wi-Fi can't get in just by copying the IP.
# Filled in from config.env (SERVER_LAN_IP, SERVER_LAN_MAC) by scripts/40-firewall.sh.
TRUSTED_LAN=""
TRUSTED_MAC=""
for T in iptables ip6tables; do
  $T -N tvfw 2>/dev/null; $T -F tvfw
  $T -A tvfw -i lo -j RETURN
  $T -A tvfw -i tun+ -j RETURN
  [ "$T" = iptables ] && for ip in $TRUSTED_LAN; do for i in wlan+ eth+; do
    $T -A tvfw -i $i -s "$ip" -m mac --mac-source "$TRUSTED_MAC" -p tcp --dport 8888 -j RETURN
  done; done
  $T -A tvfw -i wlan+ -p tcp --syn -j DROP
  $T -A tvfw -i eth+ -p tcp --syn -j DROP
  $T -C INPUT -j tvfw 2>/dev/null || $T -I INPUT 1 -j tvfw
done

# Apps that never need the internet get none (FLauncher 0.18.0 ships Firebase analytics).
NOINET="me.efesser.flauncher"
for T in iptables ip6tables; do
  $T -N tvfw_out 2>/dev/null; $T -F tvfw_out
  for p in $NOINET; do
    uid=$(stat -c %u /data/data/$p 2>/dev/null) && $T -A tvfw_out -m owner --uid-owner "$uid" -j REJECT
  done
  $T -C OUTPUT -j tvfw_out 2>/dev/null || $T -I OUTPUT 1 -j tvfw_out
done
