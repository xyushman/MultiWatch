#!/usr/bin/env bash
# Multiwatch container entrypoint.
#
# Runs the Node server, which serves the built wall, the proxy pool and the
# background playback manager. When background playback is enabled (MW_VIDEO /
# MW_WATCH_URL at boot, or loop mode started from the UI) the server itself
# supervises one headless Chromium worker per screen. Closing every browser
# tab/window therefore does not stop playback, and any browser that opens the
# app later attaches to the workers' live positions.
#
# Web-only mode: leave MW_VIDEO/MW_WATCH_URL unset, or set MW_KIOSK=0 /
# MULTIWATCH_BACKGROUND=0. No Chromium is started, but the wall and proxy pool
# work normally.
#
# The container starts as root only to take ownership of mounted /data paths
# and re-executes as the unprivileged `node` user. tini is PID 1, so SIGTERM
# reaches the server and its Chromium workers are stopped cleanly.
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

log() {
  printf '[%s] [multiwatch] %s\n' "$(date -Is 2>/dev/null || date)" "$*"
}

POOL_FILE="${MULTIWATCH_POOL_FILE:-/data/proxy-pool.json}"
DATA_FILE="${MULTIWATCH_DATA_FILE:-/data/state.json}"
BACKGROUND_FILE="${MULTIWATCH_BACKGROUND_FILE:-/data/background.json}"
PROFILE_ROOT="${MW_PROFILE_DIR:-/tmp/multiwatch-kiosk}"

# Panel hosts (Altare / Heliactyl / Pterodactyl) allocate a public port and
# inject it as SERVER_PORT. The image's default PORT=8787 is only a fallback
# for plain Docker/Fly, so listen on the allocated port when one is provided.
if [ -n "${SERVER_PORT:-}" ]; then
  export PORT="$SERVER_PORT"
fi
POOL_DIR="$(dirname "$POOL_FILE")"
DATA_DIR="$(dirname "$DATA_FILE")"
BACKGROUND_DIR="$(dirname "$BACKGROUND_FILE")"

if [ "$(id -u)" = "0" ]; then
  mkdir -p "$POOL_DIR" "$DATA_DIR" "$BACKGROUND_DIR" "$PROFILE_ROOT"
  # Chromium reads $HOME for its crash database and profile; the image's
  # default HOME belongs to root, so point it at the unprivileged user first.
  export HOME=/home/node
  mkdir -p "$HOME"
  chown node:node "$HOME" 2>/dev/null || true
  for dir in "$POOL_DIR" "$DATA_DIR" "$BACKGROUND_DIR" "$PROFILE_ROOT"; do
    chown -R node:node "$dir" 2>/dev/null || true
  done
  if command -v setpriv >/dev/null 2>&1; then
    if setpriv --reuid=node --regid=node --init-groups true 2>/dev/null; then
      exec setpriv --reuid=node --regid=node --init-groups "$0" "$@"
    elif setpriv --reuid=node --regid=node --clear-groups true 2>/dev/null; then
      exec setpriv --reuid=node --regid=node --clear-groups "$0" "$@"
    fi
  fi
  if command -v runuser >/dev/null 2>&1; then
    exec runuser -u node -- "$0" "$@"
  fi
  log "cannot drop privileges to the node user" >&2
  exit 1
fi

mkdir -p "$PROFILE_ROOT" 2>/dev/null || true
log "starting server (port ${PORT:-8787}; background playback: ${MULTIWATCH_BACKGROUND:-auto}${MW_KIOSK:+, MW_KIOSK=${MW_KIOSK}})"
exec node "$APP_DIR/server/index.js"
