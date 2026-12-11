# vendor persistent logging off
setprop persist.debug.logcat.enable false
setprop persist.debug.kernel_log.enable false
setprop persist.debug.logpersistd false
setprop persist.debug.crashdump.enable false
stop awlog_logcatd; stop awlog_kmsgd
rm -rf /data/media/awlog
# Google tracking / reporting
settings put secure send_action_app_error 0
settings put global send_action_app_error 0
settings put global wifi_scan_always_enabled 0
settings put global ble_scan_always_enabled 0
settings put global network_recommendations_enabled 0
settings put secure location_mode 0
settings put global auto_time 1
for c in com.google.android.gms/.ads.identifier.service.AdvertisingIdService com.google.android.gms/.ads.identifier.service.AdvertisingIdNotificationService; do pm disable $c 2>&1; done
echo "--- result ---"
getprop | grep -E 'persist.debug.(logcat|kernel_log|logpersistd)'; getprop init.svc.awlog_logcatd; getprop init.svc.awlog_kmsgd
ls -d /data/media/awlog 2>&1; df -h /data | tail -1
