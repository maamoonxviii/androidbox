# Moonlight tuned for the JVC C-JT14EP (PAL 576i50, 4:3) with the box on the "CRT TV preset"
# (1080p50 out to an HDMI-to-SCART converter). Run as root on the box (scripts/65-moonlight.sh does it).
F=/data/data/com.limelight/shared_prefs/com.limelight_preferences.xml
[ -f "$F" ] || { echo "Open Moonlight once first."; exit 1; }
am force-stop com.limelight
set_s() { sed -i "s#<string name=\"$1\">[^<]*</string>#<string name=\"$1\">$2</string>#" "$F"; }
set_i() { sed -i "s#<int name=\"$1\" value=\"[0-9]*\" />#<int name=\"$1\" value=\"$2\" />#" "$F"; }
set_b() { sed -i "s#<boolean name=\"$1\" value=\"[a-z]*\" />#<boolean name=\"$1\" value=\"$2\" />#" "$F"; }
set_s list_resolution 1280x720     # more detail than the tube's 576 lines; 1080p only costs bandwidth
set_s list_fps 50                  # matches the 50 Hz output: no judder
set_b checkbox_unlock_fps true     # lets the 50 fps value stick
set_i seekbar_bitrate_kbps 15000   # clean 720p50, lots of Wi-Fi headroom
set_s video_format auto            # HEVC when available (hardware decoded on this chip)
set_s frame_pacing balanced        # smooth playback
set_b checkbox_stretch_video true  # fill the area set by the dashboard's edge controls exactly
set_b checkbox_full_range false    # TVs expect limited range
set_b checkbox_enable_hdr false
set_s list_audio_config 2          # stereo
set_b checkbox_host_audio true     # Sunshine then leaves the Windows output alone (headphones/speakers selectable); TV gets a copy
restorecon "$F"
grep -E 'list_resolution|list_fps|bitrate|frame_pacing|video_format' "$F"
