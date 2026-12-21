# Free hosting catalog — every option, and whether it can run Multiwatch

Compiled 2026-12-20. Prices and limits change; re-check before signing up.
"Card" means a payment method is required for identity, even when nothing is
charged.

## The bar

Multiwatch loop mode needs, on one machine:

- **2 GB RAM minimum** (headless Chromium + the Node server), 4 GB comfortable.
- **Persistent disk** — the proxy pool and the built app live on it.
- **Outbound bandwidth** — 480p is roughly 250 GB/month, 720p roughly 800 GB.
- **A real OS or container** where a browser and its libraries can be installed.
- **No scale-to-zero** — the page must stay open between videos.

Almost every free tier fails on one of these. The tables below say which.

## Tier 1 — can actually run it

| Host | Free offer | Card | RAM | Always-on | Catch |
|---|---|---|---|---|---|
| **Oracle Cloud Always Free** | `VM.Standard.A1.Flex`, 1,500 OCPU-h + 9,000 GB-h/month (2 OCPU / 12 GB), 2× `E2.1.Micro`, 10 TB egress/month | yes | 4–12 GB | yes, forever | Card for identity; A1 capacity can be exhausted; idle reclamation if CPU, network and memory all stay under 20% for 7 days |
| **Lightning AI** | 1 CPU Studio, 16 GB RAM, 50 GB persistent storage | **no** | 16 GB | 24/7 with a forced restart every 4 hours | Phone verification; restart needs an external trigger; free tier aimed at students, abuse-policed |
| **Azure for Students** | $100 credit/year + 12 months of free monthly service amounts | **no** | up to 4 GB (`Standard_B2pls_v2`) | yes while credit lasts | Requires a student email; ~3 months of 24/7 per year |
| **GitHub Student Pack → DigitalOcean** | $200 credit | yes (DO) | 2 GB droplet | yes | Card still required by DO; ~10 months |
| **Your own hardware** | PC, mini PC, thin client, Raspberry Pi 4/5 | **no** | yours | yes | Electricity only, ~₹60–110/month on a 10–15 W box |

## Tier 2 — free, but time-boxed

| Host | Free offer | Card | Why it is not 24/7 |
|---|---|---|---|
| AWS Free plan | up to $200 over 6 months | yes | Account closes at 6 months or when credits end |
| Google Cloud trial | $300 for 90 days | yes | Expires |
| Azure free account | $200 for 30 days + 12 months select services | yes | 12-month VM is a 1 GB `B1s` |
| Alibaba Cloud ECS | 3-month trial | payment method | Expires |
| Northflank Sandbox | $20/month of resources, always-on | yes | 1 vCPU + 1 GB ≈ $18/month before egress at $0.06/GB |
| Modal | $30/month of compute | no card for Starter | Sandboxes are not a persistent host |
| E2B | $100 one-time credit, 8 vCPU / 8 GB sandboxes | **no** | Sessions capped at 1 hour |
| Daytona | free trial | **no** | Trial, ephemeral sandboxes |
| Sevalla | trial credits for 1 month | yes for custom projects | Expires |
| Clever Cloud | signup credits, no card | **no** | Credits, not a permanent allowance |
| Fly.io | $5/month credit | yes | 256–512 MB machines; credit covers almost nothing |
| Railway | $5/month usage, 0.5 GB RAM / 1 vCPU cap | **no** | $5 buys 500 MB RAM *or* 0.25 vCPU *or* 100 GB egress; 720p needs ~800 GB |

## Tier 3 — free forever, cannot run it

| Host | Free offer | Blocker |
|---|---|---|
| Google Cloud always-free | `e2-micro`, 30 GB disk | 1 GB RAM; **1 GB egress/month** from North America |
| Render | 512 MB web service | RAM; spins down when idle; ephemeral disk |
| Railway (see above) | 0.5 GB | RAM cap |
| Koyeb | — | No free app-compute tier; free allowance is serverless Postgres |
| Zeabur | free dashboard | Free plan manages servers you already own; no free compute |
| Hugging Face Spaces | static Spaces | Docker and Gradio Spaces need a paid plan |
| Vercel / Netlify / Cloudflare Pages | static + functions | No persistent process, no browser |
| Deno Deploy / Val Town | serverless functions | No browser |
| Streamlit Cloud / Shinyapps | 1 GB, sleeps | Sleeps; no browser |
| Replit | Free Mode dev workspace | Deployments are paid; workspaces sleep |
| CodeSandbox / Gitpod | free dev hours | Hour caps; VMs are ephemeral |
| GitHub Codespaces | ≈120 core-hours/month (≈60 h on 2 cores) | Needs 720 h/month |
| Google Cloud Shell | 5 GB persistent disk, weekly usage cap | Sessions end on idle; not a server |
| Colab / Kaggle | notebook sessions | 9–12 h session limits |
| Firebase Studio | free workspaces | **Sunsetting 2027-03-22**, no new workspaces |
| Deta Space / Glitch / Cyclic | — | Shut down |
| IBM LinuxONE Community Cloud | free s390x VM, limited days, no card | s390x — Chrome for Testing ships no s390x build |
| AWS Educate / Microsoft Learn sandbox / Google Skills Boost | lab credits, no card | Labs are deleted after the module; not persistent |

## Tier 4 — free VPS operators (no card, low spec)

| Operator | Offer | Blocker |
|---|---|---|
| Hax.co.id | free IPv6 NAT VPS, renewable | ~1 GB RAM, IPv6-only — no IPv4 proxy bridge |
| Woiden.id | free IPv6 NAT VPS, renewable | Same |
| Segfault.net | free root server over SSH | Ephemeral container |
| VPSFree.cz | free VPS for members | Requires membership/contribution |
| Evolution Host | 16 GB / 8 cores free | Requires a backlink on a website you own and an application |
| Euserv | free IPv6 VPS | One-time setup fee; not free |

## Tier 5 — CI as a host (works technically, breaks terms)

| Service | Free minutes | Problem |
|---|---|---|
| GitHub Actions | unlimited on public repos, 2,000/month private | 6-hour job cap; hosting is outside the acceptable-use policy |
| GitLab CI | ≈400 compute minutes/month | Same, and far too few minutes |
| CircleCI / Travis | monthly credit | Same |

A chained-cron GitHub Actions wall is possible — 4 jobs a day keeps a public
repo inside the limits — but it violates GitHub's acceptable use and can take
the account with it. Not recommended.

## Shortlist

1. **Oracle Always Free** — the only permanent free VM that meets the bar.
2. **Lightning AI** — the only no-card option with enough RAM; 4-hour restarts.
3. **Azure for Students** — no card, ~3 months of 24/7 per year.
4. **Your own hardware** — no card, no expiry, ~₹60–110/month of power.

Everything else is either too small, asleep, expired, or against terms.
