# Oracle Cloud Always Free — lifetime 24/7 host for Multiwatch

Verified 2026-12-20 against Oracle's Always Free documentation
(<https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm>)
and <https://www.oracle.com/cloud/free/>.

Oracle is the only free cloud that gives a real always-on VM with enough RAM
and bandwidth for 24/7 loop mode, for the life of the account. It asks for a
card only to verify identity (~$1 authorization, returned). Nothing is charged
while you stay inside the limits below.

## What is free, exactly

| Resource | Always Free allowance | What Multiwatch uses |
|---|---|---|
| Ampere A1 compute (`VM.Standard.A1.Flex`) | 1,500 OCPU-hours + 9,000 GB-hours per month (enough for 2 OCPU + 12 GB, 24/7) | **2 OCPU + 4 GB**, 24/7 |
| AMD micro compute (`VM.Standard.E2.1.Micro`) | 2 instances | not used |
| Block / boot volume | 200 GB total, 5 backups | 50 GB boot |
| Outbound data transfer | **10 TB per month** | ~250 GB (480p) to ~800 GB (720p) |
| Public IPv4 | included for the VM | yes |

Rules that make it "Always Free":
- Only in your **home region** (chosen at signup, cannot be changed later).
- Free **for the life of the account**, whether the account is free or paid.
- If you upgrade to Pay As You Go, Oracle does not charge for Always Free
  resources — only for usage beyond them. Staying on the free account is safer:
  it makes paid resources impossible to create by accident.

## 1. Sign up (once)

1. Go to <https://www.oracle.com/cloud/free/> and click **Start for free**.
2. Account type **Individual**. Use your real name, matching your card and
   phone number.
3. **Home region**: pick the region nearest to you that offers Ampere A1
   (Mumbai/Ahmedabad/Delhi for India, Singapore, Frankfurt, Ashburn, …). Out
   of host capacity is regional and temporary; you cannot change home region
   later without a new tenancy.
4. Card: any Visa/Mastercard **credit or debit** card with international online
   payments enabled usually passes the ~$1 verification hold (returned). If it
   is rejected, try another card or bank; some Indian banks block it.
5. Phone verification by SMS.

Do not upgrade the account to Pay As You Go during setup. On the free account
only Always Free resources can be created, so no accidental bill is possible.

## 2. Create the VM

Console → **Compute → Instances → Create instance**:

| Field | Value |
|---|---|
| Name | `altare` |
| Placement | any availability domain (retry/another AD on "out of host capacity") |
| Image | Ubuntu 24.04 (aarch64 / ARM64) |
| Shape | `VM.Standard.A1.Flex` — **2 OCPU, 4 GB RAM** |
| Networking | default VCN, public subnet, **assign a public IPv4** |
| SSH keys | paste your `~/.ssh/id_ed25519.pub` (or generate a new pair) |
| Boot volume | 50 GB (do not enable performance VPUs — not free) |

**Why 4 GB and not 12:** Oracle can reclaim an Always Free A1 instance it
deems idle — when, over 7 days, CPU 95th percentile < 20%, network utilization
< 20%, **and** memory utilization < 20%. At 12 GB, a single headless Chromium
stays below the memory threshold; at 4 GB its working set keeps memory
utilization well above 20%. 4 GB is also all you need (Chromium + Node ≈ 0.8–1.5
GB). See §5 for a belt-and-braces guard.

Create. Wait for state **Running**, then copy the public IP.

## 3. Log in and install Multiwatch

```bash
ssh -i ~/.ssh/id_ed25519 ubuntu@<public-ip>
```

Add to your Windows `C:\Users\<you>\.ssh\config` so the rest of the runbook works:

```sshconfig
Host altare
  HostName <public-ip>
  User ubuntu
  IdentityFile ~/.ssh/id_ed25519
```

On the VM:

```bash
sudo apt-get update && sudo apt-get install -y git
sudo git clone https://github.com/xyushman/MultiWatch.git /opt/multiwatch
sudo chown -R "$USER:$USER" /opt/multiwatch
cd /opt/multiwatch
sudo bash deploy/vps-loop.sh --video 'https://www.youtube.com/watch?v=<id>' --proxies 15 --retry 15
```

The installer:
- installs Node 22 if missing;
- on ARM64 downloads **Chrome for Testing `linux-arm64`** into `.browser/cft`
  (Google does not ship Chrome `.deb` for ARM; the distro `chromium` package
  on Ubuntu is a snap, which does not work on server);
- runs `npm ci` + `npm run build`;
- writes `/etc/multiwatch/multiwatch.env` (`HOST=127.0.0.1`, `PORT=8787`,
  `MW_VIDEO`, screens/proxies) and starts `multiwatch.service`, whose server
  runs the headless Chromium background worker(s).

Verify:

```bash
systemctl status multiwatch --no-pager
curl -s http://127.0.0.1:8787/api/health; echo
curl -s http://127.0.0.1:8787/api/playback | head -c 300; echo
curl -s http://127.0.0.1:8787/api/proxies | head -c 300; echo
journalctl -u multiwatch -n 30 --no-pager
```

