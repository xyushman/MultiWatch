#!/bin/bash
# Multiwatch 24/7 loop mode on Lightning AI — start hook.
#
# Copy this file to ~/.lightning_studio/on_start.sh (the Studio's home
# directory). Lightning runs it every time the Studio starts, including
# restarts, so the wall comes back without manual work.
#
# It launches deploy/lightning/start-wall.sh in the background and logs to
# ~/multiwatch-logs/on_start.log.

HOME_DIR="${HOME:-/teamspace/studios/this_studio}"
REPO="${MW_REPO_DIR:-$HOME_DIR/MultiWatch}"
LOGS="$HOME_DIR/multiwatch-logs"
mkdir -p "$LOGS"

STAMP="$(date -Is 2>/dev/null || date)"

if [ -f "$REPO/deploy/lightning/start-wall.sh" ]; then
  nohup bash "$REPO/deploy/lightning/start-wall.sh" >> "$LOGS/on_start.log" 2>&1 &
  echo "[$STAMP] launched start-wall.sh (pid $!)" >> "$LOGS/on_start.log"
else
  echo "[$STAMP] repo not found at $REPO — run: git clone https://github.com/xyushman/MultiWatch.git $REPO" >> "$LOGS/on_start.log"
fi
