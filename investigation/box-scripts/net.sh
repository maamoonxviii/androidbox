echo "== qw.rc =="; cat /system/etc/init/qw.rc
echo "== socket inode -> process =="
for p in /proc/[0-9]*; do pid=${p#/proc/}; for f in $p/fd/*; do l=$(readlink $f 2>/dev/null); case "$l" in socket:*) echo "${l#socket:} $pid $(tr '\0' ' ' < $p/cmdline | cut -c1-60)";; esac; done; done > /data/local/tmp/sockmap.txt
for t in tcp tcp6 udp udp6; do echo "== /proc/net/$t =="; cat /proc/net/$t; done
echo "== sockmap =="; cat /data/local/tmp/sockmap.txt
echo "== netstat =="; netstat -tunap 2>/dev/null || toybox netstat -tunap 2>/dev/null
