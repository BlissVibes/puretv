#!/usr/bin/env bash
# One-command Wi-Fi installer for PureTV on LG webOS TV (webOS 3.5 - 25).
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/BlissVibes/puretv/firetv/scripts/install-lg.sh | bash -s -- <LG_TV_IP> <PASSPHRASE>
set -euo pipefail

IPK_URL="https://github.com/BlissVibes/puretv/releases/download/lg-webos-v1.18.0/com.puretv.twitch.webos_1.18.0_all.ipk"
APP_ID="com.puretv.twitch.webos"
DEVICE_NAME="lgtv"

TV_IP="${1:-}"
PASSPHRASE="${2:-}"

if [ -z "$TV_IP" ]; then
    printf "Enter your LG TV IP address (from Developer Mode app): "
    read -r TV_IP < /dev/tty
fi
if [ -z "$PASSPHRASE" ]; then
    printf "Enter your LG TV Passphrase (from Developer Mode app): "
    read -r PASSPHRASE < /dev/tty
fi
if [ -z "$TV_IP" ] || [ -z "$PASSPHRASE" ]; then
    echo "Both LG TV IP and Passphrase are required. Exiting." >&2
    exit 1
fi

if ! command -v ares-install >/dev/null 2>&1; then
    echo "Installing @webos-tools/cli..."
    npm install -g @webos-tools/cli
fi

TMP_IPK="$(mktemp /tmp/puretv-lg-XXXXXX.ipk)"
trap 'rm -f "$TMP_IPK"' EXIT

echo "1/4 Registering LG TV ($TV_IP)..."
ares-setup-device --remove "$DEVICE_NAME" >/dev/null 2>&1 || true
ares-setup-device --add "$DEVICE_NAME" --info "host=$TV_IP" --info "port=9922" --info "username=prisoner" >/dev/null

echo "2/4 Fetching TV SSH key..."
printf "%s\n" "$PASSPHRASE" | ares-novacom --device "$DEVICE_NAME" --getkey

echo "3/4 Downloading PureTV for LG webOS..."
curl -fSL "$IPK_URL" -o "$TMP_IPK"

echo "4/4 Installing and launching PureTV..."
ares-install --device "$DEVICE_NAME" "$TMP_IPK"
ares-launch --device "$DEVICE_NAME" "$APP_ID"

echo "Done! PureTV is installed and running on your LG TV ($TV_IP)."
