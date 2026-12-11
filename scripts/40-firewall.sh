#!/usr/bin/env bash
# Install the boot firewall: block new inbound TCP on Wi-Fi/Ethernet, allow Tailscale (tun*) and the
# dashboard server's home-network address; cut FLauncher (Firebase analytics) off the internet.
# Writes to /system (no dm-verity on this firmware). /system is nearly full, so the four
# factory-test apps (already uninstalled by 20-debloat) are deleted to make room.
# Escape hatch: create /sdcard/tvfw-off on the box and reboot to skip the firewall.
. "$(dirname "$0")/lib.sh"
BOX=ts connect_box   # must be on Tailscale, or you lock yourself out of ADB
sed -e "s|^TRUSTED_LAN=.*|TRUSTED_LAN=\"$SERVER_LAN_IP\"|" -e "s|^TRUSTED_MAC=.*|TRUSTED_MAC=\"$SERVER_LAN_MAC\"|" \
  "$ROOT/box/firewall/tvfw.sh" > "$ROOT/.cache/tvfw.sh"
a push "$ROOT/.cache/tvfw.sh" /data/local/tmp/tvfw.sh >/dev/null
a push "$ROOT/box/firewall/tvfw.rc" /data/local/tmp/tvfw.rc >/dev/null
cat > "$ROOT/.cache/install-fw.sh" <<'EOF'
mount -o rw,remount / || exit 1
rm -rf /system/app/DragonBox /system/app/ProductTest /system/app/DragonAgingTV /system/app/Aging
cp /data/local/tmp/tvfw.sh /system/bin/tvfw.sh && chmod 755 /system/bin/tvfw.sh
cp /data/local/tmp/tvfw.rc /system/etc/init/tvfw.rc && chmod 644 /system/etc/init/tvfw.rc
chcon u:object_r:system_file:s0 /system/bin/tvfw.sh /system/etc/init/tvfw.rc
sync; rm -f /data/local/tmp/tvfw.sh /data/local/tmp/tvfw.rc
sh /system/bin/tvfw.sh && iptables -S tvfw
EOF
root_script "$ROOT/.cache/install-fw.sh"
say "Checking: ADB over Wi-Fi should now time out"
if timeout 12 "$ADB" connect "$BOX_LAN_IP:$BOX_ADB_PORT" 2>&1 | grep -q "connected to"; then
  echo "Warning: still reachable on Wi-Fi."; else echo "Blocked on Wi-Fi, reachable over Tailscale."; fi
