#!/usr/bin/env bash
# Removes ur-netpilot and its hotspot profile. Known WiFi profiles are left as they are.
set -uo pipefail
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }
systemctl disable --now ur-netpilot.service 2>/dev/null
rm -f /etc/systemd/system/ur-netpilot.service /usr/local/sbin/ur-netpilot
systemctl daemon-reload
nmcli connection delete ur-hotspot 2>/dev/null
rm -rf /etc/ur-netpilot
echo "ur-netpilot removed"
