#!/usr/bin/env bash
# Multiwatch container entrypoint.
#
# Modes:
#   kiosk (default when MW_VIDEO or MW_WATCH_URL is set): local Node server +
#     supervised headless Chromium playing the loop URL through the local
#     proxy bridge.
#   web (no MW_VIDEO/MW_WATCH_URL, or MW_KIOSK=0): local Node server only.
#
# The container starts as root only to take ownership of a mounted /data
# volume, then re-executes as the unprivileged `node` user. tini is PID 1 when
# the image entrypoint is used, so signals and zombies are handled correctly.
set -euo pipefail

PORT="${PORT:-8787}"
BRIDGE_PORT="${MULTIWATCH_BRIDGE_PORT:-8899}"
PROXIES="${MW_PROXIES:-15}"
RETRY="${MW_RETRY:-15}"
NO_SANDBOX="${MW_NO_SANDBOX:-1}"
PROFILE="${MW_PROFILE_DIR:-/tmp/multiwatch-kiosk}"
KIOSK="${MW_KIOSK:-auto}"

if [ -x /app/deploy/docker-entrypoint.sh ]; then
  APP_DIR="/app"
else
  APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fi

log() {
  printf '[%s] [multiwatch] %s\n' "$(date -Is 2>/dev/null || date)" "$*"
}

POOL_FILE="${MULTIWATCH_POOL_FILE:-/data/proxy-pool.json}"
DATA_FILE="${MULTIWATCH_DATA_FILE:-/data/state.json}"
POOL_DIR="$(dirname "$POOL_FILE")"
DATA_DIR="$(dirname "$DATA_FILE")"

# Mounted volumes (Docker named volumes, Compose, Fly) arrive owned by root.
# Take ownership, then re-exec this script as `node` so the server, proxy pool
# and Chromium all run unprivileged.
if [ "$(id -u)" = "0" ]; then
  mkdir -p "$POOL_DIR" "$DATA_DIR" "$PROFILE"
  # Chromium reads $HOME for its crash database and profile; Docker sets HOME
  # from the image user (root), so point it at the unprivileged user's home
  # before dropping privileges.
  export HOME=/home/node
  mkdir -p "$HOME"
  chown node:node "$HOME" 2>/dev/null || true
  # /data is the default volume; ignore if a custom path is not present.
  if [ -d /data ]; then
    chown -R node:node /data 2>/dev/null || true
  fi
  for dir in "$POOL_DIR" "$DATA_DIR" "$PROFILE"; do
    chown node:node "$dir" 2>/dev/null || true
  done
  if command -v setpriv >/dev/null 2>&1; then
    if setpriv --reuid=node --regid=node --init-groups true 2>/dev/null; then
      exec setpriv --reuid=node --regid=node --init-groups "$0" "$@"
    elif setpriv --reuid=node --regid=node --clear-groups true 2>/dev/null; then
      exec setpriv --reuid=node --regid=node --clear-groups "$0" "$@"
    fi
  fi
  log "warning: setpriv unavailable; running as root"
fi

# Running with `--user node` (or setpriv fallback) can leave HOME pointing at
# a directory the user cannot write to. Move it under the writable profile.
if [ -z "${HOME:-}" ] || [ ! -w "${HOME:-}" ]; then
  export HOME="${PROFILE}/home"
fi
mkdir -p "$PROFILE" "$HOME" 2>/dev/null || true

# Explicit command override: `docker run IMAGE sh` etc.
if [ "$#" -gt 0 ]; then
  exec "$@"
fi

want_kiosk=0
case "$KIOSK" in
  0|false|FALSE|no|off) want_kiosk=0 ;;
  1|true|TRUE|yes|on) want_kiosk=1 ;;
  auto|"")
    if [ -n "${MW_VIDEO:-}" ] || [ -n "${MW_WATCH_URL:-}" ]; then
      want_kiosk=1
    fi
    ;;
  *)
    log "unknown MW_KIOSK=$KIOSK (use auto|1|0); using auto" >&2
    if [ -n "${MW_VIDEO:-}" ] || [ -n "${MW_WATCH_URL:-}" ]; then
      want_kiosk=1
    fi
    ;;
