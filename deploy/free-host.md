# Free host for 24/7 loop mode — recommendation

Full survey of every free option (VMs, PaaS, sandboxes, VPS operators, CI):
[free-hosts-catalog.md](free-hosts-catalog.md). Step-by-step Oracle setup and
keep-it-free rules: [oracle-free.md](oracle-free.md).

Pick **Oracle Cloud Infrastructure Always Free — Ampere A1 (`VM.Standard.A1.Flex`)**.
It is a real always-on Linux VM, not a sleeping PaaS container, and it includes
enough outbound transfer for continuous streaming.

## Why this one

Verified against Oracle's Always Free documentation on 2026-12-20:

- **Ampere A1 (Arm64):** first 1,500 OCPU hours and 9,000 GB hours per month
  free, equivalent to **2 OCPUs and 12 GB RAM** running all month. Free for the
  life of the account in the tenancy's home region.
- **Outbound transfer:** 10 TB per month included.
- **Block/boot storage and two AMD micro VMs** are also included.
- Root access with your own SSH key, systemd, persistent disk — required by
  `deploy/vps-loop.sh` (server + server-managed headless Chromium workers + persistent proxy pool).
- Works on ARM64: `deploy/vps-loop.sh` now downloads Chrome for Testing
  `linux-arm64` into `multiwatch/.browser/cft` and installs its runtime
  libraries automatically when no system Chrome is found.

## Create the instance

1. Sign up at <https://www.oracle.com/cloud/free/> (card required for identity
   verification; Always Free resources are not charged). Choose a **home
   region** near you where `VM.Standard.A1.Flex` is offered — Always Free
   applies in the home region.
2. Console → **Compute → Instances → Create instance**:
   - **Image:** Ubuntu 24.04 (or 22.04), ARM64 build.
   - **Shape:** `VM.Standard.A1.Flex`, **2 OCPUs**, **4 GB memory** (more is
     fine up to 12 GB, or 1 OCPU/6 GB).
   - **Boot volume:** default (~50 GB) is enough.
   - ** SSH keys:** paste your public key (`~/.ssh/id_ed25519.pub`).
   - **Public IPv4:** assign one.
3. Security list: keep inbound closed except SSH (22). Multiwatch binds
   `127.0.0.1:8787` and the bridge `127.0.0.1:8899` only; do not open them.

Why not the full 12 GB? Oracle may reclaim an A1 instance as idle when, over a
7-day period, CPU 95th percentile < 20%, network utilization < 20%, **and**
memory utilization < 20%. A headless Chromium playing video uses well under
2 OCPUs of CPU and little network, so at 12 GB it can fall below 20% memory.
At 4 GB the same browser working set is comfortably above 20% memory, so the
idle condition is not met. 4 GB is also plenty for one headless player + the
Node server. Keep an eye on `journalctl -u multiwatch` after changes.

