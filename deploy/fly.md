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
added**. The no-card trial does not work for this app: Fly stops trial Machines
after 5 minutes (`Trial machine stopping. To run for longer than 5m0s, add a
credit card`). With a card:

- Card, free plan: **~$8.6/month out of pocket**.
- The Developer plan ($0 monthly fee, pay for usage) is the same price; the
  Free plan is not a free host for this workload.

If you want a genuinely free 24/7 host, use Oracle Always Free
([oracle-free.md](oracle-free.md)) or Lightning AI ([lightning.md](lightning.md)).

## Deploy

The repo's `fly.toml` targets the existing app name `multiwatch` in `iad`. If
you use another app name, change `app` and `primary_region` first.

```bash
fly auth login
fly apps create multiwatch               # skip if the app already exists
fly volumes create mwdata -a multiwatch --region iad --size 1 --yes
fly secrets set MW_VIDEO='https://www.youtube.com/watch?v=<id>' -a multiwatch
fly deploy -a multiwatch
```

No admin-token secret is required: open **Settings → Proxy pool** from your
browser on `https://<app>.fly.dev` and manage the pool directly. Same-origin
checks still block other websites from driving the API through a visitor's
browser. To gate remote management behind an admin token instead, add:

```bash
fly secrets set MULTIWATCH_ADMIN_TOKEN="$(openssl rand -hex 24)" -a multiwatch
```

With the secret set, non-loopback requests need a signed-in session (sign in
from **Settings → Proxy pool**; the server sets an HttpOnly SameSite=Strict
session cookie, Secure over HTTPS, 12 h) or `Authorization: Bearer <token>`.
Without the secret the panel opens with no sign-in. To change the token, set
the secret again; existing sessions are invalidated on restart. The Machine's
kiosk Chromium is loopback and never needs a token.

`fly.toml` in the repo root sets the 2 GB machine, the `/data` mount, the
health check on `/api/health`, and `min_machines_running = 1` so the Machine
never scales to zero. Change `primary_region` (`iad` Ashburn, `bom` Mumbai,
`del` Delhi, `sin` Singapore, `fra` Frankfurt) and create the volume in the
same region.

### Deploy via GitHub

Two GitHub paths exist; both build the same `Dockerfile` and deploy the
`multiwatch` app in `iad`.

**1. GitHub Actions workflow (recommended, one secret)**

`.github/workflows/fly-deploy.yml` runs on pushes to `main` that touch app,
server, `Dockerfile` or `fly.toml` files, and on demand from the Actions tab.
It scales the app to one Machine, creates the `mwdata` volume in `iad` if
missing (1 GB), then runs `flyctl deploy --remote-only --ha=false`. That fixes
the `mwdata ... iad=2` and duplicate-Machine failures in one step.

One-time setup: create a deploy token and save it as a repository secret.

```bash
fly tokens create deploy -a multiwatch --expiry 2160h   # copy the token
gh secret set FLY_API_TOKEN -R xyushman/MultiWatch      # paste when prompted
```

Or in the browser: Fly dashboard -> Tokens -> Create deploy token, then GitHub
repo -> Settings -> Secrets and variables -> Actions -> New repository secret
named `FLY_API_TOKEN`.

Then trigger it without any commit: GitHub repo -> **Actions** -> **Fly
Deploy** -> **Run workflow** (branch `main`). Pushes that change app files also
deploy automatically. If the secret is missing the workflow stays green and
prints a notice telling you to add it.

**2. Native Fly GitHub integration**

The repo is already connected to the `fly-io[bot]` GitHub app. Pushes that
change files inside the Docker build context trigger a Fly deploy. The
integration cannot create volumes or scale Machines for you, so first do these
once in the Fly dashboard (or with the equivalent CLI commands below):

- **Machines**: keep one Machine in `iad`.
- **Volumes**: add a 1 GB volume named `mwdata` in `iad`.

After that, push a change to an app file (docs-only pushes are skipped) or use
the dashboard's Deploy button.

### "needs volumes with name 'mwdata' ... iad=2"

Fly creates **one volume per Machine**. This error means the app currently has
two Machines in `iad` (the Fly launch default for high availability), while
only one `mwdata` volume exists. A single looping wall is one Chromium, one
proxy pool and one local JSON state file — two Machines would duplicate the
video, double the cost and keep two separate proxy pools.

Scale to one Machine and create the matching volume, then deploy:

```bash
fly scale count 1 -a multiwatch --region iad
fly volumes create mwdata -a multiwatch --region iad --size 1 --yes
fly deploy -a multiwatch
```

Check the result before deploying:

```bash
fly machine list -a multiwatch      # expect one machine in iad
fly volumes list -a multiwatch      # expect one mwdata volume in iad
```

If a previous deploy left two `mwdata` volumes, one per old Machine, remove the
spare only after confirming no Machine is using it:

