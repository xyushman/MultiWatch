# Lightning AI Studio — Docker deployment for 24/7 loop mode

Lightning AI's free plan gives one CPU Studio with **16 GB RAM, 50 GB persistent
storage, no credit card** (phone verification). It is the best no-card host for
this workload. The catch from their pricing page: *"Free Studios run 24/7 but
require restart every 4 hours."* A Studio comes with Docker, so the wall runs
as a container that is rebuilt/loaded and started automatically on every Studio
start.

Files:

- `deploy/lightning/on_start.sh` — copied to `~/.lightning_studio/on_start.sh`;
  runs on every Studio start and relaunches the wall in the background.
- `deploy/lightning/start-wall.sh` — builds or loads the Docker image, writes
  the config template, starts the container, waits for `/api/health`.
- `Dockerfile`, `.dockerignore`, `deploy/docker-entrypoint.sh` — the container
  itself (Node server + proxy bridge + headless Chromium).

## 1. Create the Studio

1. Sign up at <https://lightning.ai> (no card; a phone number is required).
2. Create a CPU Studio with the default **16 GB** machine. Skip GPU.
3. Open the Studio's terminal.

## 2. Install the wall

```bash
git clone https://github.com/xyushman/MultiWatch.git ~/MultiWatch

mkdir -p ~/.lightning_studio
cp ~/MultiWatch/deploy/lightning/on_start.sh ~/.lightning_studio/on_start.sh
chmod +x ~/.lightning_studio/on_start.sh ~/MultiWatch/deploy/lightning/start-wall.sh

# First run: builds the image, saves it, writes the config template, then stops.
bash ~/MultiWatch/deploy/lightning/start-wall.sh
```

Edit the config and start it:

```bash
nano ~/.multiwatch/loop.env      # set MW_VIDEO to a YouTube URL or ID
bash ~/MultiWatch/deploy/lightning/start-wall.sh
```

First start takes a few minutes (apt installs Chromium, `npm ci`, Vite build).
After that the image is saved as `~/.multiwatch/multiwatch-loop.tar` (~1 GB) and
later starts load it in seconds. Check:

```bash
docker ps --filter name=multiwatch          # Up, healthy after ~20 s
curl -s http://127.0.0.1:8787/api/health    # {"ok":true,...}
docker logs --tail 30 multiwatch            # entrypoint + Chromium output
tail -n 20 ~/multiwatch-logs/on_start.log   # Studio start hook log
```

Open port **8787** from the Studio's port list to view the wall. The loop
status pill (bottom-left) shows `Loop waiting for end 15 proxies · 0 cycles`.

## 3. What survives a restart

Lightning wipes Docker state and built images on restart, but the home
directory persists. This layout keeps everything needed:

| Path | Survives | Holds |
|---|---|---|
| `~/MultiWatch` | yes | repo (node_modules is not persisted — the Docker build installs it) |
| `~/.multiwatch/loop.env` | yes | `MW_VIDEO`, `MW_PROXIES`, `MW_RETRY` |
| `~/.multiwatch/multiwatch-loop.tar` | yes | saved Docker image (~1 GB) |
| `~/multiwatch-data/` | yes | `/data` in the container: `proxy-pool.json`, `state.json` |
| `~/multiwatch-logs/` | yes | `on_start.log` |
| Docker container/image | no | recreated on every Studio start |

On every Studio start, `~/.lightning_studio/on_start.sh` runs
`start-wall.sh` in the background. It reloads the image tar (or rebuilds if
repo files are newer), starts the container, and waits for `/api/health`.

**About the 4-hour restart.** Their pricing page says free Studios "require
restart every 4 hours" but does not spell out whether Lightning restarts them
automatically. If it does, `on_start.sh` brings the wall back with no action.
If the Studio stops and stays stopped, start it from the Lightning UI or run
`lightning studio start <studio-name>` from the Studio CLI on another machine.
An external cron calling that CLI is the only way to fully automate it; that
step is not included here because it needs your Lightning login on the cron
host.

The Studio auto-sleeps after 10 minutes of *inactivity*; a running container
with an active browser and network traffic keeps resetting the inactivity
timer, so the wall keeps it awake while playing.

## 4. Operate

Change the video:

```bash
nano ~/.multiwatch/loop.env
bash ~/MultiWatch/deploy/lightning/start-wall.sh
```

Update the code:

```bash
cd ~/MultiWatch && git pull
bash ~/MultiWatch/deploy/lightning/start-wall.sh   # detects newer files → rebuilds image → restarts
```

Verify the loop actually cycles (this is the same call the page makes when the
video ends):

```bash
curl -s -X POST http://127.0.0.1:8787/api/proxies/cycle \
  -H 'Content-Type: application/json' -d '{"count":15}' | head -c 400; echo
```

Restart / stop by hand:

```bash
docker restart multiwatch
docker stop multiwatch
docker rm -f multiwatch
```

## 5. Troubleshooting

- **`docker: permission denied`** — run the script with `sudo` (or prefix only
  the `docker` commands).
- **Container exits right after start** — `docker logs multiwatch`. Usually
  `MW_VIDEO` is empty or invalid; the first line prints the resolved watch URL.
- **Wall page loads but no video / bot check** — YouTube can challenge
  datacenter IPs. The loop pill reports failures, and free proxies are slow;
  keep `MW_PROXIES=15` and `MW_RETRY=15`. There is no "use my own IP" fallback
  in the container path.
- **Build fails on `apt-get install chromium`** — run `docker build` by hand to
  see the full error. Disk is 50 GB, which is enough for the image plus tar.
- **Rebuild loop** — `start-wall.sh` rebuilds whenever repo files are newer
  than the tar. After a deliberate rebuild the tar is refreshed; if it keeps
  rebuilding, delete `~/.multiwatch/multiwatch-loop.tar` and rerun once.

## Limits, stated plainly

- Free plan: one running Studio at a time; personal/student use. Lightning
  polices abuse; a 24/7 video stream on a free Studio could be considered
  misuse and suspended. This is a hack around the 4-hour restart, not a
  guaranteed hosting product.
- The free Studio may be preempted or restarted by Lightning at any time; state
  and the image tar persist, the running container does not.
- Datacenter IPs are more likely to be challenged by YouTube than a home
  connection. Combined with public free proxies, expect some cycles to get
  fewer than 15 verified proxies; the page retries with backoff.
