#!/usr/bin/env bash
# Launch headless Chromium against the local Multiwatch wall in 24/7 loop mode.
# Invoked by multiwatch-kiosk.service; can also be run by hand for debugging:
#   WATCH_URL='http://127.0.0.1:8787/?...' deploy/run-kiosk.sh
set -euo pipefail

: "${WATCH_URL:?WATCH_URL is required (see deploy/vps-loop.sh)}"
PORT="${PORT:-8787}"
BRIDGE_PORT="${MULTIWATCH_BRIDGE_PORT:-8899}"
HEALTH_URL="http://127.0.0.1:${PORT}/api/health"
MODE="${MULTIWATCH_KIOSK_MODE:-headless}"
PROFILE="${MULTIWATCH_KIOSK_PROFILE:-${HOME}/.local/share/multiwatch-kiosk}"
NO_SANDBOX="${MULTIWATCH_KIOSK_NO_SANDBOX:-0}"

resolve_chrome() {
  local candidate path
  for candidate in \
    "${MULTIWATCH_CHROMIUM:-}" \
    google-chrome-stable \
    google-chrome \
    chromium \
    chromium-browser
  do
    [ -n "$candidate" ] || continue
    case "$candidate" in
      */*) path="$candidate" ;;
      *) path="$(command -v "$candidate" 2>/dev/null || true)" ;;
    esac
    [ -n "$path" ] || continue
    [ -x "$path" ] || continue
    printf '%s\n' "$path"
    return 0
  done
  return 1
}

CHROME="${MULTIWATCH_CHROMIUM:-$(resolve_chrome || true)}"
if [ -z "$CHROME" ] || [ ! -x "$CHROME" ]; then
  echo "No Chromium/Chrome binary found (set MULTIWATCH_CHROMIUM)." >&2
  exit 1
fi

# Give the wall server + bridge a moment to come up after a reboot.
ready=0
for _ in $(seq 1 60); do
  if curl -fsS --max-time 2 "$HEALTH_URL" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then
  echo "Multiwatch server is not answering at $HEALTH_URL" >&2
  exit 1
fi

mkdir -p "$PROFILE"

FLAGS=(
  --no-first-run
  --no-default-browser-check
  --disable-gpu
  --disable-dev-shm-usage
  --disable-background-timer-throttling
  --disable-backgrounding-occluded-windows
  --disable-renderer-backgrounding
  --disable-background-media-suspend
  --disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling
  --autoplay-policy=no-user-gesture-required
  --mute-audio
  --proxy-server="http://127.0.0.1:${BRIDGE_PORT}"
  --user-data-dir="$PROFILE"
  --password-store=basic
  --window-size=1280,720
  --window-position=0,0
  --hide-scrollbars
)

if [ "$NO_SANDBOX" = "1" ]; then
  FLAGS+=(--no-sandbox)
fi

if [ "$MODE" = "xvfb" ]; then
  if ! command -v xvfb-run >/dev/null 2>&1; then
    echo "MULTIWATCH_KIOSK_MODE=xvfb but xvfb-run is not installed." >&2
    exit 1
  fi
  FLAGS+=(--kiosk)
  exec xvfb-run -a -s "-screen 0 1280x720x24" "$CHROME" "${FLAGS[@]}" "$WATCH_URL"
fi

FLAGS+=(--headless=new)
exec "$CHROME" "${FLAGS[@]}" "$WATCH_URL"
