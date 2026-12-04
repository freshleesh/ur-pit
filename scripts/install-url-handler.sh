#!/usr/bin/env bash
# Makes ur-pitwall:// links open the UR Pitwall viewer (Linux desktop, per user, no sudo).
# The Control Board's "Open Pitwall" button uses them: ur-pitwall://HOST:PORT[?token=T]
#
# Usage: pitwall/scripts/install-url-handler.sh [path/to/ur-pitwall]
#   default: ur-pitwall on PATH, else target/release/ur-pitwall of this repo
# Undo:  rm ~/.local/bin/ur-pitwall-url ~/.local/share/applications/ur-pitwall-url.desktop
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"
BIN="${1:-$(command -v ur-pitwall || true)}"
[ -n "$BIN" ] || BIN="$HERE/target/release/ur-pitwall"
[ -x "$BIN" ] || { echo "ur-pitwall not found ($BIN). Build it: (cd pitwall && cargo build --release -p ur-pitwall)"; exit 1; }
BIN="$(realpath "$BIN")"
mkdir -p ~/.local/bin ~/.local/share/applications
cat > ~/.local/bin/ur-pitwall-url <<WRAP
#!/usr/bin/env bash
# ur-pitwall://HOST:PORT[?token=T] -> ur-pitwall --connect HOST:PORT [--token T]
u="\${1#ur-pitwall://}"; u="\${u%/}"
addr="\${u%%\?*}"; q=""; [ "\$u" != "\$addr" ] && q="\${u#*\?}"
addr="\${addr%/}"
case "\$addr" in *[!A-Za-z0-9.:_\[\]-]*|"") echo "bad address: \$addr" >&2; exit 2 ;; esac
tok=""; for kv in \${q//&/ }; do [ "\${kv%%=*}" = token ] && tok="\${kv#token=}"; done
case "\$tok" in *[!A-Za-z0-9._-]*) echo "bad token" >&2; exit 2 ;; esac
exec "$BIN" --connect "\$addr" \${tok:+--token "\$tok"}
WRAP
chmod +x ~/.local/bin/ur-pitwall-url
cat > ~/.local/share/applications/ur-pitwall-url.desktop <<DESK
[Desktop Entry]
Type=Application
Name=UR Pitwall (link)
Comment=Opens ur-pitwall:// links from the UNICORN Racing Control Board
Exec=$HOME/.local/bin/ur-pitwall-url %u
Icon=$HERE/assets/brand/app_icon.png
Terminal=false
NoDisplay=true
MimeType=x-scheme-handler/ur-pitwall;
DESK
xdg-mime default ur-pitwall-url.desktop x-scheme-handler/ur-pitwall
update-desktop-database ~/.local/share/applications 2>/dev/null || true
echo "ur-pitwall:// links now open $BIN"
echo "test: xdg-open ur-pitwall://127.0.0.1:7400"
