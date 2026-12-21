# Multiwatch 24/7 loop mode — Node server + proxy bridge + headless Chromium
# in one container.
#
# Build:  docker build -t multiwatch-loop .
# Run:    docker run -d --name multiwatch --init --restart unless-stopped \
#           -p 8787:8787 -v multiwatch-data:/data \
#           -e MW_VIDEO='https://youtu.be/<id>' multiwatch-loop
#
# The container's own headless Chromium opens the loop URL through the local
# proxy bridge (127.0.0.1:8899 inside the container), waits for the video to
# end, calls /api/proxies/cycle to verify fresh proxies and switch exit, and
# replays the same video. State and the proxy pool persist in /data.

FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0 \
    MULTIWATCH_BRIDGE_PORT=8899 \
    MULTIWATCH_POOL_FILE=/data/proxy-pool.json \
    MULTIWATCH_DATA_FILE=/data/state.json \
    MW_PROXIES=15 \
    MW_RETRY=15 \
    MW_NO_SANDBOX=1 \
    MW_PROFILE_DIR=/tmp/multiwatch-kiosk

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      chromium \
      fonts-liberation \
      util-linux \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
# NODE_ENV=production makes `npm ci` skip devDependencies (vite, the Vue
# plugin), so install with it unset and prune afterwards for the runtime image.
RUN NODE_ENV=development npm ci --no-audit --no-fund

COPY . .
RUN npm run build \
 && npm prune --omit=dev \
 && chmod +x deploy/docker-entrypoint.sh \
 && mkdir -p /data \
 && chown -R node:node /data

# Starts as root only to take ownership of a mounted /data volume (Docker,
# Compose and Fly all mount volumes root-owned), then drops to `node` before
# launching anything. See deploy/docker-entrypoint.sh.
EXPOSE 8787
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=25s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT}/api/health" >/dev/null || exit 1

ENTRYPOINT ["/app/deploy/docker-entrypoint.sh"]
