# altare — 24/7 loop mode runbook

See [free-host.md](free-host.md) for the recommended free host (Oracle Cloud
Always Free Ampere A1) and why other free hosts do not fit. Step-by-step
signup-to-running guide for Oracle: [oracle-free.md](oracle-free.md).

Target: a Debian/Ubuntu VPS with systemd and root SSH. The server listens on
`127.0.0.1` only; server-managed headless Chromium background worker(s) reach
YouTube through per-screen local proxy bridges (`127.0.0.1:8900 + screen - 1`)
and the shared bridge (`127.0.0.1:8899`). No inbound firewall port needs to be
opened. Closing every browser tab does not stop playback.

## 1. Ship the app to altare

This workspace is uncommitted, so sync the `multiwatch/` directory directly by
archiving it locally and unpacking it on the VPS (Git Bash / Windows `tar.exe`):

```powershell
tar -czf "$env:TEMP\multiwatch.tgz" -C "D:\Side Work\Project\MultiView" `
  --exclude=.git --exclude=.planning --exclude=.vscode `
  --exclude=node_modules --exclude=dist --exclude=data multiwatch
ssh altare 'rm -f /tmp/multiwatch.tgz'
scp "$env:TEMP\multiwatch.tgz" altare:/tmp/multiwatch.tgz
ssh altare 'sudo rm -rf /opt/multiwatch && sudo mkdir -p /opt/multiwatch && sudo tar -xzf /tmp/multiwatch.tgz -C /opt && sudo chown -R "$(id -un):$(id -gn)" /opt/multiwatch && rm -f /tmp/multiwatch.tgz'
```

If `ssh altare` does not resolve, add its host to `~/.ssh/config` first:

```sshconfig
Host altare
  HostName <vps-ip-or-hostname>
  User <ssh-user>
  IdentityFile ~/.ssh/id_ed25519
```

If `tar` on Windows complains about `--exclude`, use `scp -r` to a staging
folder and move it into `/opt/multiwatch` on the VPS. If the files pass through
Windows git with CRLF, run `sed -i 's/\r$//' /opt/multiwatch/deploy/*.sh` on the
VPS (`.gitattributes` forces LF on a git clone).

The installer runs as root, then switches the two services to your sudo user
(`--user` changes this). `/opt/multiwatch` must be readable by that user;
the `chown` above makes it owned by your SSH user. If you cloned with git
instead, `sudo git clone <repo> /opt/multiwatch && sudo chown -R "$USER:$USER" /opt/multiwatch`.

## 2. Install and start

```bash
ssh altare
cd /opt/multiwatch
sudo bash deploy/vps-loop.sh \
  --video 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' \
  --proxies 15 \
  --retry 15
```

What the installer does:

1. Installs Node.js 22 via NodeSource when missing (needs 20.19+ / 22.12+),
   plus `curl`, `ca-certificates`, `gnupg`.
2. Finds or installs Chrome/Chromium and probes headless launch as the
   service user (auto-enables `--no-sandbox` if the kernel blocks the
   sandbox). On x86_64 it prefers Google Chrome stable; on ARM64 (Oracle
   Ampere A1) it downloads Chrome for Testing `linux-arm64` into
   `.browser/cft` and installs its runtime libraries. `--no-apt` never
   installs packages.
3. Runs `npm ci` and `npm run build`.
4. Writes `/etc/multiwatch/multiwatch.env`:
   - `PORT=8787`, `HOST=127.0.0.1`, `MULTIWATCH_BRIDGE_PORT=8899`,
     `MULTIWATCH_SCREEN_BRIDGE_BASE=8900`
   - `MW_VIDEO=yt:<id>` (seeds background playback; `MW_BACKGROUND_SCREENS=1`,
     `MW_PROXIES=15`, `MW_RETRY=15`)
   - `MULTIWATCH_POOL_FILE=/opt/multiwatch/data/proxy-pool.json`
   - `MULTIWATCH_BACKGROUND_FILE=/opt/multiwatch/data/background.json`
   - `MW_PROFILE_DIR=/opt/multiwatch/data/browser-profiles`
5. Installs and starts one systemd unit:
   - `multiwatch.service` — Node server, static build, `/api/state`,
     `/api/proxies` + proxy bridge, and `/api/playback`. The server launches
     and supervises one headless Chromium background worker per screen, each
     with its own profile and proxy bridge port (`8900 + screen - 1`);
     `Restart=always`. Any legacy `multiwatch-kiosk.service` is removed so it
     cannot compete with the background workers.

