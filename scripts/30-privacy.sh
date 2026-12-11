#!/usr/bin/env bash
# Turn off the vendor's persistent logging (awlogd/kmsgd) and Google tracking/reporting switches.
. "$(dirname "$0")/lib.sh"
connect_box
root_script "$ROOT/box/privacy.sh"
