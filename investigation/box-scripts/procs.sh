# Usage: sh procs.sh <pid> [<pid> ...]   (the PIDs you want explained, e.g. from `ps -A`)
for p in "$@"; do
  echo "== PID $p: $(tr '\0' ' ' < /proc/$p/cmdline) | exe=$(readlink /proc/$p/exe)"
done
echo "== init rc mentions =="
grep -rnE 'qw|app_process|dom2reg|systemmix|kmsgd|isomount' /system/etc/init /vendor/etc/init /init.rc /system/etc/init/hw 2>/dev/null | head -40
Q=$(readlink /proc/$(pidof qw | cut -d' ' -f1)/exe 2>/dev/null)
[ -n "$Q" ] && { echo "== qw binary: $Q =="; ls -la "$Q"; md5sum "$Q"; echo "== qw fds =="; ls -l /proc/$(pidof qw | cut -d' ' -f1)/fd 2>/dev/null | head -30; }
for p in "$@"; do
  echo "== $p environ (CLASSPATH) =="; tr '\0' '\n' < /proc/$p/environ | grep -E 'CLASSPATH'
  echo "== $p non-device fds =="; ls -l /proc/$p/fd 2>/dev/null | grep -vE 'socket|pipe|anon_inode|/dev/' | head -20
done