The service runs as your invoking sudo user by default. If the checkout is
root-only, move it to `/opt/multiwatch` (`chown -R <user>:<user> /opt/multiwatch`)
or pass `--user root`.

## 3. Verify

```bash
systemctl status multiwatch --no-pager
curl -s http://127.0.0.1:8787/api/health
curl -s http://127.0.0.1:8787/api/playback | head -c 400; echo
curl -s http://127.0.0.1:8787/api/proxies | head -c 400; echo
journalctl -u multiwatch -f
```

Expected:

- `/api/health` returns `{"ok":true,...}`.
- `/api/proxies` shows the bridge running on `127.0.0.1:8899`, active route
  and pool entries.
- In the browser (headless), loop mode arms on load (`Loop mode armed — 15
  proxies per cycle`). When the video finishes it shows
  `Video ended — fetching fresh verified proxies…`, then `Switched to Free …`
  with 15 verified proxies and the player reloads the same video.
- `data/proxy-pool.json` fills with freshly verified `free` entries and rotates
  every cycle. Old exit is avoided when a different one is available.

Test the full rotation by hand without waiting for a video to end:

```bash
curl -s -X POST http://127.0.0.1:8787/api/proxies/cycle \
  -H 'Content-Type: application/json' \
  -d '{"count":15}' | head -c 500; echo
```

(This is the same call the page makes after `ended`. It takes ~5–45 s.)

## 4. Operate

Change the video (also updates proxies/retry in the URL):

```bash
cd /opt/multiwatch
sudo bash deploy/vps-loop.sh --video 'https://youtu.be/<new-id>'
```

Restart everything:

```bash
sudo systemctl restart multiwatch
```

Logs:

```bash
journalctl -u multiwatch -f
```

Update code after syncing new files:

```bash
cd /opt/multiwatch
sudo bash deploy/vps-loop.sh
```

(Re-runs reuse the existing video and settings from the env file.)

Backup the pool (it contains any custom proxy credentials):

```bash
sudo install -d -m 700 /root/multiwatch-backup
sudo cp /opt/multiwatch/data/proxy-pool.json /root/multiwatch-backup/
```

Uninstall:

```bash
sudo bash deploy/vps-loop.sh --uninstall
# Purge data too (destroys pool credentials + browser profiles):
sudo rm -rf /opt/multiwatch/data /etc/multiwatch
```

## 5. Options and troubleshooting

- **AMD64 vs ARM64**: Oracle's free Ampere A1 instance is ARM64. For Ubuntu
  24.04 ARM64 install Node 22 with NodeSource (`curl -fsSL
  https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt-get
  install -y nodejs`), then run the installer; it downloads Chrome for
  Testing `linux-arm64` automatically. To use an existing browser, set
  `MULTIWATCH_CHROMIUM=/path/to/chrome` in the env file.
- **Headless detection**: YouTube occasionally challenges headless browsers.
  If the page never starts playback, try a virtual display instead:
  run headless workers; no X server is needed. A YouTube challenge on a
  datacenter IP is usually fixed by adding working proxies in Settings -> Proxy
  pool (or custom proxies).
- **Sandbox**: if the server worker restarts in a loop with a sandbox error:
  `sudo bash deploy/vps-loop.sh --video <url> --no-sandbox` (the installer
  already probes headless launch and enables this automatically when the
  kernel rejects Chromium's sandbox).
- **Free proxies**: public lists are slow and short-lived. The cycle endpoint
  verifies each candidate before using it and retries with backoff when fewer
  than requested come back; an occasional `0 verified` just means the retry
  timer waits and tries again. For 24/7 production use a paid proxy or WARP
  chain in the pool UI if the free list is too flaky. The pool file persists
  custom entries across restarts.
- **WARP / Tor on a VPS**: optional. Install Cloudflare WARP (`warp-cli mode
  proxy`, local SOCKS5 on `:40000`) or Tor (`SocksPort 9050`) and the pool
  detects them automatically. Auto-free cycle entries never use WARP; WARP
  chaining applies only to custom entries.
- **Loop requires one YouTube video**: the installer builds a URL with
  `screens=1&mirror=0` and a single `v=yt:<id>`. Other platforms are rejected
  by Loop mode (no end event is available from their embeds).
- **Ports are loopback only**: `HOST=127.0.0.1` is written into the env file.
  Do not change it to `0.0.0.0`; `/api/state` is unauthenticated and the proxy
  API only accepts loopback requests anyway.