```bash
fly volumes list -a multiwatch
fly volumes destroy <volume-id> -a multiwatch --yes
```

Do **not** run two Machines against two volumes unless you intentionally want
two independent walls; the local proxy pool is not shared between Machines.

First deploy builds the image (apt Chromium + `npm ci` + Vite build) in Fly's
builder — a few minutes. Later deploys reuse layers. The startup log must show
`Multiwatch on ...:8787` and `/app/deploy/docker-entrypoint.sh`; if it shows
`nginx` or `/usr/sbin/nginx`, the deploy built the old Fly-launch branch, not
this app.

### "instance refused connection ... listening on 0.0.0.0:8080" / logs show nginx

The Machine is running the **old Fly-launch nginx image**, not the current
`Dockerfile`. Fly's GitHub Launch flow creates a `flyio-new-files` branch and
may keep deploying that branch even after the PR is merged; it still had the
nginx Dockerfile and `internal_port = 8080` while `fly.toml` on `main` points at
`8787` and the Node + Chromium image.

This repo now keeps `flyio-new-files` identical to `main` (both at `c112469` or
newer). To recover:

```bash
git fetch origin
git log --oneline -1 origin/main
git log --oneline -1 origin/flyio-new-files   # both should be the same commit
```

Then redeploy from the current tree so a fresh image is built:

```bash
fly deploy -a multiwatch --config fly.toml
```

If the Fly dashboard's GitHub integration still builds an old commit, check the
app's Settings → GitHub connection: it must track `main` (or the updated
`flyio-new-files`), not an old PR/commit. Verify after deploy:

```bash
fly releases -a multiwatch          # newest release should be the new image
fly logs -a multiwatch              # expect "[multiwatch] mode: ..." followed by
                                    # "Multiwatch on http://localhost:8787"
curl -s https://multiwatch.fly.dev/api/health
```

Expected health JSON is `{"ok":true,"backend":"file"}`. The `nginx` image also
lacks the proxy pool, loop mode, `/api/health`, and the `/data` volume logic.

### "Trial machine stopping. To run for longer than 5m0s, add a credit card"

Account-level Fly trial limit, not an app bug. Add a card to the Fly account;
the trial stops Machines after 5 minutes regardless of configuration. Remember
that Fly still costs ≈ $8.6/month on the Free plan with a card; use
[oracle-free.md](oracle-free.md) for a genuinely free permanent host.

### Two Machines are still starting

`fly deploy` defaults to high availability (two Machines) if more than one
exists. For this single-video loop app, keep one:

```bash
fly machine list -a multiwatch
fly scale count 1 -a multiwatch --region iad
```

Then confirm `fly machine list` shows one Machine and `fly volumes list` shows
one `mwdata` volume in `iad`.

## Verify

```bash
fly status -a multiwatch
fly logs -a multiwatch
curl -s https://multiwatch.fly.dev/api/health; echo
```

The wall is at `https://<app>.fly.dev/`. The loop status pill (bottom-left)
should show `Loop waiting for end 15 proxies · 0 cycles`.

`/api/proxies*` accepts loopback (the Machine itself) and same-origin remote
browsers. From your browser at `https://<app>.fly.dev`, open **Settings →
Proxy pool** and manage it directly — no token is needed unless you set
`MULTIWATCH_ADMIN_TOKEN`, in which case sign in from the panel (or send
`Authorization: Bearer <token>`; unsigned requests get `401 admin_required`).
Cross-site browser requests are refused with `403 cross_site_blocked`. From the
Machine console (loopback):

```bash
fly ssh console -C 'curl -s http://127.0.0.1:8787/api/proxies'
fly ssh console -C 'curl -s -X POST http://127.0.0.1:8787/api/proxies/cycle -H "Content-Type: application/json" -d "{\"count\":15}"'
```

## Operate

```bash
fly secrets set MW_VIDEO='https://youtu.be/<new-id>' -a multiwatch   # restarts the Machine
fly apps restart multiwatch
fly logs -a multiwatch
fly ssh console -a multiwatch                           # shell in the container
fly volumes list -a multiwatch
fly apps destroy multiwatch                             # removes Machine + volume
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
- **One kiosk screen.** The container runs a single headless Chromium loop
  (`screens=1`) and one shared wall bridge. Per-screen `?screen=N` windows are
  a local launcher feature; running nine distinct-IP screens on one Fly
  Machine would need nine kiosk Chromium instances and nine unique proxies.
- **Volume ownership** is handled: the entrypoint takes ownership of `/data`
  and then drops from root to `node` before starting anything.
- **Fly Machines are ephemeral otherwise** — no persistent disk outside the
  mounted volume, and `/tmp` (Chromium profile) resets on every start. That is
  fine: the profile is disposable.
- The free plan allows up to 3 Machines; this app needs one.