Capacity for A1 shapes is sometimes exhausted in a region ("out of host
capacity"). Retry, try another availability domain, or choose a different
home region at signup.

## Then deploy

From the Windows machine:

```powershell
tar -czf "$env:TEMP\multiwatch.tgz" -C "D:\Side Work\Project\MultiView" `
  --exclude=.git --exclude=.planning --exclude=.vscode `
  --exclude=node_modules --exclude=dist --exclude=data multiwatch
scp "$env:TEMP\multiwatch.tgz" ubuntu@<oracle-public-ip>:/tmp/multiwatch.tgz
ssh ubuntu@<oracle-public-ip> 'sudo rm -rf /opt/multiwatch && sudo mkdir -p /opt/multiwatch && sudo tar -xzf /tmp/multiwatch.tgz -C /opt && sudo chown -R "$(id -un):$(id -gn)" /opt/multiwatch && rm -f /tmp/multiwatch.tgz'
ssh ubuntu@<oracle-public-ip> 'cd /opt/multiwatch && sudo bash deploy/vps-loop.sh --video "<youtube-url-or-id>" --proxies 15 --retry 15'
```

Then follow [altare.md](altare.md) §3 to verify (`systemctl status`,
`journalctl`, `curl /api/health`, `/api/playback`, `/api/proxies`). Add this to `~/.ssh/config`
so the rest of the runbook applies as written:

```sshconfig
Host altare
  HostName <oracle-public-ip>
  User ubuntu
  IdentityFile ~/.ssh/id_ed25519
```

## Other free hosts — verified 2026-12-20

### Realistic alternatives

1. **Your own spare PC / laptop / Raspberry Pi 4–5 (4 GB+) / old desktop.**
   Truly ₹0/month if already owned; `npm run wall:pool` already runs the wall on
   Windows, or use `deploy/vps-loop.sh` on Ubuntu. Needs home internet + power
   + a UPS; residential IP is less likely to be challenged than a datacenter IP.
   Use a cheap mini PC (~₹8–15k) if no spare hardware. Main downside: not
   datacenter-reliable.
2. **Student plans — free for a fixed period, not forever.**
   - Azure for Students: $100 credit/year, renewed while enrolled, no card;
     plus limited 12-month free services. 4 GB VMs cost ~$30+/month, so the
     credit runs out; 1 GB B1s is too small for Chromium.
   - GitHub Student Developer Pack: DigitalOcean $200 credit, Heroku $13/month
     for 24 months, Azure credits. Enough for a 2 GB droplet for a year, not
     an indefinite host.
3. **Paid fallback (not free; only if Oracle capacity/signup fails):**
   a KVM VPS with >= 2 GB RAM (better 4 GB), >= 2 vCPU and >= 1 TB transfer.
   Hetzner Arm CAX11 (2 vCPU / 4 GB / 40 GB, around €4–6/month with IPv4) is
   ARM64-ready with the current installer. A 2 GB VPS can work with 480p
   playback; 4 GB is safer for 720p.

### Credit-based PaaS — checked and rejected for this workload

- **Railway Free** (the only no-card PaaS worth noting): $0 plan, $5 of
  resource usage per month, **0.5 GB RAM / 1 vCPU maximum per service**, 1 GB
  ephemeral disk, 0.5 GB volume. Services sleep after 5–10 min without
  *outbound* traffic and wake on the next request — an actively streaming
  browser keeps it awake. But the $5 buys only **500 MB RAM or 0.25 vCPU or
  100 GB egress** per month, and usage draws from all at once ($10/GB RAM/mo,
  $20/vCPU/mo, $0.05/GB egress). 720p video is roughly 800 GB/month (~$40
  egress alone) and Chromium regularly exceeds the 0.5 GB RAM cap. When the $5
  runs out, services stop until the next cycle. Fine for testing; not a free
  24/7 host. New accounts also get a one-time 30-day trial ($5 built in,
  1 GB RAM); that is temporary too.
- **Fly.io Free**: $5/month credit once a card is added; ~256–512 MB Machines
  are not enough for Chromium and the free credit does not cover video egress.
- **Render Free**: 512 MB, spins down after inactivity, ephemeral disk, limited
  bandwidth. Not 24/7 and not enough RAM.
- **Koyeb**: the pricing page lists paid compute plans (Pro) and its free
  allowance is for serverless Postgres; no viable free app compute tier.
- **Northflank Free Sandbox**: always-on and no sleeping, but requires a payment
  method and gives $20/month of resource credit. List prices are about
  $0.01667/vCPU-hour (~$12/mo) and $0.00833/GB-hour (~$6/mo/GB), plus egress
  at $0.06/GB — so 1 vCPU + 1 GB is about $18/month before video egress, which
  alone would exceed the credit. Not viable 24/7.
- **Hugging Face Spaces**: free personal accounts can host up to 2 Gradio
  Spaces on ZeroGPU; Docker Spaces require a paid plan. Not a VM and not
  persistent. Not suitable.
- **GitHub Codespaces**: free core-hours are capped, idle timeout max 4 hours,
  not a 24/7 host.
- **GitHub Actions / Colab / Kaggle**: scheduled/notebook limits, no 24/7
  process, and ToS restrictions.

### Other cloud free tiers

- **Google Cloud (`e2-micro`)**: 1 free VM in select US regions, 1 GB RAM and
  only **1 GB outbound transfer per month** free from North America — unusable
  for streaming; egress is billed beyond that. Too little RAM for Chromium.
- **AWS Free plan**: credits up to $200 over 6 months, account closes after 6
  months or when credits run out. Not permanent.
- **Azure free account**: $200 credit for 30 days plus 12 months of select free
  services, not an indefinite VM.
- **Oracle Always Free**: the only real free-forever VM with practical
  bandwidth. If A1 capacity is unavailable, retry/another availability domain,
  or upgrade the account to Pay As You Go while keeping usage inside Always
  Free limits and set budget alerts.

If Oracle reclaims the instance or you need guaranteed uptime later, a paid
tiny VPS (e.g. Hetzner CAX11-class ARM, ~€4–6/month) or converting the Oracle
account to Pay As You Go while keeping within Always Free limits is the next
step.

## If Oracle is blocked (card, capacity, signup)

Realistic minimum for this workload is **2 GB RAM**; 4 GB is comfortable. Below
2 GB, headless Chromium plus the Node server will swap or OOM on a 720p stream,
which rules out every 512 MB–1 GB free tier for real use. All of the following
are time-boxed — none runs forever for free:

1. **Azure for Students** — $100 credit per year, no card, renews while you are
   enrolled. A `Standard_B2pls_v2` (2 vCPU / 4 GB) is roughly $30–35/month at
   pay-as-you-go rates, so the credit is about three months of 24/7 or a year of
   occasional use. Check the Azure pricing calculator for your region.
2. **GitHub Student Developer Pack** — DigitalOcean $200 (about 10 months of a
   2 GB / 1 vCPU droplet) and Heroku $13/month for 24 months. A card is still
   required for identity even when credit covers usage.
3. **Alibaba Cloud ECS free trial** — 3 months for new accounts; specs vary by
   region (2 vCPU / 2 GB is typical). Fine for a short test, not a permanent
   host.
4. **Azure free account** — $200 for 30 days plus 12 months of select free
   services. The 12-month VM allowance is a 1 GB `B1s`: Chromium needs
   low-memory flags and 480p, and it will be slow.
5. **Google Cloud** — $300 for 90 days. The always-free `e2-micro` is 1 GB RAM
   with 1 GB/month egress, so it cannot stream.
6. **AWS** — up to $200 over 6 months; the account closes at 6 months or when
   the credits end.

**The only free option that never expires is hardware you already own.** A used
thin client or mini PC (HP t630/t640 class, 4–8 GB) costs about ₹2,000–4,000 and
draws 10–15 W, roughly ₹60–110/month of electricity in India — less than a
coffee. A Raspberry Pi 5 with 4 GB is about ₹5,000–6,000. Run `npm run wall:pool`
on Windows or `deploy/vps-loop.sh` on Ubuntu; the launcher already blocks sleep.
A residential IP is also less likely to be challenged by YouTube than a
datacenter IP.

## No credit card at all

Only three doors exist. Ranked by whether they can actually run the wall:

1. **Azure for Students** — no card, verified with a school email, $100 credit
   per year that renews while enrolled, plus 12 months of free monthly service
   amounts. A 2 vCPU / 4 GB `Standard_B2pls_v2` runs about $30–35/month, so the
   credit is roughly three months of 24/7 per year. Requires an active student
   email.
2. **Oracle with a debit card** — Oracle asks for a card for *identity*, not
   payment: a Visa/Mastercard debit card with international transactions enabled
   normally passes the ~$1 authorization, which is refunded. Nothing is charged
   while usage stays inside Always Free limits. This is the only route to a
   permanent free VM.
3. **Your own PC, mini PC, or Raspberry Pi** — no signup, no card, no expiry.
   `npm run wall:pool` on Windows or `deploy/vps-loop.sh` on Ubuntu.

Checked and rejected for this workload: **IBM LinuxONE Community Cloud** (free,
no card, 120 days, but s390x — Chrome for Testing has no s390x build),
**GitHub Codespaces** (60 core-hours/month), **Google Colab / Kaggle** (session
limits, no persistent server), **Railway / Render** (0.5 GB RAM cap, sleep).
Student Pack credits still require a payment method on the provider side
(DigitalOcean, Heroku) for identity, so they are not a no-card route.

## New find: Lightning AI Studio (no card, 16 GB RAM)

Checked 2026-12-20 on <https://lightning.ai/pricing>:

- **Free plan, $0, no credit card.** A phone number is required (anti-abuse).
- **One CPU Studio at a time, 16 GB RAM**, 50 GB persistent storage, 32-core
  pay-as-you-go available. That is more RAM than any other no-card tier by an
  order of magnitude, and the Studio does not sleep on idle.
- **Catch:** free Studios "run 24/7 but require restart every 4 hours". A
  restart ends the processes, so the wall must be relaunched afterwards.

Making it actually 24/7 needs two pieces, neither verified without an account:

1. **An external trigger** — Lightning exposes a CLI/API to start a Studio, so a
   free scheduled GitHub Actions job on a public repo (no card) can start it
   every ~3h50m.
2. **A startup hook inside the Studio** — a script that runs the Node server and
   the background Chromium worker when the Studio starts. Whether a free Studio allows
   `apt`, a user-level systemd unit, or a start hook is untested.

Risks: the free tier is aimed at students/hobbyists and they police abuse, so a
24/7 video stream may be treated as misuse; a suspension takes the wall with it.

**Second new option: Evolution Host free VPS** — 16 GB RAM / 8 cores free in
exchange for a backlink on a website you own, application-based, no card. Only
useful if you already run a site.

**Third: Hax.co.id / Woiden.id** — free IPv6 NAT VPS, no card, renewable on a
schedule. Roughly 1 GB RAM and IPv6-only, so it fails the browser bar and the
IPv4 proxy bridge.
