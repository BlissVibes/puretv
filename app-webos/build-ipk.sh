#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DIST_DIR="$SCRIPT_DIR/dist"

echo "1. Running PureTV webOS unit & ES5 compatibility tests..."
node "$SCRIPT_DIR/test/adblock.test.js"

echo "2. Packaging LG webOS .ipk (app + local ad-block JS service)..."
mkdir -p "$DIST_DIR"
rm -f "$DIST_DIR"/*.ipk
ares-package "$SCRIPT_DIR/app" "$SCRIPT_DIR/service" -o "$DIST_DIR"

echo "Done! Package created:"
ls -lh "$DIST_DIR"/*.ipk
