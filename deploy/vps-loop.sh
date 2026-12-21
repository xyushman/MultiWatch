#!/usr/bin/env bash
# Install or update Multiwatch 24/7 loop mode on a Debian/Ubuntu VPS.
#
# What it does:
#   * installs Node.js 22 (if missing), Chromium/Chrome and curl via apt
#   * runs `npm ci` + `npm run build`
#   * writes /etc/multiwatch/multiwatch.env (MW_VIDEO, loopback host, ports)
#   * installs and starts one systemd unit:
#       multiwatch.service  Node server + proxy bridge on 127.0.0.1:8787
#
# Loop mode is driven by the server itself: one headless Chromium background
# worker per screen (MW_BACKGROUND_SCREENS, default 1), each with its own
# profile and proxy bridge (127.0.0.1:8900 + screen - 1). Closing every browser
# tab does not stop playback; reopening the wall attaches at the live position.
# When a screen's video ends its worker verifies fresh proxies, switches that
# screen's exit and replays. Background config persists in data/background.json.
#
# Usage:
#   sudo bash deploy/vps-loop.sh --video 'https://www.youtube.com/watch?v=...'
#   sudo bash deploy/vps-loop.sh --video dQw4w9WgXcQ --proxies 15 --retry 15
#   sudo bash deploy/vps-loop.sh --video dQw4w9WgXcQ --screens 3
#   sudo bash deploy/vps-loop.sh --uninstall
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
DATA_DIR="${PROJECT_DIR}/data"
ENV_DIR="/etc/multiwatch"
ENV_FILE="${ENV_DIR}/multiwatch.env"
UNIT_DIR="/etc/systemd/system"
SERVER_UNIT="${UNIT_DIR}/multiwatch.service"
KIOSK_UNIT="${UNIT_DIR}/multiwatch-kiosk.service"

VIDEO=""
PROXIES="15"
SCREENS="1"
RETRY="15"
PORT="8787"
BRIDGE_PORT="8899"
RUN_USER="${SUDO_USER:-$(id -un)}"
RUN_GROUP=""
KIOSK_MODE="headless"
NO_SANDBOX="0"
NO_APT="0"
NO_START="0"
UNINSTALL="0"

usage() {
  cat <<'EOF'
Usage: sudo bash deploy/vps-loop.sh --video <youtube-url-or-id> [options]

Options:
  --video <url|id>     YouTube video to loop (required on first install)
  --proxies <1-25>     Fresh verified proxies per cycle (default 15)
  --retry <5-600>      Seconds before retrying a failed proxy switch (default 15)
  --screens <1-60>     Background screen workers, one proxy/exit each (default 1)
  --port <1-65535>     Local wall server port (default 8787)
  --bridge-port <n>    Local proxy bridge port (default 8899)
  --user <name>        Service user (default: invoking sudo user / current user)
  --mode <headless|xvfb>  Accepted for compatibility; background workers always run headless
  --no-sandbox         Start Chromium with --no-sandbox (needed on some VPS kernels)
  --no-apt             Never call apt-get (all dependencies must already exist)
  --no-start           Install units but do not start/restart them
  --uninstall          Stop and remove the systemd unit (keeps data + env file)
  -h, --help           Show this help
EOF
}

require_int() {
  local name="$1" value="$2" min="$3" max="$4"
  case "$value" in
    ''|*[!0-9]*)
      echo "error: $name must be an integer" >&2
      exit 2
      ;;
  esac
  if [ "$((10#$value))" -lt "$min" ] || [ "$((10#$value))" -gt "$max" ]; then
    echo "error: $name must be between $min and $max" >&2
    exit 2
  fi
}

