#!/bin/sh
# Lets Android emulators and USB-connected phones reach the local PocketBase
# (stebbins-admin ./run.sh) at http://localhost:8090, the URL in .env.local.
#   ./scripts/android-localhost.sh          forwards port 8090
#   ./scripts/android-localhost.sh 9000     forwards another port
# Run it again after restarting the emulator or reconnecting a phone; adb forgets the mapping.
set -eu

die() { printf 'Error: %s\n' "$1" >&2; exit 1; }

case "${1:-}" in -h|--help) sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;; esac
PORT="${1:-8090}"

ADB=$(command -v adb || true)
[ -z "$ADB" ] && [ -n "${ANDROID_HOME:-}" ] && ADB="$ANDROID_HOME/platform-tools/adb"
[ -x "${ADB:-}" ] || die "adb not found. Install Android platform-tools or set ANDROID_HOME."

DEVICES=$("$ADB" devices | awk 'NR > 1 && $2 == "device" { print $1 }')
[ -n "$DEVICES" ] || die "No Android device or emulator connected. Start one first."

for d in $DEVICES; do
  "$ADB" -s "$d" reverse "tcp:$PORT" "tcp:$PORT" > /dev/null
  echo "$d: localhost:$PORT -> this Mac's localhost:$PORT"
done

if ! curl -s -o /dev/null "http://127.0.0.1:$PORT/api/health"; then
  echo "Note: nothing answers on port $PORT yet. Start PocketBase with stebbins-admin/run.sh."
fi
