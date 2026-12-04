#!/usr/bin/env bash
# Installs ur-netpilot (run once with sudo). Does not change the current connection.
# Times are in /etc/ur-netpilot/netpilot.conf (FAST=10 s scan, WAIT=30 s for a known WiFi).
#   sudo ./install.sh [HOTSPOT_SSID] [ROUTER_SSID] [BAND bg|a]   defaults: <hostname>, the WiFi in use now, bg (2.4 GHz)
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }
HERE="$(cd "$(dirname "$0")" && pwd)"
SSID="${1:-$(hostname)}"; BAND="${3:-bg}"
DEV=$(nmcli -t -f DEVICE,TYPE device | awk -F: '$2=="wifi"{print $1; exit}')
[ -n "$DEV" ] || { echo "no WiFi device"; exit 1; }
CUR=$(nmcli -t -f NAME,DEVICE connection show --active | awk -F: -v d="$DEV" '$2==d{print $1; exit}')
ROUTER="${2:-$( [ -n "$CUR" ] && nmcli -g 802-11-wireless.ssid connection show "$CUR" || true )}"
install -m 755 "$HERE/ur-netpilot" /usr/local/sbin/ur-netpilot
mkdir -p /etc/ur-netpilot && chmod 700 /etc/ur-netpilot
[ -f /etc/ur-netpilot/netpilot.conf ] || printf 'FAST=10\nWAIT=30\nRESCAN=120\nHOTSPOT=ur-hotspot\n' > /etc/ur-netpilot/netpilot.conf
if ! nmcli -t -f NAME connection show | grep -qx ur-hotspot; then
  PSK=$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 14)
  nmcli connection add type wifi ifname "$DEV" con-name ur-hotspot autoconnect no ssid "$SSID" \
    802-11-wireless.mode ap 802-11-wireless.band "$BAND" ipv4.method shared ipv4.addresses 10.42.0.1/24 \
    ipv6.method disabled wifi-sec.key-mgmt wpa-psk wifi-sec.psk "$PSK" >/dev/null
  echo "$PSK" > /etc/ur-netpilot/hotspot.psk && chmod 600 /etc/ur-netpilot/hotspot.psk
fi
cat > /etc/systemd/system/ur-netpilot.service <<UNIT
[Unit]
Description=UNICORN Racing: join a known WiFi, else open a hotspot
After=NetworkManager.service
Wants=NetworkManager.service
[Service]
ExecStart=/usr/local/sbin/ur-netpilot run
Restart=always
RestartSec=5
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
[ -n "$ROUTER" ] && /usr/local/sbin/ur-netpilot router "$ROUTER" >/dev/null
systemctl enable ur-netpilot.service >/dev/null 2>&1
systemctl restart ur-netpilot.service   # picks up a new script (a running bash keeps the old one)
echo "installed. hotspot: SSID '$(nmcli -g 802-11-wireless.ssid connection show ur-hotspot)', password: $(cat /etc/ur-netpilot/hotspot.psk) (also in /etc/ur-netpilot/hotspot.psk, root only)"
echo "preferred WiFi: ${ROUTER:-none} (change any time: sudo ur-netpilot router SSID [PASSWORD])"
echo "try it safely: sudo ur-netpilot test 180    (hotspot for 3 min, then back to the current WiFi)"
echo "undo: sudo $HERE/uninstall.sh"