while [ $# -gt 0 ]; do
  case "$1" in
    --video) VIDEO="${2:-}"; shift 2 ;;
    --video=*) VIDEO="${1#*=}"; shift ;;
    --proxies) PROXIES="${2:-}"; shift 2 ;;
    --proxies=*) PROXIES="${1#*=}"; shift ;;
    --screens) SCREENS="${2:-}"; shift 2 ;;
    --screens=*) SCREENS="${1#*=}"; shift ;;
    --retry) RETRY="${2:-}"; shift 2 ;;
    --retry=*) RETRY="${1#*=}"; shift ;;
    --port) PORT="${2:-}"; shift 2 ;;
    --port=*) PORT="${1#*=}"; shift ;;
    --bridge-port) BRIDGE_PORT="${2:-}"; shift 2 ;;
    --bridge-port=*) BRIDGE_PORT="${1#*=}"; shift ;;
    --user) RUN_USER="${2:-}"; shift 2 ;;
    --user=*) RUN_USER="${1#*=}"; shift ;;
    --mode) KIOSK_MODE="${2:-}"; shift 2 ;;
    --mode=*) KIOSK_MODE="${1#*=}"; shift ;;
    --no-sandbox) NO_SANDBOX="1"; shift ;;
    --no-apt) NO_APT="1"; shift ;;
    --no-start) NO_START="1"; shift ;;
    --uninstall) UNINSTALL="1"; shift ;;
    -h|--help) usage; exit 0 ;;
    *)
      echo "error: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [ "$(id -u)" -ne 0 ]; then
  echo "error: run as root (sudo bash deploy/vps-loop.sh ...)" >&2
  exit 1
fi

if ! command -v systemctl >/dev/null 2>&1; then
  echo "error: systemctl not found; this installer targets a systemd host" >&2
  exit 1
fi

if [ "$UNINSTALL" = "1" ]; then
  systemctl disable --now multiwatch-kiosk.service multiwatch.service 2>/dev/null || true
  rm -f "$KIOSK_UNIT" "$SERVER_UNIT"
  systemctl daemon-reload 2>/dev/null || true
  echo "Removed multiwatch.service (and any legacy multiwatch-kiosk.service)."
  echo "Kept ${ENV_FILE} and ${DATA_DIR} (delete them manually to purge; the pool file holds proxy credentials)."
  exit 0
fi

if [ ! -f "$PROJECT_DIR/package.json" ] || [ ! -f "$SCRIPT_DIR/loop-url.mjs" ]; then
  echo "error: run this from a complete multiwatch checkout (package.json + deploy/ missing)" >&2
  exit 1
fi

require_int "--proxies" "$PROXIES" 1 25
require_int "--retry" "$RETRY" 5 600
require_int "--screens" "$SCREENS" 1 60
require_int "--port" "$PORT" 1 65535
require_int "--bridge-port" "$BRIDGE_PORT" 1 65535
if [ "$PORT" = "$BRIDGE_PORT" ]; then
  echo "error: --port and --bridge-port must differ" >&2
  exit 2
fi

case "$KIOSK_MODE" in
  headless|xvfb) ;;
  *) echo "error: --mode must be headless or xvfb" >&2; exit 2 ;;
esac

if ! id -u "$RUN_USER" >/dev/null 2>&1; then
  echo "error: unknown service user: $RUN_USER" >&2
  exit 1
fi
RUN_GROUP="$(id -gn "$RUN_USER")"

if [ "$RUN_USER" != "root" ] && command -v runuser >/dev/null 2>&1; then
  if ! runuser -u "$RUN_USER" -- test -r "$PROJECT_DIR/package.json"; then
    echo "error: service user '$RUN_USER' cannot read $PROJECT_DIR" >&2
    echo "Move the repo somewhere that user can read (for example /opt/multiwatch), or pass --user root." >&2
    exit 1
  fi
fi

if [ "$RUN_USER" = "root" ] && [ "$NO_SANDBOX" = "0" ]; then
  echo "warning: service user is root; enabling --no-sandbox for Chromium (prefer --user <non-root>)" >&2
  NO_SANDBOX="1"
fi

apt_updated="0"
ensure_apt_updated() {
  if [ "$NO_APT" = "1" ]; then
    echo "error: a package install is required but --no-apt was passed" >&2
    exit 1
  fi
  if [ "$apt_updated" = "0" ]; then
    apt-get update
    apt_updated="1"
  fi
}

