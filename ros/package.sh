#!/usr/bin/env bash
# Packs a ready-to-install ur-pit for a car: the ROS nodes (built by ros/build.sh, optionally with a stack's messages),
# the web viewer and an install script, as dist/ur-pit-<git describe>-<target>.tar.gz.
#   ros/package.sh                                   standard messages (ros/target/release)
#   UR_PIT_EXTRA_MSGS="ur_msgs;vesc_msgs" ros/package.sh   the build made with those messages
# On the car:  tar xzf ur-pit-*.tar.gz && ./ur-pit-*/install.sh      (into ~/ur-pit/bin and ~/ur-pit/web)
set -euo pipefail
cd "$(dirname "$0")/.."
TGT=target; [ -n "${UR_PIT_EXTRA_MSGS:-}" ] && TGT="target-$(echo "$UR_PIT_EXTRA_MSGS" | tr ';' '-')"
BIN="ros/$TGT/release"
for f in ur_pit_board ur_pit_bridge; do [ -x "$BIN/$f" ] || { echo "missing $BIN/$f: run ros/build.sh first"; exit 1; }; done
[ -f web/dist/index.html ] || { echo "missing web/dist: (cd web && npm ci && npm run build)"; exit 1; }
VER=$(git describe --always --dirty 2>/dev/null || date +%Y%m%d)
NAME="ur-pit-$VER-${TGT#target-}"; NAME=${NAME%-target}
OUT=dist/$NAME; rm -rf "$OUT"; mkdir -p "$OUT/bin" "$OUT/web"
cp "$BIN/ur_pit_board" "$BIN/ur_pit_bridge" "$OUT/bin/"
cp -r web/dist/. "$OUT/web/"
cp docs/CONNECT.md docs/ACCESS.md "$OUT/" 2>/dev/null || true
cat > "$OUT/install.sh" <<'INS'
#!/usr/bin/env bash
# Installs this ur-pit into ~/ur-pit (or $UR_PIT_HOME): bin/ (ROS nodes) and web/. The running board keeps running;
# restart it (racestack: ur up) to use the new version.
set -euo pipefail
cd "$(dirname "$0")"
DEST=${UR_PIT_HOME:-$HOME/ur-pit}
mkdir -p "$DEST/bin" "$DEST/web"
# New files beside the old ones, then rename: works while the old binaries run ("text file busy" otherwise).
for f in bin/*; do cp "$f" "$DEST/bin/.$(basename "$f").new" && mv -f "$DEST/bin/.$(basename "$f").new" "$DEST/bin/$(basename "$f")"; done
# Same folder, new contents: a running board (docker bind mount of web/) serves the new page without a restart.
find "$DEST/web" -mindepth 1 -delete && cp -r web/. "$DEST/web/"
echo "installed $(basename "$PWD") into $DEST (web: reload the page; nodes: restart the board)"
INS
chmod +x "$OUT/install.sh"
tar -C dist -czf "dist/$NAME.tar.gz" "$NAME"
rm -rf "$OUT"
ls -la "dist/$NAME.tar.gz"
