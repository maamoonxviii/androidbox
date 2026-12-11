P=$(pidof com.amedia.player); O=/data/local/tmp/amd; rm -rf $O; mkdir -p $O
echo "pid=$P"; cat /proc/$P/cmdline | tr '\0' ' '; echo
cat /data/data/com.amedia.player/files/.jglogs/.jg.ri; echo
grep -vE '/system/|/apex/|/vendor/|\[stack|\[vectors|/dev/' /proc/$P/maps | grep -E ' r' > $O/maps.txt
wc -l < $O/maps.txt
n=0
while read range perm off dev ino path; do
  s=$((0x${range%-*})); e=$((0x${range#*-})); sz=$((e-s))
  [ $sz -lt 8192 ] && continue; [ $sz -gt 33554432 ] && continue
  dd if=/proc/$P/mem of=$O/r_$n.bin bs=4096 skip=$((s/4096)) count=$((sz/4096)) 2>/dev/null
  if grep -qa 'dex.03' $O/r_$n.bin; then echo "DEX in region $n $range $path"; else rm $O/r_$n.bin; fi
  n=$((n+1))
done < $O/maps.txt
chmod -R 777 $O; ls -la $O