apt_install() {
  if [ "$NO_APT" = "1" ]; then
    echo "error: missing dependency but --no-apt was passed: $*" >&2
    exit 1
  fi
  if ! command -v apt-get >/dev/null 2>&1; then
    echo "error: apt-get not found; install the dependencies manually or use Debian/Ubuntu" >&2
    exit 1
  fi
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends "$@"
}

node_version_ok() {
  command -v node >/dev/null 2>&1 || return 1
  node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit((a === 20 && b >= 19) || (a === 22 && b >= 12) || a > 22 ? 0 : 1)'
}

if ! node_version_ok; then
  if [ "$NO_APT" = "1" ]; then
    echo "error: Node.js 20.19+ / 22.12+ is required and --no-apt was passed" >&2
    exit 1
  fi
  echo "==> Installing Node.js 22 (NodeSource)"
  if ! command -v curl >/dev/null 2>&1; then
    ensure_apt_updated
    apt_install ca-certificates curl
  fi
  ensure_apt_updated
  apt_install ca-certificates curl gnupg
  nodesource_setup="$(mktemp)"
  curl -fsSL https://deb.nodesource.com/setup_22.x -o "$nodesource_setup"
  bash "$nodesource_setup"
  rm -f "$nodesource_setup"
  apt_install nodejs
  hash -r
  if ! node_version_ok; then
    echo "error: Node.js installation did not produce a supported version" >&2
    exit 1
  fi
fi
NODE_BIN="$(command -v node)"
if ! command -v npm >/dev/null 2>&1; then
  ensure_apt_updated
  apt_install npm
fi
NPM_BIN="$(command -v npm)"
if [ -z "$NPM_BIN" ]; then
  echo "error: npm was not found after Node.js installation" >&2
  exit 1
fi

if ! command -v curl >/dev/null 2>&1; then
  ensure_apt_updated
  apt_install ca-certificates curl
fi

