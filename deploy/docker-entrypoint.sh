#!/usr/bin/env bash
# Multiwatch container entrypoint: local Node server + loop-mode headless
# Chromium. Chromium is restarted if it exits; the container exits if the
# server dies so the restart policy can rebuild it.
set -euo pipefail

PORT="${PORT:-8787}"
BRIDGE_PORT="${MULTIWATCH_BRIDGE_PORT:-8899}"
PROXIES="${MW_PROXIES:-15}"
RETRY="${MW_RETRY:-15}"
NO_SANDBOX="${MW_NO_SANDBOX:-1}"
PROFILE="${MW_PROFILE_DIR:-/tmp/multiwatch-kiosk}"

if [ -x /app/deploy/docker-entrypoint.sh ]; then
  APP_DIR="/app"
else
  APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fi

CHROME="${MULTIWATCH_CHROMIUM:-$(command -v chromium || command -v chromium-browser || command -v google-chrome || command -v google-chrome-stable || true)}"
if [ -z "$CHROME" ] || [ ! -x "$CHROME" ]; then
  echo "[multiwatch] no Chromium binary found (set MULTIWATCH_CHROMIUM)" >&2
  exit 1
fi

# Mounted volumes (Docker named volumes, Compose, Fly) arrive owned by root.
# Take ownership, then re-exec this script as `node` so the server, the proxy
# pool and Chromium all run unprivileged.
if [ "$(id -u)" = "0" ]; then
  mkdir -p "$(dirname "${MULTIWATCH_POOL_FILE:-/data/proxy-pool.json}")" \
           "$(dirname "${MULTIWATCH_DATA_FILE:-/data/state.json}")" \
           "$PROFILE"
  chown -R node:node /data "$PROFILE" 2>/dev/null || true
  if command -v setpriv >/dev/null 2>&1; then
    exec setpriv --reuid=node --regid=node --init-groups "$0" "$@"
  fi
  echo "[multiwatch] warning: setpriv missing; running as root" >&2
fi

if [ -z "${MW_WATCH_URL:-}" ]; then
  if [ -z "${MW_VIDEO:-}" ]; then
    echo "[multiwatch] set MW_VIDEO to a YouTube URL or video ID (or MW_WATCH_URL to a full URL)" >&2
    exit 1
  fi
  MW_WATCH_URL="$(node "$APP_DIR/deploy/loop-url.mjs" "$MW_VIDEO" \
    --proxies "$PROXIES" --retry "$RETRY" --origin "http://127.0.0.1:${PORT}")"
fi

HEALTH_URL="http://127.0.0.1:${PORT}/api/health"
mkdir -p "$PROFILE"

echo "[multiwatch] server:  http://${HOST:-0.0.0.0}:${PORT} (bridge 127.0.0.1:${BRIDGE_PORT})"
echo "[multiwatch] chromium: ${CHROME}"
echo "[multiwatch] watch:    ${MW_WATCH_URL}"

node "$APP_DIR/server/index.js" &
SERVER_PID=$!
CHROME_PID=""

cleanup() {
  trap - TERM INT EXIT
  if [ -n "$CHROME_PID" ]; then
    kill "$CHROME_PID" 2>/dev/null || true
  fi
  kill "$SERVER_PID" 2>/dev/null || true
  wait 2>/dev/null || true
}
trap 'cleanup; exit 0' TERM INT
trap cleanup EXIT

ready=0
for _ in $(seq 1 60); do
  if curl -fsS --max-time 2 "$HEALTH_URL" >/dev/null 2>&1; then
    ready=1
    break
  fi
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "[multiwatch] server exited before becoming healthy" >&2
    exit 1
  fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then
  echo "[multiwatch] server not healthy at $HEALTH_URL after 60s" >&2
  exit 1
fi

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
  --headless=new
)
if [ "$NO_SANDBOX" = "1" ]; then
  FLAGS+=(--no-sandbox)
fi

while true; do
  "$CHROME" "${FLAGS[@]}" "$MW_WATCH_URL" &
  CHROME_PID=$!
  set +e
  wait "$CHROME_PID"
  rc=$?
  set -e
  CHROME_PID=""
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    echo "[multiwatch] server exited; stopping container" >&2
    exit 1
  fi
  echo "[multiwatch] chromium exited (rc=${rc}); restarting in 3s" >&2
  sleep 3
done