Nothing is exposed to the internet: the server listens on `127.0.0.1:8787`,
the proxy bridge on `127.0.0.1:8899`. Keep the Oracle security list to SSH only
(that is the default). To view the wall, use an SSH tunnel from Windows:

```powershell
ssh -N -L 8787:127.0.0.1:8787 altare
```

then open <http://127.0.0.1:8787/>.

## 4. Staying inside Always Free

- Do not change home region; do not create a second A1 shape larger than
  2 OCPU total (1,500 OCPU-hours/month is used up by 2 OCPU × 730 h).
- Keep total block volumes ≤ 200 GB and 2 micro instances or fewer.
- Egress: ~800 GB/month at 720p against a 10 TB allowance. Leave headroom.
- Do not upgrade to Pay As You Go unless you need more capacity. If you do,
  Always Free resources stay free, but set a **Billing → Budgets** alert
  (e.g. $1) so nothing can slip through.
- On the free account, budget alerts are still worth setting up.

## 5. Idle reclamation guard (the one real risk)

Oracle may reclaim an Always Free compute instance it considers idle. The
definition is **all three at once** over a 7-day window:

- CPU utilization, 95th percentile < 20%
- Network utilization < 20%
- Memory utilization < 20% (A1 shapes only)

A headless Chromium playing video keeps CPU and network non-trivial, and the
4 GB shape pushes memory above 20% on its own in normal operation. To make the
memory condition impossible to meet, install the optional ballast unit below.
It holds ~1 GiB of RAM resident (25% of 4 GB), costs nothing, and does not
touch the wall:

```bash
sudo tee /etc/systemd/system/multiwatch-ballast.service >/dev/null <<'EOF'
[Unit]
Description=MultiWatch idle-reclaim guard (holds ~1 GiB resident)
After=network.target

[Service]
Type=simple
ExecStart=/usr/bin/node -e "const b=Buffer.alloc(1024*1024*1024); for (let i=0;i<b.length;i+=4096) b[i]=1; setInterval(()=>{ b[0]^=1 }, 30000);"
Restart=always
RestartSec=5
MemoryMax=1300M

[Install]
WantedBy=multi-user.target
EOF
sudo systemctl daemon-reload
sudo systemctl enable --now multiwatch-ballast
```

Check memory after 10 minutes: `free -m` should show ≥ 1 GB used
(cache does not count — the ballast is resident anonymous memory).

Note: reclamation applies to "idle Always Free compute instances"; a paid
resource on an upgraded account is not subject to it. If you later choose to
upgrade and keep usage inside the Always Free limits, the ballast is harmless
and can be removed:

```bash
sudo systemctl disable --now multiwatch-ballast
sudo rm /etc/systemd/system/multiwatch-ballast.service
sudo systemctl daemon-reload
```

## 6. Operate

Change the video:

```bash
cd /opt/multiwatch
sudo bash deploy/vps-loop.sh --video 'https://youtu.be/<new-id>'
```

Restart:

```bash
sudo systemctl restart multiwatch
```

Logs:

```bash
journalctl -u multiwatch -f
```

Update code:

```bash
cd /opt/multiwatch
git pull
sudo chown -R "$USER:$USER" /opt/multiwatch
sudo bash deploy/vps-loop.sh    # reuses the saved video/proxy settings
```

Test a proxy cycle by hand (same call the page makes when the video ends):

```bash
curl -s -X POST http://127.0.0.1:8787/api/proxies/cycle \
  -H 'Content-Type: application/json' -d '{"count":15}' | head -c 500; echo
```

Back up the pool (it contains custom proxy credentials):

```bash
sudo install -d -m 700 /root/multiwatch-backup
sudo cp /opt/multiwatch/data/proxy-pool.json /root/multiwatch-backup/
```

Uninstall:

```bash
sudo bash /opt/multiwatch/deploy/vps-loop.sh --uninstall
```

## 7. If something goes wrong

| Symptom | Cause / fix |
|---|---|
| "Out of host capacity" at create | Regional A1 scarcity. Try another availability domain, retry later, or pick another home region at signup. |
| Card rejected at signup | Card must allow international online payments and the name must match. Try another Visa/Mastercard; some debit cards work, some don't. |
| A1 shape missing in the shape list | Your home region has no A1 capacity at the moment, or you picked a region that doesn't offer it. |
| "Idle" warning email / instance stopped | Reclamation. Start it again in the Console, install the ballast (§5), or upgrade to Pay As You Go while staying inside the Always Free limits. |
| Server worker restarting in a loop | `journalctl -u multiwatch` — if it is a sandbox error the installer already probes and adds `--no-sandbox`; rerun with `--no-sandbox`. |
| Page loads, never plays | Check `curl -s http://127.0.0.1:8787/api/playback`. Datacenter IP + headless can get a YouTube challenge; add working proxies in Settings -> Proxy pool. Free proxies are slow and may return fewer than 15 — the worker's loop retries with backoff. |
| Tunnel closed after SSH | `ssh -N -L 8787:127.0.0.1:8787 altare` needs to stay open; use it only to view. |
| You never see "out of host capacity" but instance is 1 OCPU | Check shape in Console — keep total A1 OCPUs at 2; a 1 OCPU shape works with `--proxies` lower and 480p, but 2 is within the free monthly hours. |
