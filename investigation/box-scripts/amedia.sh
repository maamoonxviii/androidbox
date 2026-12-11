echo "== accessibility enabled =="; settings get secure enabled_accessibility_services; settings get secure accessibility_enabled
echo "== amedia data =="; ls -laR /data/data/com.amedia.player 2>&1 | head -60
echo "== amedia prefs =="; cat /data/data/com.amedia.player/shared_prefs/*.xml 2>/dev/null | head -80
echo "== amedia process =="; ps -A | grep -i amedia
echo "== logcat amedia/jiagu (recent) =="; logcat -d -v brief 2>/dev/null | grep -iE 'amedia|jiagu|syslock|bigbigcloud|softwinner.update' | tail -40
