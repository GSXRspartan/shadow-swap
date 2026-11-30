#!/usr/bin/env bash
# Shadow Swap L1 Bridge — extension build script.
#
# Packages the browser extension as a .zip file ready for Chrome/Edge loading.
# No bundler needed: the extension uses plain ES modules.
#
# Usage:
#   bash browser-extension/scripts/build.sh
#   bash browser-extension/scripts/build.sh --out /tmp/my-build
#
# Output:
#   browser-extension/dist/shadow-swap-l1-bridge-<version>.zip
#
# Prerequisites: bash, zip, node >= 18

set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXT_DIR="$(dirname "$SCRIPT_DIR")"
ROOT_DIR="$(dirname "$EXT_DIR")"

VERSION=$(node -p "require('${EXT_DIR}/package.json').version")
OUT_DIR="${1:-$EXT_DIR/dist}"

mkdir -p "$OUT_DIR"
OUT_FILE="$OUT_DIR/shadow-swap-l1-bridge-${VERSION}.zip"

echo "Building Shadow Swap L1 Bridge extension v${VERSION}"

# Check companion revision matches what bridge.mjs expects
COMPANION="$ROOT_DIR/tools/l1-companion/companion.mjs"
if [ -f "$COMPANION" ]; then
  PROTO_SRC=$(grep 'PROTO_SOURCE' "$COMPANION" | head -1)
  echo "Companion: ${PROTO_SRC}"
fi

# Build icon PNGs if ImageMagick is available, else use pre-built assets
if command -v convert &>/dev/null && [ ! -f "$EXT_DIR/icons/icon48.png" ]; then
  for SIZE in 16 48 128; do
    convert -size "${SIZE}x${SIZE}" xc:'#1a1f29' \
      -fill '#58a6ff' -draw "circle $((SIZE/2)),$((SIZE/2)) $((SIZE/2)),$((SIZE/4))" \
      "$EXT_DIR/icons/icon${SIZE}.png" 2>/dev/null || true
  done
fi

cd "$EXT_DIR"
rm -f "$OUT_FILE"

zip -r "$OUT_FILE" \
  manifest.json \
  popup.html \
  options.html \
  src/background.js \
  src/content.js \
  src/constants.js \
  src/popup.js \
  src/options.js \
  icons/ \
  -x "*.DS_Store" "*.swp" "*~"

echo ""
echo "Built: $OUT_FILE"
echo ""
echo "To install in Chrome:"
echo "  1. Navigate to chrome://extensions/"
echo "  2. Enable 'Developer mode' (top right)"
echo "  3. Click 'Load unpacked' and select: $EXT_DIR"
echo "  OR drag $OUT_FILE onto chrome://extensions/"
echo ""
echo "IMPORTANT: Note the extension ID shown in Chrome."
echo "If the Shadow Swap domain list in manifest.json does not include your host,"
echo "add it and reload the extension."
