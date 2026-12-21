# Multiwatch (Vue 3 + Vite)

Watch several YouTube, Twitch, and Kick streams side by side in one grid.

## Features

- **1 to 60 screens.** First run asks how many screens you want (default 12).
  Every screen is a separate embedded player, so 60 screens is very heavy.
- **Mirror mode (on by default).** Paste a URL once and it fills every screen.
  If you have not picked a screen count yet, the first paste fills 12. Pasting a
  new URL replaces the whole wall; the previous URL is remembered, so changing
  12 screens to 60 re-fills all 60 with the same stream.
- **Session persistence.** Screen count, layout, mirror mode, the current video,
  and the broadcast source are saved in `localStorage`, so they come back after
  a refresh. The last URL keeps running until you replace or clear it.
- **Playback counter.** Each start of a video — adding a URL, or loading the
  wall — counts one run for that source on this device. The count shows as a
  small `▶ N` badge on every panel and in Session settings, where it can be
  reset. It counts starts in this app, not YouTube's official view count.
- **Background playback (best effort).** While the tab is hidden or the window
  loses focus — including a Windows virtual-desktop switch — YouTube players are
  nudged to keep playing immediately and every 10 seconds, and returning to the
  tab asks them to continue from where they were instead of re-creating them.
  Nothing restarts like a page reload. A frozen or discarded tab still depends
  on the launcher below, because a web page cannot override the browser.
- **Shared wall state (optional).** Run the included server and the current
  source, screen count, mirror mode and layout are stored server-side. A device
  that opens the site adopts that wall on load, and local changes are pushed
  back (last write wins). A share-link view never overwrites it. Without the
  server it falls back to `localStorage` silently.
- **Share links.** The Share button copies a URL containing the session
  (`v`, `layout`, `screens`, and `mirror`). Mirror links stay short by storing
  only one source.
- **Looping YouTube videos.** YouTube embeds use `loop=1`, so regular videos
  repeat until you change the URL. Twitch and Kick live streams run
  continuously; Twitch VODs and clips still stop at the end.
- **24/7 loop mode.** For a single YouTube video: when the player reports the
  video ended, the page verifies N fresh live free proxies (default 15), switches
  the local bridge egress to a different exit, and replays the video through it
  — retrying with backoff if the refresh fails. Native YouTube looping is turned
  off while loop mode runs so the real end event is caught. Configure in
  **Settings → Loop mode**, or launch with `?loop=1&loopProxies=15&loopRetry=15`.
  Needs the local Node server; on a VPS `deploy/vps-loop.sh` installs it as two
  systemd services (see [deploy/altare.md](deploy/altare.md)).
- **Supported links.** YouTube `watch?v=`, `youtu.be`, Shorts, `/live/`,
  `/embed/` and `/v/` links; Twitch channels, VODs and clips; Kick live channels.
  Kick VOD pages are rejected because the public Kick player only embeds a
  channel, and other site pages (Twitch `/directory`, Kick `/video/…`, …) are
  rejected instead of being embedded as a channel name.
- **Always active (best effort).** Holds a Screen Wake Lock and plays a
  near-silent audio loop so the display does not sleep and the tab is less
  likely to be frozen while backgrounded. It defaults to on.
- **Rotating streams.** Optionally re-create every player on a timer (15 min,
  30 min, 1 hour, or 2 hours). This is useful for stale streams. Each rotation
  also advances the local proxy pool egress when its server is running. It is
  **not** an IP proxy by itself.
- **Proxy pool (local bridge).** `npm run wall:pool` (or `npm run serve` plus
  **Settings → Proxy pool**) manages HTTP / HTTPS / SOCKS5 / SOCKS4 proxies:
  auto-harvested free exits, your own pasted proxies (with `user:pass`), a
  WARP → custom-proxy chain and stream-isolated Tor circuits. Every browser
  connection is forwarded through the local bridge (`127.0.0.1:8899`).
- **Per-screen proxies.** `-ProxyPool -ScreenWindows -Screens N` opens one
  browser window per screen, each with `?screen=N`, its own bridge port
  (`8900 + N - 1`) and its own pool proxy (the server prefers a different exit
  IP per screen when the pool has enough unique exits). When that window's
  video changes the server rotates only that screen's proxy (never the shared
  route or other screens). Same-video reloads and rapid flips are guarded, so
  watch time and view counts are not spammed by reload loops.
- **Layouts.** Auto, Focus, Rows, and Columns. Auto follows the screen count;
  the other presets override it.
- **Themes.** Dark and light.

## Important limitations

- **A web page cannot change your IP address.** The proxy/gateway fields only
  route the iframe URL through a gateway you host yourself. JavaScript cannot
  apply an HTTP proxy to a cross-origin YouTube/Twitch iframe. To route the
  whole browser, use the launcher or the local proxy pool bridge below —
  never a static browser-only deployment.
- **The proxy pool needs the bundled Node server.** It is mounted on `/api/proxies`
  from `server/index.js` only, so it does not exist on Vercel/serverless. Local
  browsers reach it over loopback; remote browsers on a deployed instance
  (Fly, VPS, Docker) manage it same-origin from **Settings → Proxy pool** with
  no token by default. Set `MULTIWATCH_ADMIN_TOKEN` if you want to require
  admin sign-in for remote access. It stores proxy credentials in
  `data/proxy-pool.json`; keep that file private.
- **Background playback is not guaranteed.** Browsers may pause or throttle a
  hidden tab, and Windows can still sleep or suspend the browser. Wake Lock
  only keeps the *display* awake. See "Running a wall unattended" below for the
  launcher that actually addresses this.
