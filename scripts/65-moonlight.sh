#!/usr/bin/env bash
# Apply the Moonlight settings for the JVC CRT (box/moonlight/jvc-crt.sh). Open Moonlight once first.
. "$(dirname "$0")/lib.sh"
connect_box
root_script "$ROOT/box/moonlight/jvc-crt.sh"