esac

if [ "$want_kiosk" = "0" ]; then
  log "mode: web server only on ${HOST:-0.0.0.0}:${PORT} (set MW_VIDEO to enable kiosk loop)"
  exec node "$APP_DIR/server/index.js"
fi

CHROME="${MULTIWATCH_CHROMIUM:-$(command -v chromium || command -v chromium-browser || command -v google-chrome || command -v google-chrome-stable || true)}"
if [ -z "$CHROME" ] || [ ! -x "$CHROME" ]; then
  log "no Chromium binary found (set MULTIWATCH_CHROMIUM)" >&2
  exit 1
fi

if [ -z "${MW_WATCH_URL:-}" ]; then
  if [ -z "${MW_VIDEO:-}" ]; then
    log "set MW_VIDEO to a YouTube URL or video ID (or MW_WATCH_URL), or MW_KIOSK=0 for web-only mode" >&2
    exit 1
  fi
  MW_WATCH_URL="$(node "$APP_DIR/deploy/loop-url.mjs" "$MW_VIDEO" \
    --proxies "$PROXIES" --retry "$RETRY" --origin "http://127.0.0.1:${PORT}")"
fi

HEALTH_URL="http://127.0.0.1:${PORT}/api/health"
mkdir -p "$PROFILE"

log "mode: kiosk loop"
log "server:   http://${HOST:-0.0.0.0}:${PORT} (bridge 127.0.0.1:${BRIDGE_PORT})"
log "chromium: ${CHROME}"
log "watch:    ${MW_WATCH_URL}"

node "$APP_DIR/server/index.js" &
SERVER_PID=$!
CHROME_PID=""
STOPPING=0

stop_children() {
  # TERM first so the server can flush state and close bridges; escalate after 5s.
  for pid in "$CHROME_PID" "$SERVER_PID"; do
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      kill -TERM "$pid" 2>/dev/null || true
    fi
  done
  for _ in $(seq 1 20); do
    alive=0
    for pid in "$CHROME_PID" "$SERVER_PID"; do
      if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
        alive=1
      fi
    done
    [ "$alive" = "0" ] && break
    sleep 0.25
  done
  for pid in "$CHROME_PID" "$SERVER_PID"; do
    if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
      kill -KILL "$pid" 2>/dev/null || true
    fi
  done
  wait 2>/dev/null || true
}

handle_stop() {
  if [ "$STOPPING" = "1" ]; then
    return
  fi
  STOPPING=1
  trap - TERM INT EXIT
  log "stopping"
  stop_children
  log "stopped"
  exit 0
}
trap handle_stop TERM INT
trap 'rc=$?; trap - TERM INT EXIT; if [ "$STOPPING" = "0" ]; then stop_children; fi; exit "$rc"' EXIT

ready=0
for _ in $(seq 1 60); do
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    log "server exited before becoming healthy" >&2
    exit 1
  fi
  if curl -fsS --max-time 2 "$HEALTH_URL" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then
  log "server not healthy at $HEALTH_URL after 60s" >&2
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

backoff=3
while true; do
  started="$(date +%s)"
  "$CHROME" "${FLAGS[@]}" "$MW_WATCH_URL" &
  CHROME_PID=$!
  set +e
  wait "$CHROME_PID"
  rc=$?
  set -e
  CHROME_PID=""
  if ! kill -0 "$SERVER_PID" 2>/dev/null; then
    log "server exited; stopping container" >&2
    exit 1
  fi
  ran=$(( $(date +%s) - started ))
  if [ "$ran" -ge 60 ]; then
    backoff=3
  fi
  log "chromium exited (rc=${rc}) after ${ran}s; restarting in ${backoff}s" >&2
  sleep "$backoff"
  backoff=$(( backoff * 2 ))
  if [ "$backoff" -gt 30 ]; then
    backoff=30
  fi
done