- **No 24/7 server-side playback.** The *state* can live on a server, but the
  video still needs a real browser. A static SPA cannot run without one,
  serverless hosts only run functions on request, and running a headless
  browser against streaming platforms violates their terms.
- **Loop mode still needs a browser and the local Node server.** The cycle
  endpoint verifies every free proxy before switching, but public exits are slow
  and short-lived; a refresh may return fewer than requested and is retried with
  backoff. Free-proxy exits and datacenter VPS IPs can also be challenged by
  YouTube regardless of the proxy. Do not use this to inflate views.
- **Do not use this to inflate views.** Running the same video on many screens
  with rotating proxies is view manipulation, violates platform rules, and can
  get accounts or channels banned.

## Running a wall unattended

Switching to another app makes browsers throttle hidden tabs, and Windows will
eventually sleep the machine. Neither can be fixed from inside the page, so
there is a launcher that fixes both from outside the browser:

```powershell
npm run dev                 # terminal 1: serve the app
npm run wall                # terminal 2: open the wall window
```

`scripts\start-multiwatch.ps1` (or double-click `scripts\start-multiwatch.cmd`)
does four things:

1. starts Chrome or Edge with `--disable-background-timer-throttling`,
   `--disable-backgrounding-occluded-windows`, `--disable-renderer-backgrounding`
   and Memory Saver / occlusion detection disabled, so the wall keeps rendering
   while another window has focus;
2. uses a dedicated browser profile (`%LOCALAPPDATA%\Multiwatch\browser-profile`)
   so those flags do not affect your normal browsing;
3. calls `SetThreadExecutionState` with `ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED`
   while the window is open, so the PC does not sleep — and always releases it
   on exit, even with Ctrl+C;
4. optionally pins the window: `npm run wall -- -AlwaysOnTop`.

Use `npm run wall:preview` to point it at a `vite preview` build on port 4173
instead of the dev server. If your preview runs on another port, pass it
explicitly:

```powershell
npm run build
npx vite preview --port 4180 --strictPort   # terminal 1
npm run wall -- -Url http://localhost:4180  # terminal 2
```

Switching Windows virtual desktops makes the wall window invisible. A normal
Chrome window can still pause playback, throttle timers, or discard the tab
under memory pressure. No page script can prevent that. The app now nudges
players on `blur`/`focus` as well as `visibilitychange`, but the launcher's
browser flags are what stop Chrome from backgrounding the window in the first
place. In Chrome settings also turn off **Memory Saver** (or add the site to
“Always keep these sites active”), and in Windows turn off **Energy Saver** if
it is throttling background apps.

### Routing through a proxy