cmd_path() {
  local candidate="$1"
  case "$candidate" in
    */*) [ -x "$candidate" ] && printf '%s\n' "$candidate" ;;
    *) command -v "$candidate" 2>/dev/null ;;
  esac
}

resolve_chromium() {
  local candidate path
  for candidate in \
    "${MULTIWATCH_CHROMIUM:-}" \
    google-chrome-stable \
    google-chrome \
    chromium \
    chromium-browser
  do
    [ -n "$candidate" ] || continue
    path="$(cmd_path "$candidate" || true)"
    [ -n "$path" ] || continue
    if "$path" --version >/dev/null 2>&1 || "$path" --no-sandbox --version >/dev/null 2>&1; then
      printf '%s\n' "$path"
      return 0
    fi
  done
  return 1
}

CFT_BIN=""

install_cft_chromium() {
  local arch platform dest tmp_json zip url bin
  arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64) platform="linux64" ;;
    aarch64|arm64) platform="linux-arm64" ;;
    *) echo "error: Chrome for Testing is not available for architecture ${arch}" >&2; return 1 ;;
  esac
  if ! command -v unzip >/dev/null 2>&1; then
    ensure_apt_updated
    apt_install unzip
  fi
  echo "==> Installing Chrome for Testing (${platform})"
  dest="${PROJECT_DIR}/.browser"
  mkdir -p "$dest"
  tmp_json="$(mktemp)"
  if ! curl -fsSL --max-time 30 'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json' -o "$tmp_json"; then
    rm -f "$tmp_json"
    return 1
  fi
  url="$("$NODE_BIN" -e '
    const fs = require("fs");
    const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const hit = (data.channels && data.channels.Stable && data.channels.Stable.downloads
      && data.channels.Stable.downloads.chrome || []).find((x) => x.platform === process.argv[2]);
    if (hit) process.stdout.write(hit.url);
  ' "$tmp_json" "$platform" 2>/dev/null || true)"
  rm -f "$tmp_json"
  if [ -z "$url" ]; then
    echo "warning: could not resolve a Chrome for Testing download URL for ${platform}" >&2
    return 1
  fi
  zip="${dest}/cft.zip"
  if ! curl -fsSL --max-time 180 "$url" -o "$zip"; then
    rm -f "$zip"
    return 1
  fi
  rm -rf "${dest}/cft"
  mkdir -p "${dest}/cft"
  if ! unzip -q -o "$zip" -d "${dest}/cft"; then
    rm -f "$zip"
    return 1
  fi
  rm -f "$zip"
  bin="$(find "${dest}/cft" -maxdepth 3 -type f -name chrome | head -n1)"
  if [ -z "$bin" ]; then
    echo "warning: Chrome for Testing archive did not contain a chrome binary" >&2
    return 1
  fi
  chmod 755 "$bin"
  if [ -f "$(dirname "$bin")/chrome_crashpad_handler" ]; then
    chmod 755 "$(dirname "$bin")/chrome_crashpad_handler"
  fi
  chmod -R a+rX "$dest"
  CFT_BIN="$bin"
  return 0
}

install_chromium_runtime_libs() {
  if [ "$NO_APT" = "1" ]; then
    return 0
  fi
  ensure_apt_updated
  local pkgs=() name
  add_pkg() {
    for name in "$@"; do
      if apt-cache show "$name" >/dev/null 2>&1; then
        pkgs+=("$name")
        return 0
      fi
    done
    return 0
  }
  add_pkg libnss3
  add_pkg libnspr4
  add_pkg libatk1.0-0 libatk1.0-0t64
  add_pkg libatk-bridge2.0-0 libatk-bridge2.0-0t64
  add_pkg libcups2 libcups2t64
  add_pkg libdrm2
  add_pkg libxkbcommon0
  add_pkg libxcomposite1
  add_pkg libxdamage1
  add_pkg libxfixes3
  add_pkg libxrandr2
  add_pkg libgbm1
  add_pkg libasound2 libasound2t64
  add_pkg libpango-1.0-0
  add_pkg libcairo2
  add_pkg libx11-6
  add_pkg libxcb1
  add_pkg libxext6
  add_pkg libxss1
  add_pkg libxtst6 libxtst6t64
  add_pkg fonts-liberation
  add_pkg ca-certificates
  if [ "${#pkgs[@]}" -gt 0 ]; then
    apt_install "${pkgs[@]}"
  fi
}

CHROMIUM_BIN="$(resolve_chromium || true)"
if [ -z "$CHROMIUM_BIN" ]; then
  if [ "$NO_APT" = "1" ]; then
    echo "error: no Chromium/Chrome binary found and --no-apt was passed" >&2
    exit 1
  fi
  # Prefer Google Chrome stable on x86_64 (pulls its own runtime libraries).
  if [ "$(uname -m)" = "x86_64" ]; then
    echo "==> Installing Google Chrome stable"
    chrome_deb="$(mktemp --suffix=.deb)"
    if curl -fsSL https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb -o "$chrome_deb"; then
      apt_install "$chrome_deb" || true
    fi
    rm -f "$chrome_deb"
    CHROMIUM_BIN="$(resolve_chromium || true)"
  fi
  # ARM64 (Oracle Ampere A1) and x86_64 fallback: Chrome for Testing archive
  # (Google does not ship the .deb for arm64, and Ubuntu's chromium is a snap).
  if [ -z "$CHROMIUM_BIN" ]; then
    if install_cft_chromium; then
      install_chromium_runtime_libs
      CHROMIUM_BIN="$CFT_BIN"
    fi
  fi
  # Debian fallback: distro chromium package.
  if [ -z "$CHROMIUM_BIN" ]; then
    apt_install chromium || true
    CHROMIUM_BIN="$(resolve_chromium || true)"
  fi
fi
if [ -z "$CHROMIUM_BIN" ]; then
  echo "error: could not install Chromium/Chrome; install it manually and pass MULTIWATCH_CHROMIUM=/path/to/chrome" >&2
  exit 1
fi
echo "==> Browser: ${CHROMIUM_BIN}"

if [ "$KIOSK_MODE" = "xvfb" ]; then
  echo "note: --mode xvfb is legacy; server background workers run headless." >&2
fi

# Probe headless launch as the service user. If the kernel refuses Chromium's
# sandbox, enable --no-sandbox automatically (override with --no-sandbox later).
probe_browser() {
  local sandbox_flag="$1"
  local probe_dir rc
  probe_dir="$(mktemp -d)"
  chown "$RUN_USER:$RUN_GROUP" "$probe_dir"
  local probe_args=(--headless=new --no-first-run --disable-gpu --disable-dev-shm-usage --user-data-dir="$probe_dir")
  if [ "$sandbox_flag" != "0" ]; then
    probe_args+=(--no-sandbox)
  fi
  probe_args+=(--dump-dom about:blank)
  set +e
  if [ "$RUN_USER" = "root" ]; then
    timeout 25 "$CHROMIUM_BIN" "${probe_args[@]}" >/dev/null 2>&1
    rc=$?
  elif command -v runuser >/dev/null 2>&1; then
    local user_home
    user_home="$(getent passwd "$RUN_USER" | cut -d: -f6)"
    timeout 25 runuser -u "$RUN_USER" -- env HOME="$user_home" "$CHROMIUM_BIN" "${probe_args[@]}" >/dev/null 2>&1
    rc=$?
  else
    rc=1
  fi
  set -e
  rm -rf "$probe_dir"
  return "$rc"
}

if [ "$NO_SANDBOX" = "0" ]; then
  if ! probe_browser 0; then
    echo "warning: Chromium headless probe failed with sandbox; retrying with --no-sandbox" >&2
    NO_SANDBOX="1"
    if ! probe_browser 1; then
      echo "warning: Chromium headless probe still failed; check journalctl -u multiwatch after install" >&2
    fi
  fi
elif ! probe_browser 1; then
  echo "warning: Chromium headless probe failed; check journalctl -u multiwatch after install" >&2
fi

echo "==> Building Multiwatch"
cd "$PROJECT_DIR"
if [ -f package-lock.json ]; then
  "$NPM_BIN" ci --include=dev
else
  "$NPM_BIN" install --include=dev
fi
"$NPM_BIN" run build

mkdir -p "$DATA_DIR" "$ENV_DIR"
chown -R "$RUN_USER:$RUN_GROUP" "$DATA_DIR"
chmod 700 "$DATA_DIR"

if [ -z "$VIDEO" ] && [ -f "$ENV_FILE" ]; then
  existing_video="$(sed -n 's/^MW_VIDEO=//p' "$ENV_FILE" | head -n1)"
  if [ -n "$existing_video" ]; then
    VIDEO="$existing_video"
  else
    existing_url="$(sed -n 's/^WATCH_URL=//p' "$ENV_FILE" | head -n1)"
    if [ -n "$existing_url" ]; then
      VIDEO="$(WATCH_URL="$existing_url" "$NODE_BIN" -e 'try { const u = new URL(process.env.WATCH_URL); const v = u.searchParams.get("v"); if (v && v.startsWith("yt:")) process.stdout.write(v); } catch {}')"
    fi
  fi
fi
if [ -z "$VIDEO" ]; then
  echo "error: --video <YouTube URL or ID> is required on first install" >&2
  exit 2
fi

WATCH_URL="$("$NODE_BIN" "$SCRIPT_DIR/loop-url.mjs" "$VIDEO" --proxies "$PROXIES" --retry "$RETRY" --origin "http://127.0.0.1:${PORT}")"
LOOP_VIDEO="$(WATCH_URL="$WATCH_URL" "$NODE_BIN" -e 'try { const u = new URL(process.env.WATCH_URL); const v = u.searchParams.get("v"); if (v) process.stdout.write(v); } catch {}')"
if [ -z "$LOOP_VIDEO" ]; then
  echo "error: could not resolve a YouTube video id from --video" >&2
  exit 2
fi

umask 077
cat > "$ENV_FILE" <<EOF
# Generated by deploy/vps-loop.sh. Re-run the installer to change these.
PORT=${PORT}
HOST=127.0.0.1
MULTIWATCH_BRIDGE_PORT=${BRIDGE_PORT}
MULTIWATCH_SCREEN_BRIDGE_BASE=8900
MULTIWATCH_POOL_FILE=${DATA_DIR}/proxy-pool.json
MULTIWATCH_DATA_FILE=${DATA_DIR}/state.json
MULTIWATCH_BACKGROUND_FILE=${DATA_DIR}/background.json
MW_PROFILE_DIR=${DATA_DIR}/browser-profiles
MW_VIDEO=${LOOP_VIDEO}
MW_BACKGROUND_SCREENS=${SCREENS}
MW_PROXIES=${PROXIES}
MW_RETRY=${RETRY}
MW_NO_SANDBOX=${NO_SANDBOX}
MULTIWATCH_CHROME=${CHROMIUM_BIN}
MULTIWATCH_CHROMIUM=${CHROMIUM_BIN}
WATCH_URL=${WATCH_URL}
EOF
chmod 600 "$ENV_FILE"
umask 022

render_unit() {
  local template="$1" dest="$2"
  sed \
    -e "s|@RUN_USER@|${RUN_USER}|g" \
    -e "s|@RUN_GROUP@|${RUN_GROUP}|g" \
    -e "s|@PROJECT_DIR@|${PROJECT_DIR}|g" \
    -e "s|@DATA_DIR@|${DATA_DIR}|g" \
    -e "s|@NODE_BIN@|${NODE_BIN}|g" \
    "$template" > "$dest"
  chmod 644 "$dest"
}

chmod 755 "$SCRIPT_DIR/vps-loop.sh" "$SCRIPT_DIR/loop-url.mjs" 2>/dev/null || true
render_unit "$SCRIPT_DIR/systemd/multiwatch.service.in" "$SERVER_UNIT"

# The server now manages its own headless Chromium worker(s); remove any
# legacy external kiosk unit so it cannot compete with the background worker.
if [ -f "$KIOSK_UNIT" ]; then
  systemctl disable --now multiwatch-kiosk.service 2>/dev/null || true
  rm -f "$KIOSK_UNIT"
fi

systemctl daemon-reload
systemctl enable multiwatch.service >/dev/null

if [ "$NO_START" = "0" ]; then
  systemctl restart multiwatch.service
  health_ok="0"
  for _ in $(seq 1 30); do
    if curl -fsS --max-time 2 "http://127.0.0.1:${PORT}/api/health" >/dev/null 2>&1; then
      health_ok="1"
      break
    fi
    sleep 1
  done
  if [ "$health_ok" != "1" ]; then
    echo "warning: server did not answer /api/health yet; see journalctl -u multiwatch" >&2
  fi
fi

cat <<EOF

Multiwatch 24/7 loop mode installed.
  Watch URL : ${WATCH_URL}
  Video     : ${LOOP_VIDEO}
  Server    : http://127.0.0.1:${PORT}  (loopback only)
  Bridge    : http://127.0.0.1:${BRIDGE_PORT}  (screens use 8900 + screen - 1)
  Screens   : ${SCREENS} background worker(s)
  Browser   : ${CHROMIUM_BIN} (headless, no-sandbox=${NO_SANDBOX})
  Env file  : ${ENV_FILE}
  Pool data : ${DATA_DIR}/proxy-pool.json
  BG config : ${DATA_DIR}/background.json
  Unit      : multiwatch.service

Useful commands:
  systemctl status multiwatch
  journalctl -u multiwatch -f
  curl -s http://127.0.0.1:${PORT}/api/playback
  curl -s http://127.0.0.1:${PORT}/api/proxies
  sudo bash deploy/vps-loop.sh --video <new YouTube URL>
  sudo bash deploy/vps-loop.sh --uninstall
EOF
