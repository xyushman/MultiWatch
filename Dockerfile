# syntax=docker/dockerfile:1
#
# Multiwatch production image: Node server + local proxy bridge + server-managed
# headless Chromium workers for 24/7 background playback, or web-only mode
# without a video.
#
# Build:
#   docker build -t multiwatch:latest .
#
# Loop mode (server-managed headless Chromium per screen; closing every
# browser tab does not stop playback, reopening the wall attaches to the live
# background position, and each screen rotates its own proxy when its video
# ends):
#   docker run -d --name multiwatch --restart unless-stopped \
#     -p 8787:8787 -v multiwatch-data:/data \
#     -e MW_VIDEO='https://youtu.be/<id>' multiwatch:latest
#
# Several screens, each with its own browser profile + proxy bridge/exit:
#   -e MW_VIDEO='https://youtu.be/<id>' -e MW_BACKGROUND_SCREENS=9
#
# Web wall only (no headless browser):
#   docker run -d --name multiwatch --restart unless-stopped \
#     -p 8787:8787 -v multiwatch-data:/data multiwatch:latest
#
# The image ships tini as PID 1, runs the server and Chromium workers as the
# unprivileged `node` user (the entrypoint only uses root to fix ownership of
# a mounted /data volume), exposes GET /api/health for healthchecks, and
# persists state, background playback config and the proxy pool in /data.

FROM node:22-bookworm-slim AS build

WORKDIR /app

# Dev dependencies (Vite, Vue plugin) are needed only for the static build.
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY . .
RUN npm run build

FROM node:22-bookworm-slim AS runtime

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0 \
    MULTIWATCH_BRIDGE_PORT=8899 \
    MULTIWATCH_POOL_FILE=/data/proxy-pool.json \
    MULTIWATCH_DATA_FILE=/data/state.json \
    MULTIWATCH_BACKGROUND_FILE=/data/background.json \
    MW_BACKGROUND_SCREENS=1 \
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
      tini \
      util-linux \
 && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb

WORKDIR /app

# Serve built assets. The server itself has no npm runtime dependencies.
COPY --from=build /app/dist ./dist
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/server ./server
COPY --from=build /app/deploy/docker-entrypoint.sh ./deploy/docker-entrypoint.sh
COPY --from=build /app/deploy/loop-url.mjs ./deploy/loop-url.mjs

RUN chmod 0755 ./deploy/docker-entrypoint.sh ./deploy/loop-url.mjs \
 && mkdir -p /data \
 && chown -R node:node /data

LABEL org.opencontainers.image.title="multiwatch" \
      org.opencontainers.image.description="Multi-stream wall and 24/7 YouTube loop mode with a local proxy bridge" \
      org.opencontainers.image.source="https://github.com/xyushman/MultiWatch"

EXPOSE 8787
VOLUME ["/data"]
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=30s --timeout=5s --start-period=45s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${SERVER_PORT:-${PORT:-8787}}/api/health" >/dev/null || exit 1

ENTRYPOINT ["tini", "-s", "--", "/app/deploy/docker-entrypoint.sh"]
