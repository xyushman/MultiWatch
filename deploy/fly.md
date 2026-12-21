# Fly.io deployment — yes, it runs; no, it is not free

Multiwatch loop mode runs on Fly.io as one always-on Machine from the repo's
`Dockerfile`, with a volume mounted at `/data` and the wall reachable at
`https://<app>.fly.dev`. The container's own headless Chromium drives the loop,
so nothing outside has to stay open.

## What it actually costs

Prices checked 2026-12-20 on <https://fly.io/docs/about/pricing/>:

| Item | Price |
|---|---|
| Machine, shared-cpu-2x, 2 GB, always on | **$13.39/month** |
| Volume, 1 GB | $0.15/month |
| Outbound egress | $0.02/GB (North America/Europe), $0.04/GB (Asia), $0.12/GB (India) |
| **Total** | **≈ $13.6/month** |

Egress is negligible for this app: the video is **inbound** from YouTube into
the container's browser (inbound data is free), and only requests, health
checks and proxy handshakes go out — a few GB at most.

The Free plan gives **$1 of credit with no card**, or **$5/month once a card is
added**. So:

- No card: about **3 days** of a 2 GB Machine, then it stops.
- Card, free plan: **~$8.6/month out of pocket**.
- The Developer plan ($0 monthly fee, pay for usage) is the same price; the
  Free plan is not a free host for this workload.

If you want a genuinely free 24/7 host, use Oracle Always Free
([oracle-free.md](oracle-free.md)) or Lightning AI ([lightning.md](lightning.md)).

## Deploy

```bash
fly auth login
fly apps create multiwatch-loop          # name must be globally unique; edit fly.toml
fly volumes create mwdata --size 1 --region bom
fly secrets set MW_VIDEO='https://www.youtube.com/watch?v=<id>'
fly deploy
```

`fly.toml` in the repo root sets the 2 GB machine, the `/data` mount, the
health check on `/api/health`, and `min_machines_running = 1` so the Machine
never scales to zero. Change `primary_region` (`bom` Mumbai, `del` Delhi, `sin`
Singapore, `fra` Frankfurt, `iad` Ashburn) and create the volume in the same
region.

First deploy builds the image (apt Chromium + `npm ci` + Vite build) in Fly's
builder — a few minutes. Later deploys reuse layers.

## Verify

```bash
fly status
fly logs
curl -s https://<app>.fly.dev/api/health; echo
```

The wall is at `https://<app>.fly.dev/`. The loop status pill (bottom-left)
should show `Loop waiting for end 15 proxies · 0 cycles`.

`/api/proxies*` is loopback-only by design, so `https://<app>.fly.dev/api/proxies`
returns **403** — that is correct, not a bug. Use the machine console to call it:

```bash
fly ssh console -C 'curl -s http://127.0.0.1:8787/api/proxies'
fly ssh console -C 'curl -s -X POST http://127.0.0.1:8787/api/proxies/cycle -H "Content-Type: application/json" -d "{\"count\":15}"'
```

## Operate

```bash
fly secrets set MW_VIDEO='https://youtu.be/<new-id>'   # restarts the Machine
fly apps restart multiwatch-loop
fly logs
fly ssh console                                         # shell in the container
fly volumes list
fly apps destroy multiwatch-loop                        # removes Machine + volume
```

The proxy pool and state live on the volume (`/data/proxy-pool.json`,
`/data/state.json`) and survive restarts and redeploys.

## Limits and caveats

- **No authentication.** Anyone with the `*.fly.dev` URL can watch the wall.
  There is no built-in auth; put it behind a Fly private network or a reverse
  proxy with basic auth if that matters.
- **2 GB is the practical minimum.** A 1 GB `shared-cpu-1x` ($6.70) can work at
  480p with `--disable-dev-shm-usage`, but Chromium plus the Node server plus
  video decoding gets close to the limit and the Machine will OOM-restart.
- **Datacenter IP + headless Chromium** may get a YouTube challenge. That is
  the same constraint as any VPS, not specific to Fly.
- **Volume ownership** is handled: the entrypoint takes ownership of `/data`
  and then drops from root to `node` before starting anything.
- **Fly Machines are ephemeral otherwise** — no persistent disk outside the
  mounted volume, and `/tmp` (Chromium profile) resets on every start. That is
  fine: the profile is disposable.
- The free plan allows up to 3 Machines; this app needs one.
