# Altare — Docker App deployment runbook

Altare (`altare.gg`) runs Multiwatch as a **Docker App**: one container from
the published image, an HTTPS address under `go.altare.global`, and a
persistent data folder mounted at `/data`. The server-managed background
Chromium worker(s) run inside that container, so playback and per-screen proxy
rotation keep going with every browser tab closed.

The image is published by `.github/workflows/ghcr-publish.yml`:

```
ghcr.io/xyushman/multiwatch:latest
```

## 1. Make the image public (one time)

The workflow runs on every push to `main`. After its first successful run,
open the package settings on GitHub:

1. <https://github.com/users/xyushman/packages/container/multiwatch/settings>
2. **Danger Zone → Change visibility → Public**

If you prefer to keep the package private, skip this and give Altare a GitHub
PAT with `read:packages` as the registry login (username `xyushman`).

## 2. Create the Docker App in the Altare console

1. Open <https://console.altare.gg> → **Apps** → **New app** → **Docker App**.
2. **Image:** `ghcr.io/xyushman/multiwatch:latest`
   (leave registry login empty for a public package).
3. **Port:** `8787`
4. **Data folder:** `/data` — this is required. It stores
   `/data/proxy-pool.json`, `/data/state.json` and `/data/background.json`
   across restarts and redeploys.
5. **Start command:** leave empty (the image entrypoint drops to `node` and
   `exec`s the server, which owns all Chromium background workers).
6. **Variables** (at minimum):

   ```
   MW_VIDEO=https://youtu.be/<video-id>
   MW_BACKGROUND_SCREENS=1
   MW_PROXIES=15
   MW_RETRY=15
   MW_NO_SANDBOX=1
   ```

   Optional:

   ```
   MULTIWATCH_ADMIN_TOKEN=<32+ random chars>   # restrict remote proxy/playback management
   MW_KIOSK=0                                  # disable background Chromium (web-only wall)
   ```

   Leave `MULTIWATCH_BACKGROUND_ORIGIN` unset: background workers load the app
   on loopback inside the container, while browser tabs use the public
   `https://<app>.go.altare.global` origin and the same-origin `/api/playback`
   API without needing a token.

7. **Region:** any standard location close to you (for example `us-iad`,
   `us-lax`, `nl-ams`, `sg-sgp`). London (`uk-lon`) and Jaipur (`in-jai`) are
   Plus locations.
8. **Size on Always Free:** `4096 MB` memory and `125%` CPU (the whole free
   pool). On Altare Plus you can give it more.
9. Create the app and open its `https://<name>.go.altare.global` address.

### Panel-style Docker host (Heliactyl / Pterodactyl console)

If Altare gives you a console with **Start / Restart / Stop** and an address
like `us-pdx03.altare.global:25878`:

- Installation completing leaves the server **Stopped** — press **Start**.
- The panel injects `SERVER_PORT` (for example `25878`). The entrypoint and
  `HEALTHCHECK` listen on `SERVER_PORT` when it is set, falling back to `PORT`
  (`8787`) on plain Docker/Fly. If you are on an older image, set `PORT` to the
  allocated port in the panel variables or pull `latest` again.
- Make sure the data folder is `/data` (the console log should say it copied
  the image's `/data` into the data folder). That is where the proxy pool,
  wall state and background config persist.
- Check the console after Start for `Multiwatch on http://0.0.0.0:<port>` and
  `[multiwatch:bg] screen 1 browser started`; then open
  `http://us-pdx03.altare.global:<port>/api/playback`.

### CLI alternative (image and variables; set Data folder in the console)

```bash
altr docker create multiwatch ghcr.io/xyushman/multiwatch:latest \
  --port 8787 --memory 4096 --cpu 125 --auto-update \
  -e MW_VIDEO=https://youtu.be/<video-id> \
  -e MW_BACKGROUND_SCREENS=1 -e MW_PROXIES=15 -e MW_RETRY=15 -e MW_NO_SANDBOX=1
```

The CLI does not expose the persistent data folder in its create flags; open
the app in the console and set **Data folder** to `/data` once.

## 3. Verify background playback

```bash
curl -s https://<name>.go.altare.global/api/health
curl -s https://<name>.go.altare.global/api/playback
```

`/api/playback` should show `enabled: true`, `browser.available: true` and a
worker with `state: "playing"` and a `currentTime` that advances. Close every
browser tab, wait a minute, and query again — the position must keep
advancing. Reopen the wall in a browser: it attaches at the live position
(iframe `start=` matches the worker) and the background status pill shows the
worker state.

On video end the worker verifies fresh proxies, rotates that screen's exit and
replays through the new proxy. Per-screen rotation logs appear in the Altare
app logs (`[multiwatch:bg]`, `[multiwatch:proxy]`).

## 4. Will it run 24/7 on Always Free?

Yes for **apps**: the Always Free plan gives one app 4 GiB RAM, 125% CPU and
15 GiB disk, and app hosting does not idle-hibernate (only *game servers* on
the free plan hibernate; the Plus comparison row "Idle games: Hibernate" is
about games). Caveats:

- Free hosting requires a phone-linked account until the first purchase.
- 4 GiB RAM is enough for **one** background Chromium worker. 125% CPU is
  tight but workable for a single 480p/720p muted loop; if YouTube challenges
  the datacenter IP or the loop feels sluggish, add working proxies in
  **Settings → Proxy pool** (or set `MULTIWATCH_ADMIN_TOKEN` and use the API).
- **Nine screens** do not fit Always Free (one app slot, 4 GiB, 125% CPU).
  Use Altare Max (per-app 120 GiB RAM / 800% CPU) for that, plus nine working
  proxies with distinct exit IPs.
- Altare's datacenter IP is still a datacenter IP: YouTube may show a
  challenge without a proxy. The background worker gates its iframe behind the
  screen's proxy bridge and retries with fresh proxies automatically.

## Updating

Every push to `main` that touches the app republishes
`ghcr.io/xyushman/multiwatch:latest`. With **Update automatically** enabled on
the Docker App, Altare redeploys when the tag changes; otherwise click
**Redeploy** in the console or run `altr docker redeploy multiwatch`.

`/data` survives redeploys, so the proxy pool, shared wall state, background
config and resume positions are kept.
