#!/usr/bin/env bash
# One-command Wi-Fi installer for PureTV on Amazon Fire TV / Android TV.
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/BlissVibes/puretv/firetv/scripts/install-firetv.sh | bash -s -- <FIRE_TV_IP>
set -euo pipefail

APK_URL="https://github.com/BlissVibes/puretv/releases/download/firetv-latest/PureTV-FireTV-AndroidTV.apk"
PKG="com.blissvibes.puretv.tv"

TV_IP="${1:-}"
if [ -z "$TV_IP" ]; then
    printf "Enter your Fire TV / Android TV IP address (e.g. 192.168.1.50): "
    read -r TV_IP < /dev/tty
fi
if [ -z "$TV_IP" ]; then
    echo "No IP address provided. Exiting." >&2
    exit 1
fi

# Locate adb
ADB=""
if command -v adb >/dev/null 2>&1; then
    ADB="$(command -v adb)"
elif [ -x "$HOME/Library/Android/sdk/platform-tools/adb" ]; then
    ADB="$HOME/Library/Android/sdk/platform-tools/adb"
elif [ -x "/opt/homebrew/bin/adb" ]; then
    ADB="/opt/homebrew/bin/adb"
fi

if [ -z "$ADB" ]; then
    echo "adb is not installed yet."
    if command -v brew >/dev/null 2>&1; then
        echo "Installing Android platform-tools (adb) via Homebrew..."
        brew install --cask android-platform-tools
        ADB="$(command -v adb || echo /opt/homebrew/bin/adb)"
    else
        echo "Please install Android platform-tools (adb) and re-run this command." >&2
        exit 1
    fi
fi

TMP_APK="$(mktemp /tmp/puretv-firetv-XXXXXX.apk)"
trap 'rm -f "$TMP_APK"' EXIT

echo "1/3 Downloading PureTV for Fire TV..."
curl -fSL "$APK_URL" -o "$TMP_APK"

echo "2/3 Connecting to Fire TV at $TV_IP:5555..."
echo "    (If your TV asks 'Allow USB debugging?', check 'Always allow' and click OK.)"
"$ADB" connect "${TV_IP}:5555" || true
sleep 2

# Wait briefly if user is accepting the TV prompt
for _ in 1 2 3 4 5; do
    if "$ADB" -s "${TV_IP}:5555" get-state 2>/dev/null | grep -q "device"; then
        break
    fi
    sleep 2
done

echo "3/3 Installing PureTV on $TV_IP..."
"$ADB" -s "${TV_IP}:5555" install -r "$TMP_APK"

echo "Launching PureTV..."
"$ADB" -s "${TV_IP}:5555" shell monkey -p "$PKG" -c android.intent.category.LEANBACK_LAUNCHER 1 >/dev/null 2>&1 || true

echo "Done! PureTV is installed on your Fire TV ($TV_IP)."