Only the whole browser window can be given a `--proxy-server` — a page cannot
proxy a cross-origin iframe. The launcher takes one proxy for everything (per
*panel* proxies inside a single window are not possible; per *window* proxies
come from the local pool, see
[Per-screen proxies](#per-screen-proxies-one-window-per-screen)):

```powershell
npm run wall -- -ProxyList .\scripts\proxies.example.txt        # pick one from a file
npm run wall -- -ProxyList .\my-proxies.txt -Shuffle            # random working one
npm run wall -- -Proxy socks5://1.2.3.4:1080                    # one specific proxy
npm run wall -- -ProxyCountry IN                                # fetch + test from Proxifly
npm run wall -- -ProxyList .\my-proxies.txt -ProxyOnly          # resolve, print, exit
```

**Proxy list format** (`-ProxyList`, alias `-ProxyFile`): plain text, one entry
per line. `socks5://1.2.3.4:1080`, `socks4://…`, `http://…`, `https://…`, or bare
`1.2.3.4:1080` which uses `-ProxyScheme` (default `socks5`). Blank lines and `#`
comments are ignored, and a comment can trail an entry. Credentials
(`user:pass@host:port`) are skipped — Chrome's `--proxy-server` cannot carry
them. See `scripts/proxies.example.txt`.

In the app, **Settings → Proxy gateways** is a different thing: it only accepts
URL-rewriting gateways such as `https://proxy.example/embed?url={url}`. Raw
`http://1.2.3.4:8080` / `socks5://1.2.3.4:1080` entries are rejected and removed
from saved settings, because an iframe cannot use them and they would break
every screen. Automatic proxy-list fetching inside the browser is not included:
public APIs are CORS-blocked, and shipping an API key in a static bundle exposes
it to everyone.

Each candidate is tested by fetching its exit IP through it; dead entries are
skipped until one works, then `-Shuffle` picks a different starting point next
launch. `-MaxProxyTries` (default 40) caps how many are tried.

`-ProxyCountry` builds the list from `proxifly/free-proxy-list`, ranking
elite > anonymous > transparent and HTTPS-capable first, and additionally
verifies the exit country.

**Measured 2026-11-01 — the free list is not usable for this:**

| Check | Result |
| --- | --- |
| Indian entries in the list | 256 |
| Of those, `elite` (hides your IP) | 0 — all 256 are `transparent` |
| Candidates tested across IN + US + file | 30+ |
| Candidates that completed a TLS connection | 0 |
| Direct connection (no proxy) | worked |
| Local CONNECT proxy, same code path | selected and verified correctly |

Transparent proxies forward your real IP in headers, so they would not hide
anything even if they connected. The resolver itself is verified working — a
local CONNECT proxy was picked out of a list containing a dead entry, with its
exit IP and country confirmed. The free list simply has nothing alive. For a
wall that has to stay up, pass `-Proxy`/`-ProxyList` with a paid endpoint.

Per-screen proxies are supported through the local pool: run one browser window
per screen (`scripts/start-multiwatch.ps1 -ProxyPool -ScreenWindows -Screens N`),
each on its own local bridge port and its own pool entry. See
[Per-screen proxies](#per-screen-proxies-one-window-per-screen). Rotating proxies
per *viewer* (each viewer of a shared page) is still not a feature.

### Proxy pool (local bridge)

`npm run wall:pool` starts the bundled server if it is not already running,
auto-harvests and verifies a few free proxies when the pool is empty, and opens
the wall with `--proxy-server=http://127.0.0.1:8899`. That `:8899` listener is a
localhost HTTP proxy bridge: Chrome cannot put credentials in `--proxy-server`
and cannot chain hops, so the bridge takes each browser connection and dials
the active pool route itself.

Manage it from **Settings → Proxy pool** while the bundled server is running
locally (`npm run serve` / `npm run wall`) or deployed (Docker / Fly / VPS):

- **No token required (default):** open **Settings → Proxy pool** on the local
  or deployed URL and manage the pool directly. Loopback browsers are always
  accepted; remote browsers are accepted when the request is same-origin
  (`Origin` / `Sec-Fetch-Site` checked) so other websites cannot drive the API
  through a visitor's browser. Proxy mutations still require JSON bodies.
- **Optional admin gate:** set `MULTIWATCH_ADMIN_TOKEN` (16+ characters,
  e.g. `openssl rand -hex 24`) in the server environment and restart to lock
  non-loopback management behind that token. Open **Settings → Proxy pool**,
  enter the token once, and the server exchanges it for an HttpOnly,
  SameSite=Strict session cookie (Secure over HTTPS, 12-hour expiry). Sign out
  from the panel footer. The token is never stored in the page. Remote API
  clients can instead send `Authorization: Bearer <MULTIWATCH_ADMIN_TOKEN>`;
  loopback (including the server's background Chromium workers) still needs nothing. Failed sign-ins
  are rate limited (8 per client IP, 80 global, per 5 minutes).
- **Exposure note:** without a token, anyone who can reach the server can
  manage the proxy pool. That is fine on a private/local deployment; on a
  public URL add `MULTIWATCH_ADMIN_TOKEN` or put authentication in front.

Features:

- **Add your own** — one per line, any mix of
  `http://user:pass@host:port`, `https://host:port`, `socks5://user:pass@host:port`,
  `socks4://host:port`, `host:port:user:pass`, or bare `host:port` (HTTP).
  New entries are verified with a real exit-IP probe before they are selected.
- **Auto-harvest** (on by default) — pulls the public Monosans HTTP / SOCKS5
  lists and Proxifly's `free-proxy-list` (elite, non-transparent entries only)
  over HTTPS, skips private addresses, tests candidates through the same wire
  layer (HTTPS exit probe, falling back to HTTP), keeps at most 3 per known
  country, and refreshes auto-free entries every 20 minutes. It triggers only
  when the pool has no healthy route and is rate-limited to once per 2 minutes.
- **Auto-switch** (on by default) — if the active route fails twice, it is
  marked dead and the pool moves to the next healthy entry; when none remain
  it clears the active route and triggers auto-harvest (if enabled).
- **WARP → custom proxy** — when enabled, every custom entry's chain is
  `127.0.0.1:40000` (Cloudflare WARP local proxy, first hop) followed by your
  custom proxy (second hop, including auth). The panel shows whether WARP is
  detected on `:40000`. Auto-free entries are never chained through WARP.
- **Tor SOCKS5 circuit (stream-isolated)** — detects a local Tor SOCKS5
  listener on `:9150` or `:9050`, races 4 circuits in parallel using the Tor
  `IsolateSOCKSAuth` username/password convention so each circuit gets its own
  Tor stream-isolation key, and cycles the best four for bridge connections.
- **Rotate now** switches to the next healthy route; each app stream rotation
  also advances the pool when the server is reachable.

Tor itself is not bundled: start Tor Browser (listens on `:9150`) or a Tor
daemon with `SocksPort 9050`. WARP is not bundled either: install Cloudflare WARP
with `warp-cli mode proxy` (default `:40000`), or use the portable
`scripts/wireproxy.exe` + `wgcf-profile.conf` fallback from the launcher.

**Proxy pool API** (`/api/proxies*`; loopback, a same-origin remote browser,
or — when `MULTIWATCH_ADMIN_TOKEN` is configured — an admin session cookie or
`Authorization: Bearer <token>`):

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/auth/status` | `{ configured, authenticated, local, access }` |
| POST | `/api/auth/login` | `{ "token": "<admin token>" }` → sets the admin session cookie |
| POST | `/api/auth/logout` | Revoke the current admin session |
| GET | `/api/proxies` | Snapshot: entries, active route, bridge, WARP, Tor, harvest |
| POST | `/api/proxies/add` | `{ "text": "socks5://user:pass@host:port\n..." }` |
| POST | `/api/proxies/:id/test` | Re-verify one entry |
| DELETE | `/api/proxies/:id` | Remove an entry |
| POST | `/api/proxies/select` | `{ "id": "<entryId>" \| "tor" \| "direct" }` |
| POST | `/api/proxies/rotate` | Advance to the next working route |
| POST | `/api/proxies/cycle` | Loop mode: `{ "count": 15 }` verify fresh live free proxies, replace auto-free entries, switch to a different exit |
| POST | `/api/proxies/screen/:n/attach` | Screen window `n` (1–60): `{ "videoKey" }` — starts bridge port `8900+n-1`, assigns a proxy, seeds the video key without rotating |
| POST | `/api/proxies/screen/:n/change` | `{ "videoKey", "mode"?: "rotate"\|"cycle", "count"? }` — rotates **only screen n's** proxy when its video changes; same key / cooldown returns `rotated: false` |
| POST | `/api/proxies/screen/:n/select` | `{ "id": "<entryId>" \| "direct" \| "tor" }` — pin one screen's route |
| POST | `/api/proxies/screen/:n/rotate` | Move one screen to another usable proxy now |
| POST | `/api/proxies/screen/:n/cycle` | Verify fresh free proxies (shared wall route untouched), then rotate one screen |
| POST | `/api/proxies/harvest` | Start a harvest (`{ "wait": true }` to block) |
| POST | `/api/proxies/tor/race` | Race 4 new isolated Tor circuits |
| POST | `/api/proxies/settings` | `{ autoHarvest, autoSwitch, warpForCustom }` |

Settings and the pool persist in `data/proxy-pool.json` (gitignored). The bridge
runs inside the Node server; stop the server with `Ctrl+C` to stop it.
`npm run test:proxy` runs the self-contained wire/pool/bridge test against local
mock proxies (no internet needed); `npm run test:screen` and
`npm run test:auth` cover the per-screen API and admin authentication.

Public free proxies are slow, short-lived, and often dead; the verifier removes
dead ones rather than routing through them. The harvest and the regular
`-ProxyCountry` launcher path rely on the same public list. For a wall that must
stay up, add a paid proxy or your own WARP chain instead.

### Per-screen proxies (one window per screen)

A single browser window has one `--proxy-server`, so per-screen routing means
one browser window per screen. Each window opens `?screen=N` (1–60) and is
launched with its own bridge port `http://127.0.0.1:(8900 + N - 1)` and its own
browser profile:

```powershell
.\scripts\start-multiwatch.ps1 -ProxyPool -ScreenWindows -Screens 3
# or with the video baked into each window URL:
.\scripts\start-multiwatch.ps1 -ProxyPool -ScreenWindows -Screens 1 -Video 'https://youtu.be/<id>'
```

The server assigns each screen a different proxy entry and, when the pool has
enough unique exits, a different **exit IP** per screen. Before opening windows
the launcher checks the pool and, if it has fewer working exit IPs than
screens, runs one fresh verification cycle (up to about 50s) and warns if the
pool still cannot cover every screen. Harvest and cycle prefer verified exit
IPs that are not already in the pool and spread tests across hosts so one
host's ports do not crowd out the batch. The pool still
needs at least one unique exit IP per screen: free lists often expose many
ports on one host (all sharing an exit), so for nine distinct-IP screens add
nine custom proxies with different exits or refresh the pool with
`POST /api/proxies/cycle {"count":15}` and check `screens.list[].exitIp` in
`GET /api/proxies` for duplicates. The main wall tab uses one browser profile,
so all iframes in that tab share the wall bridge; per-screen IPs require one
`?screen=N` window per screen.

Each window's URL is the app URL plus `screen=N` (and `v=yt:<id>&screens=1`
when launched with `-Video`), e.g. `http://localhost:8787/?screen=3` or
`http://localhost:8787/?v=yt:<id>&screens=1&screen=3&loop=1`. The page signals
the server (same-origin `/api/proxies/...`):

1. **Attach** — `POST /api/proxies/screen/N/attach { videoKey }`. The server
   starts that screen's private bridge on `8900 + N - 1` (lazily, so a 1-window
   deployment is not opening 60 ports), gives the screen its own pool proxy
   (preferring one no other screen uses), and seeds the current video key
   **without rotating**. If the server already knows a different key (the old
   video was showing when the server last heard from this screen), it returns
   the old key so the client's normal change signal performs the rotation.
2. **Change** — `POST /api/proxies/screen/N/change { videoKey }`. Sent only
   when the source actually changes. The server rotates **only that screen's**
   proxy, cuts only that screen's open CONNECT tunnels so its next request uses
   the new exit, and never touches the shared wall route or other screens.
   Response field `assignment` / `change.to.exitIp` tells the window its new
   route; the iframe is held behind a "Switching proxy…" gate until then and
   mounts the new video once, through the new proxy.
3. **Failure/limits** — same `videoKey` is a no-op; each screen has a
   `MULTIWATCH_SCREEN_CHANGE_COOLDOWN_MS` rate guard (default 5 s); a pinned
   `direct`/`tor` screen stays pinned; if the pool is unreachable the window
   plays the video directly instead of blocking. The entry for screen N in the
   pool snapshot (`screens.list[]`) shows its current entry, exit IP, bridge
   port and the last signal (`signal.lastChangeAt` / `lastReason`).

**Watch-time / view-spam guard.** Rotating a proxy normally forces a fresh
player load; doing that on a reload, timer tick, iframe remount or duplicate
signal would inflate views/watch time. The client only signals a rotation on a
real source change (comparing `type:subtype:sourceId`), and the server refuses
to rotate twice for the same key or more than once per cooldown window. In a
dedicated single-video screen window the stream-rotation timer is disabled (a
`?loop=1` screen cycles on video end exactly once via
`/api/proxies/screen/N/cycle`), so a 24/7 replay does not churn proxies or views.

Per-screen state persists in `data/proxy-pool.json` (`screens`,
`screenSignals`). The main wall's single bridge on `:8899` and its shared route
are unchanged.

## 24/7 loop mode

Loop mode plays one attached YouTube video, waits for its real `ended` event,
then asks the local server to refresh the pool and switch exits before replaying
the same video. It is off by default.

- **Turn it on** in **Settings → Loop mode** (single YouTube video only), or
  open the wall with:
  `?v=yt:<videoId>&screens=1&mirror=0&loop=1&loopProxies=15&loopRetry=15`.
  `loopProxies` (1–25, default 15) is how many fresh verified proxies each cycle
  requests; `loopRetry` (5–600 s, default 15) is the retry base delay.
- **End detection.** The panel stops passing YouTube's native `loop=1` while
  loop mode is active, subscribes to the iframe player (`enablejsapi=1`), and
  treats `playerState 0` / `onStateChange(0)` after playback as the end of the
  video. While loop mode is on, the page opts out of shared-wall cloud sync so a
  saved multi-screen wall cannot overwrite the looping player on reload.
- **The cycle (`POST /api/proxies/cycle` or per-screen
  `POST /api/proxies/screen/N/cycle`).** The Node server fetches the public
  Monosans HTTP/SOCKS5 lists (Proxifly elite as fallback), tests candidates
  concurrently through the same wire layer (`HTTPS` exit probe, then `HTTP`),
  stops as soon as `count` proxies are verified (deadline 45 s). In shared-wall
  mode the auto-free entries are replaced with those fresh entries (custom
  entries are never touched) and the fastest fresh proxy whose endpoint and exit
  IP differ from the one that just played becomes active. In per-screen mode
  only that screen's assignment moves to a freshly verified proxy with a
  different exit IP; other screens' entries stay untouched, so each screen
  rotates its own proxy independently when its own video ends. The page then
  bumps its player epoch; the iframe is fully re-created with a cache-buster and
  loads the same video through the new route. The video plays from the start.
- **Failures.** If no candidate verifies (or the server is unreachable), the
  old exit is kept, the page logs the error, and it retries `loopRetry` seconds
  later with backoff (up to 2 minutes, 4×). It never tight-loops.
- **Status.** The bottom-left pill (`LoopStatus.vue`) shows waiting / switching
  / retrying, cycle count, last result (verified count, exit IP/place, active
  route, elapsed time) and the recent event log. The settings panel mirrors it.
- **Requirements.** The bundled Node server must be running (`npm run serve` or
  the VPS installer) because the cycle endpoint and `127.0.0.1:8899` bridge live
  there; Vercel/serverless has no proxy pool and loop mode cannot cycle there.

### Background playback (server-managed, survives closed tabs)

Playback is authoritative on the bundled Node server, not in a browser tab.
When background playback is enabled, the server launches one headless
Chromium worker per screen:

- Each worker gets its own profile directory and its own local proxy bridge
  port (`127.0.0.1:8900 + screen - 1`), plays the video via a normal page boot
  with `?v=yt:<id>&screen=N&bg=1&bgSession=...&loop=1&loopProxies=...&loopRetry=...`,
  detects the real YouTube `ended` state, cycles that screen's proxy through
  `POST /api/proxies/screen/N/cycle`, and replays through the new exit.
- Workers report live position, duration, player state and loop phase to
  `POST /api/playback/report` every second. The server persists enable/video/
  screens/proxy settings, replay epoch and last positions in
  `background.json` (`MULTIWATCH_BACKGROUND_FILE`; `/data/background.json` in
  Docker/Fly).
- Closing every client tab or window does not stop playback. A normal tab
  polls `GET /api/playback`; when the worker is active it adopts the wall's
  video/screens and mounts its iframe with `start=<worker live position>`.
  When a worker finishes a proxy cycle the server bumps the replay epoch and
  open tabs remount at the worker's new live position. Crashed workers are
  respawned with backoff and resume from the last reported position.
- **Controls:** the background status pill shows each screen's state
  (starting/playing/rotating/retrying/ended), live position and proxy result,
  with a stop button. The loop toggle, video change, screens and proxy count in
  the UI push to `POST /api/playback/config`; Clear All disables background
  playback only from an owning wall tab, not from screen/worker viewers.
- **API:** `GET /api/playback`, `POST /api/playback/config`
  (`{enabled, video, screens, proxyCount, retrySeconds}`),
  `POST /api/playback/report` (worker heartbeat; requires the worker's
  session), `POST /api/playback/replay` (`{screen?}`). Access follows the
  same rules as `/api/proxies*`: loopback and same-origin remote browsers work
  without a token when `MULTIWATCH_ADMIN_TOKEN` is unset; cross-site requests
  are blocked (`403 cross_site_blocked`); when a token is configured, remote
  calls need a session cookie or `Authorization: Bearer <token>`.
- **Config bootstrap:** `MW_VIDEO` (or `MW_WATCH_URL`) seeds the video on first
  boot or when the video differs from the stored config; otherwise the saved
  `background.json` config stays authoritative (so enabling/disabling in the
  UI survives restarts). `MW_BACKGROUND_SCREENS` (1–60, default 1),
  `MW_PROXIES` (1–25) and `MW_RETRY` (5–600 s) provide first-boot defaults.
  `MW_KIOSK=0` or `MULTIWATCH_BACKGROUND=0` disables background playback on
  that server. `MULTIWATCH_CHROME` overrides the Chromium executable.
- **Multi-screen:** set `screens=N` (or `MW_BACKGROUND_SCREENS=N` on first
  boot). N screens need N workers (more CPU/RAM) and N unique working proxy
  entries with distinct exit IPs for N distinct exits; free proxy lists may
  not supply that many TLS-valid YouTube exits at once, so add custom proxies
  in **Settings → Proxy pool** for stable distinct exits.

### VPS deployment (altare)

`deploy/vps-loop.sh` installs loop mode on a Debian/Ubuntu host. It installs
Node 22, Chromium/Chrome and builds the app, writes
`/etc/multiwatch/multiwatch.env` (bound to `127.0.0.1`, with `MW_VIDEO`,
`MW_BACKGROUND_SCREENS`, `MW_PROXIES`, `MW_RETRY`,
`MULTIWATCH_BACKGROUND_FILE`), and starts one `multiwatch.service` (server +
bridge + server-managed background Chromium worker(s)). Any legacy
`multiwatch-kiosk.service` is disabled and removed.

```bash
sudo bash deploy/vps-loop.sh \
  --video 'https://www.youtube.com/watch?v=<id>' \
  --proxies 15 --retry 15
```

Useful flags: `--screens N` (background workers, default 1), `--no-sandbox`
(if the kernel blocks Chromium's sandbox), `--proxies`, `--retry`, `--port`,
`--bridge-port`, `--user`, `--no-apt`, `--uninstall` (`--mode` is accepted as
a legacy no-op; background workers are always headless). Logs:
`journalctl -u multiwatch -f`. The full step-by-step runbook for the `altare`
host — sync, install, verify, change video, troubleshooting — is
[deploy/altare.md](deploy/altare.md). `deploy/loop-url.mjs` generates the exact
loop URL locally:

```bash
node deploy/loop-url.mjs 'https://youtu.be/<id>' --proxies 15 --retry 15
```

### Docker, Fly.io, Altare and Lightning AI

The repo ships a production container image: Node server + local proxy bridge
+ server-managed headless Chromium background worker(s) in one image. The image
runs tini as PID 1, starts the server (which spawns/supervises one Chromium
worker per screen) as the unprivileged `node` user, ships a `HEALTHCHECK`
against `/api/health`, and persists wall state, background playback config
(`/data/background.json`) and the proxy pool in `/data`.

**Compose (recommended):**

```bash
cp deploy/docker.env.example deploy/.env     # set MW_VIDEO (or leave blank)
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --build
docker compose -f deploy/docker-compose.yml ps
curl -s http://127.0.0.1:8787/api/health
```

**Plain Docker:**

```bash
docker build -t multiwatch-loop .
# 24/7 background playback: server-managed headless Chromium worker(s)
docker run -d --name multiwatch --restart unless-stopped \
  -p 127.0.0.1:8787:8787 -v multiwatch-data:/data \
  -e MW_VIDEO='https://youtu.be/<id>' multiwatch-loop
# Several screens, each with its own profile/bridge/exit:
#   add -e MW_BACKGROUND_SCREENS=9 (needs 9 distinct working proxies + CPU/RAM)
# Web wall only (on demand viewing, no headless Chromium)
docker run -d --name multiwatch --restart unless-stopped \
  -p 127.0.0.1:8787:8787 -v multiwatch-data:/data \
  -e MW_KIOSK=0 multiwatch-loop
```

**Settings → Proxy pool** works from your own browser against a published
container (and on Fly/VPS) with no token. Same-origin checks still apply, and
the API does not return proxy passwords (only `hasAuth`). To require admin
sign-in for remote management, add a token:

```bash
docker run -d --name multiwatch --restart unless-stopped \
  -p 8787:8787 -v multiwatch-data:/data \
  -e MW_VIDEO='https://youtu.be/<id>' \
  -e MULTIWATCH_ADMIN_TOKEN="$(openssl rand -hex 24)" multiwatch-loop
```

Compose: leave `MULTIWATCH_ADMIN_TOKEN` empty for direct access, or set it in
`deploy/.env`. With a token set, open **Settings → Proxy pool**, enter the
token, and the session cookie is HttpOnly + SameSite=Strict + Secure over
HTTPS. The server's own background Chromium workers are loopback and
never need the token. The legacy `MULTIWATCH_TRUST_PRIVATE_PEERS=1` opt-in still works for
host-only Docker but is not required for the deployed UI or with a token; never
combine it with a publicly exposed port.

`MW_VIDEO` accepts a YouTube URL, `youtu.be` link, or bare ID; it seeds the
stored background config on first boot or when the video changes. An empty
`MW_VIDEO` leaves background playback off (web-only mode) until enabled in the
UI or via `POST /api/playback/config`. `MW_WATCH_URL` is also accepted as a
video source. `MW_BACKGROUND_SCREENS` (default 1), `MW_PROXIES` (default 15)
and `MW_RETRY` (default 15) set first-boot defaults. The entrypoint takes
ownership of a root-mounted volume, drops to `node` and `exec`s the server,
which owns all Chromium background workers (spawning/restarting them with
backoff); on `docker stop` SIGTERM stops workers, flushes state/pool and exits
cleanly. Chromium needs `MW_NO_SANDBOX=1` (the default) inside Docker; set it
to `0` only if you add the kernel capabilities/userns needed for Chrome's
sandbox. `MW_KIOSK=0` or `MULTIWATCH_BACKGROUND=0` disables background
playback on that server.

**Production notes**

- Proxy pool access is layered:
  - **Loopback** (`127.0.0.1`, `::1`, localhost `Host`) is allowed without a
    token; loopback browser requests are checked for a loopback `Origin` /
    `Sec-Fetch-Site`.
  - **Remote, no token configured (default):** same-origin browser requests
    are allowed directly. Cross-origin `Origin` or `Sec-Fetch-Site: cross-site`
    requests are refused (CSRF), and all proxy mutations require
    `application/json` bodies (64 KB cap). Non-browser API clients with no
    browser origin headers can also call it. The snapshot never returns stored
    proxy passwords (`hasAuth` only). Anyone who can reach the server can
    manage the pool in this mode.
  - **Remote admin (optional):** set `MULTIWATCH_ADMIN_TOKEN` (16+ chars) to
    require sign-in for every non-loopback request. The UI exchanges the token
    for an HttpOnly, SameSite=Strict, Secure-over-HTTPS session cookie (12 h)
    or API clients send `Authorization: Bearer <token>`. Failed sign-ins are
    rate limited; without a valid session/token the API returns
    `401 admin_required`. Loopback and the server's background Chromium workers still work with no
    token.
  - `MULTIWATCH_TRUST_PRIVATE_PEERS=1` remains an optional host-only Docker
    escape hatch (private bridge-gateway peer + loopback `Host`/`Origin`, no
    forwarded headers). Prefer the admin token or the open default. Never
    publish the port publicly with that flag.
- **Fly.io:** works with no extra secret. Open **Settings → Proxy pool** on
  `https://<app>.fly.dev` and manage the pool directly. To require a remote
  admin token instead, run
  `fly secrets set MULTIWATCH_ADMIN_TOKEN="$(openssl rand -hex 24)" -a multiwatch`
  and sign in from the panel. `HOST=0.0.0.0` is expected behind Fly; TLS is
  terminated at the edge and the app trusts `X-Forwarded-Proto` only to decide
  the cookie `Secure` flag and same-origin checks.
- **VPS + reverse proxy:** terminate TLS (Caddy/Nginx) and proxy to
  `127.0.0.1:8787`. The pool is manageable from the deployed site with no
  token; set `MULTIWATCH_ADMIN_TOKEN` to gate remote access, or use an SSH
  tunnel for local-only management. `/api/state` and the wall remain public.
- `GET /api/health` returns `{"ok":true,"backend":"file"}` (or `"upstash"`) and
  is used by both Docker and Fly checks. JSON API bodies are capped at 64 KB and
  must be `application/json`; unknown `/api/*` paths return JSON 404s.
- The container uses a named volume (`multiwatch-data`) for `/data`; back up
  `/data/state.json` and `/data/proxy-pool.json` to keep wall/pool state.
  `docker compose ... down` keeps the volume; add `-v` only to wipe it.
- Logs: `docker compose -f deploy/docker-compose.yml logs -f` (json-file driver
  capped at 3 × 10 MB in Compose). Chromium prints harmless DBus warnings in a
  container without a system bus.

- **Fly.io** — `fly.toml` deploys one always-on 2 GB Machine with a `/data`
  volume and a health check. Deploy from GitHub with the `Fly Deploy` Actions
  workflow after adding the `FLY_API_TOKEN` secret (it creates the Machine and
  volume preflight), or via Fly's native GitHub integration. Requires a card:
  the no-card trial stops Machines after 5 minutes, and the real cost is
  ≈ $13.6/month minus the $5 Free-plan allowance. See
  [deploy/fly.md](deploy/fly.md).
- **Altare.gg Docker Apps** — free plan gives one always-on app with 4 GiB RAM,
  125% CPU and 15 GiB disk (no app hibernation; phone link required until first
  purchase). The `Publish GHCR image` workflow pushes
  `ghcr.io/xyushman/multiwatch:latest`; create a Docker App with port `8787`,
  Data folder `/data`, `MW_VIDEO`, and `MW_BACKGROUND_SCREENS=1`. One worker
  fits Always Free; nine screens need Altare Max plus distinct proxies. See
  [deploy/altare-gg.md](deploy/altare-gg.md).
- **Lightning AI** — free CPU Studio, 16 GB RAM, no card, but it restarts every
  4 hours. `deploy/lightning/start-wall.sh` rebuilds or reloads the saved image
  and `deploy/lightning/on_start.sh` relaunches the wall on every Studio start.
  See [deploy/lightning.md](deploy/lightning.md).
- **Oracle Cloud Always Free** — the only permanent free VM that meets the bar.
  Signup-to-running guide, keep-it-free rules and the idle-reclamation guard:
  [deploy/oracle-free.md](deploy/oracle-free.md).

## Shared state (24/7)

Optional. Keeps the current wall on a server so it survives reboots and follows
you between machines. Only one small object is stored: source URL, screen
count, mirror mode, layout. No history, no accounts.

```bash
npm run build
npm run serve        # http://localhost:8787  (state backend: file)
```

`GET /api/state` returns the stored wall (or `{"empty":true}`), `PUT /api/state`
replaces it. `GET /api/health` reports which backend is active.

`server/index.js` is production-hardened for standalone/Docker use: signals
shut down cleanly (in-flight requests drain, bridges close, pool flushes),
unknown `/api/*` paths return JSON 404s, request bodies are size-limited, and
static files are served only from `dist` with security headers
(`X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`). The proxy pool
API accepts loopback and same-origin remote requests with no token required.
Setting `MULTIWATCH_ADMIN_TOKEN` gates non-loopback access behind that token
(HttpOnly SameSite=Strict session cookie or Bearer token) with same-origin
checks, JSON-only POST/PUT bodies (blocks cross-origin forms), and login rate
limiting. See [deploy/fly.md](deploy/fly.md) for Fly notes.

With `npm run dev` in another terminal, Vite proxies `/api` to port 8787, so the
app syncs while you develop. `vite preview` uses the same proxy rule by default.
If nothing is listening the app reports "offline" and behaves exactly as before.

### Deploying

**Vercel + Upstash** (primary target):

1. Create a Redis database at Upstash and copy its REST URL and token.
2. Import the repo into Vercel with root directory `multiwatch`.
3. Add `UPSTASH_REDIS_REST_URL` and `UPSTASH_REDIS_REST_TOKEN` as environment
   variables. Build is `npm run build`, output `dist` (already in `vercel.json`).

`api/state.js` is the serverless endpoint. Without those two variables it
returns a clear `503` instead of silently dropping writes.

**Railway** (same code, no third-party DB):

1. Create a service from the repo, root directory `multiwatch`.
2. Build `npm run build`, start `npm run serve`.
3. Attach a volume mounted at `/app/data` so the JSON store survives deploys.

The backend is chosen at runtime: Upstash when the env vars exist, otherwise the
file store (`MULTIWATCH_DATA_FILE` overrides the path).

**Security note:** the endpoint is public. Anyone who knows the URL can change
the wall. There is no secret to configure on purpose — a token shipped in a
static bundle is readable by every visitor, so it would be theatre. Put the
deployment behind Vercel password protection or Cloudflare Access if that
matters to you.

## Development

```bash
npm install
npm run dev      # Vite on :5173 (proxies /api to :8787)
npm run serve    # optional: local server + proxy bridge on :8787 / :8899
npm run wall:pool  # optional: launch browser through the pool bridge
```

Production build and preview:

```bash
npm run build
npx vite preview --port 4173 --host 127.0.0.1
npm run test:proxy   # self-contained proxy wire/pool/bridge test (no internet)
npm run test:screen  # per-screen proxy API test over a temporary local server
```

## Structure

- `src/stores/videos.js` - session state, screen count, mirror mode, share URLs
- `src/composables/useEmbedFactory.js` - URL parsing and embed URLs
- `src/composables/useKeepAwake.js` - wake lock + silent audio
- `src/composables/useResume.js` - keeps hidden players playing, without reloads
- `src/composables/useCloudSync.js` - adopts/pushes the shared wall state
- `src/composables/useRotation.js` - timed player refresh / gateway templates
- `src/composables/useLoopMode.js` - 24/7 end-of-video detection + proxy cycle + replay
- `src/composables/useBackgroundSync.js` - /api/playback polling, background wall adoption, live-position resume and replay-epoch remounts
- `src/composables/useWorkerReporter.js` - background worker page heartbeat (position/player state/loop phase)
- `src/composables/useProxyPool.js` - client for the local proxy pool API
- `src/composables/useScreenProxy.js` - `?screen=N` attach/change signaling + watch-time guard
- `src/components/LoopStatus.vue` - loop mode status pill and event log
- `src/components/BackgroundStatus.vue` - server background playback status pill/panel + stop
- `src/components/ScreenProxyStatus.vue` - per-screen proxy pill (screen windows only)
- `src/components/ProxyPoolModal.vue` - proxy pool settings (pool, WARP, Tor, harvest)
- `server/store.js` - state storage (Upstash REST or a JSON file)
- `server/index.js` - static server + `/api/state` + admin-gated `/api/proxies` + `/api/playback` + bridge
- `server/auth.js` - admin token, HttpOnly session cookies, CSRF origin checks, login rate limit
- `server/proxy-wire.js` - HTTP CONNECT / SOCKS5 / SOCKS4 / TLS chain + exit probe
- `server/proxy-pool.js` - pool state, verification, harvest, cycle, Tor race, per-screen bridges, background bridge prep
- `server/proxy-api.js` - `/api/proxies` handlers (guard enforced in `server/index.js`)
- `server/playback-api.js` - `/api/playback*` handlers (snapshot/config/report/replay)
- `server/background.js` - server-managed headless Chromium background workers, replay epoch, resume positions, persistence
- `api/state.js` - the same endpoint as a Vercel serverless function
- `scripts/start-multiwatch.ps1` - launcher: no throttling, no sleep, proxy, `-ProxyPool`, `-ScreenWindows`
- `scripts/test-proxy-pool.mjs` - self-contained pool test with local mock proxies
- `scripts/test-screen-api.mjs` - per-screen proxy API + guard test (temporary local server)
- `scripts/test-auth-api.mjs` - remote admin auth, CSRF, cookie and rate-limit test
- `scripts/test-background.mjs` - background manager unit test (fake browser/processes)
- `scripts/test-playback-api.mjs` - `/api/playback*` HTTP test (auth/CSRF/validation/persistence)
- `deploy/loop-url.mjs` - builds the loop-mode launch URL from a YouTube URL/ID
- `deploy/run-kiosk.sh` - legacy external headless/Xvfb Chromium launcher (not installed by the new loop installer)
- `deploy/vps-loop.sh` - VPS installer: Node/Chromium, build, env, systemd server unit
- `deploy/systemd/` - `multiwatch.service` (and legacy `multiwatch-kiosk.service`) templates
- `deploy/altare.md` - VPS runbook (sync, install, verify, operate, troubleshoot)
- `deploy/altare-gg.md` - Altare.gg Docker App runbook (GHCR image, console settings, 24/7 notes)
- `deploy/oracle-free.md` - Oracle Always Free: signup, shape, keep-it-free rules, idle guard
- `deploy/lightning.md` - Lightning AI Studio: Docker build/save/reload across 4-hour restarts
- `deploy/fly.md` - Fly.io costs, deploy, verify and caveats
- `deploy/free-host.md` - free-host recommendation and what does not fit
- `deploy/free-hosts-catalog.md` - every free host class, checked and ranked
- `deploy/docker-entrypoint.sh` - container entrypoint (volume ownership, drop to node, exec server)
- `deploy/docker-compose.yml` - Compose service with a named data volume
- `deploy/lightning/` - `on_start.sh` Studio hook and `start-wall.sh` image manager
- `Dockerfile` / `.dockerignore` / `fly.toml` - container image and Fly.io app config
- `src/components/ScreenSetup.vue` - first-run and custom screen count
- `src/components/AppSettings.vue` - always active, screens, mirror, rotation, loop mode, proxy pool
- `src/components/VideoGrid.vue` - grid and empty screen slots
