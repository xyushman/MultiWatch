#!/usr/bin/env bash
# Start (or restart) the Multiwatch loop-mode container inside a Lightning AI
# Studio. Safe to run by hand and from ~/.lightning_studio/on_start.sh.
#
# Lightning wipes Docker state and built images when a Studio restarts, so the
# image is saved to a tar in the persistent home and reloaded on the next start.
# A rebuild only happens when the tar is missing or repo sources are newer.
set -euo pipefail

HOME_DIR="${HOME:-/teamspace/studios/this_studio}"
REPO="${MW_REPO_DIR:-$HOME_DIR/MultiWatch}"
STATE="${MW_STATE_DIR:-$HOME_DIR/.multiwatch}"
IMAGE="${MW_IMAGE:-multiwatch-loop:latest}"
TAR="$STATE/multiwatch-loop.tar"
ENV_FILE="${MW_ENV_FILE:-$STATE/loop.env}"
DATA_DIR="${MW_DATA_DIR:-$HOME_DIR/multiwatch-data}"
LOG_DIR="$HOME_DIR/multiwatch-logs"
mkdir -p "$STATE" "$DATA_DIR" "$LOG_DIR"

log() { echo "[$(date -Is 2>/dev/null || date)] $*"; }

if ! command -v docker >/dev/null 2>&1; then
  log "docker is not available in this Studio"
  exit 1
fi
if [ ! -d "$REPO" ]; then
  log "repo not found at $REPO (git clone https://github.com/xyushman/MultiWatch.git $REPO)"
  exit 1
fi

# 1. Image. Rebuild when the tar is missing or any source file is newer.
if [ -f "$TAR" ]; then
  stale="$(find "$REPO" \
      \( -path "$REPO/node_modules" -o -path "$REPO/.git" -o -path "$REPO/data" -o -path "$REPO/dist" \) -prune \
      -o -type f -newer "$TAR" -print -quit 2>/dev/null || true)"
  if [ -n "$stale" ]; then
    log "source changed since saved image ($stale) — rebuilding"
    rm -f "$TAR"
  fi
fi

if [ -f "$TAR" ]; then
  if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then
    log "loading image from $TAR"
    docker load -i "$TAR" >/dev/null
  fi
else
  log "building $IMAGE from $REPO"
  docker build -t "$IMAGE" -f "$REPO/Dockerfile" "$REPO"
  log "saving image to $TAR"
  docker save -o "$TAR.tmp" "$IMAGE"
  mv -f "$TAR.tmp" "$TAR"
  log "saved $(du -h "$TAR" 2>/dev/null | cut -f1) image tar"
fi

# 2. Config. First run writes a template and stops.
if [ ! -f "$ENV_FILE" ]; then
  cat > "$ENV_FILE" <<'EOF'
# Multiwatch loop mode — edit MW_VIDEO, then run:
#   bash ~/MultiWatch/deploy/lightning/start-wall.sh
# YouTube URL, youtu.be link, or bare video ID. Single video only.
MW_VIDEO=https://www.youtube.com/watch?v=dQw4w9WgXcQ
# Fresh verified proxies requested after each video end (1-25).
MW_PROXIES=15
# Base retry delay in seconds when a cycle fails (5-600).
MW_RETRY=15
# auto = kiosk loop when MW_VIDEO is set; 0 = web wall only; 1 = require kiosk.
MW_KIOSK=auto
TZ=UTC
EOF
  log "wrote $ENV_FILE — set MW_VIDEO, then rerun: bash $REPO/deploy/lightning/start-wall.sh"
  exit 1
fi
set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a
if [ -z "${MW_VIDEO:-}" ]; then
  log "MW_VIDEO is empty in $ENV_FILE"
  exit 1
fi

# 3. Container. Always replace: an old container does not survive a restart.
docker rm -f multiwatch >/dev/null 2>&1 || true
log "starting multiwatch container"
# The image entrypoint already runs tini as PID 1, so no --init here.
docker run -d --name multiwatch --restart unless-stopped \
  -p 8787:8787 \
  -v "$DATA_DIR:/data" \
  --env-file "$ENV_FILE" \
  "$IMAGE" >/dev/null

for _ in $(seq 1 45); do
  if curl -fsS --max-time 2 http://127.0.0.1:8787/api/health >/dev/null 2>&1; then
    log "wall up on http://127.0.0.1:8787"
    exit 0
  fi
  if ! docker ps --format '{{.Names}}' 2>/dev/null | grep -qx multiwatch; then
    break
  fi
  sleep 2
done

log "container did not become healthy — last logs:"
docker logs --tail 40 multiwatch 2>&1 || true
exit 1
