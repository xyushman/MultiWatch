// Proxy pool manager + local proxy bridge for Multiwatch.
//
// Runs inside the local Node server only (never on serverless):
//   * HTTP / HTTPS / SOCKS5 / SOCKS4 entries, pasted or auto-harvested from
//     Proxifly's free-proxy-list and verified by a real exit-IP probe;
//   * optional WARP chaining for custom entries (Cloudflare WARP :40000 is
//     the first hop, the custom proxy is the second);
//   * Tor stream isolation (SOCKS5 credentials as the isolation key) with a
//     4-circuit race for fresh exits;
//   * a localhost bridge (HTTP proxy protocol) that Chrome can point at so
//     authenticated proxies, WARP chains and Tor circuits actually work;
//   * auto-harvest when the pool is empty/exhausted and auto-switch when the
//     active entry fails or the wall rotates.

import net from 'node:net';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import {
  parseProxyText,
  proxyKey,
  openChain,
  probeThroughHops,
  socks5PortProbe,
} from './proxy-wire.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const POOL_FILE = process.env.MULTIWATCH_POOL_FILE || path.join(here, '..', 'data', 'proxy-pool.json');
const BRIDGE_HOST = '127.0.0.1';
const BRIDGE_PORT = toPort(process.env.MULTIWATCH_BRIDGE_PORT, 8899);
const WARP_PORT = toPort(process.env.MULTIWATCH_WARP_PORT, 40000);
const TOR_PORTS = (process.env.MULTIWATCH_TOR_PORTS || '9150,9050')
  .split(',')
  .map((part) => Number(part.trim()))
  .filter((port) => Number.isInteger(port) && port > 0 && port < 65536);
if (!TOR_PORTS.length) TOR_PORTS.push(9150, 9050);
// Test-only escape hatch: lets the harvest test use local mock proxies.
const ALLOW_PRIVATE_FREE = process.env.MULTIWATCH_ALLOW_PRIVATE_FREE === '1';
// Every verified proxy must complete a certificate-validated TLS handshake to
// this host through the proxy. Free proxies that intercept HTTPS (frequently
// Google/YouTube, to rewrite or inject pages) break every browser request with
// ERR_CERT_AUTHORITY_INVALID even though a plain exit-IP probe succeeds. Set
// MULTIWATCH_TLS_CHECK_HOST to another hostname, or empty to disable (not
// recommended: the kiosk Chromium then fails on MITM proxies).
const TLS_CHECK_HOST = process.env.MULTIWATCH_TLS_CHECK_HOST === undefined
  ? 'www.youtube.com'
  : String(process.env.MULTIWATCH_TLS_CHECK_HOST).trim();
const tlsCheck = TLS_CHECK_HOST ? { verifyTlsHost: TLS_CHECK_HOST } : {};

// Per-screen proxies: every screen index (0..MAX_SCREENS-1) is its own
// browser window with its own bridge port (SCREEN_BRIDGE_BASE + index) and
// its own pool entry, so screens do not share an exit IP. The port range is
// kept clear of the main bridge port (8899).
const MAX_SCREENS = 60;
const SCREEN_BRIDGE_BASE = (() => {
  const preferred = toPort(process.env.MULTIWATCH_SCREEN_BRIDGE_BASE, 8900);
  if (preferred === BRIDGE_PORT) return preferred + 1;
  if (preferred < BRIDGE_PORT && BRIDGE_PORT < preferred + MAX_SCREENS) return BRIDGE_PORT + 1;
  return preferred;
})();
// Don't let a reload loop or a rapid source flip cut a screen's tunnels more
// than once per this window. Same-video reloads never rotate at all. The env
// override exists so tests (and operators who want instant flips) can tune it.
const SCREEN_CHANGE_COOLDOWN_MS = (() => {
  const n = Number(process.env.MULTIWATCH_SCREEN_CHANGE_COOLDOWN_MS);
  if (Number.isFinite(n) && n >= 0 && n <= 600000) return Math.round(n);
  return 5000;
})();
const SCREEN_VIDEO_KEY_MAX = 200;

const AUTO_TTL_MS = 20 * 60 * 1000;
const AUTO_MAX_ENTRIES = 16;
const MAX_ENTRIES = 64;
const FAIL_THRESHOLD = 2;
const HARVEST_MIN_INTERVAL_MS = 2 * 60 * 1000;
const HARVEST_CACHE_MS = 10 * 60 * 1000;
const GEO_TTL_MS = 6 * 60 * 60 * 1000;
// Loop mode: after every video ends, verify this many fresh live proxies and
// switch egress to one with a different exit than the one that just played.
const CYCLE_RESULTS_DEFAULT = 15;
const CYCLE_MAX_RESULTS = 25;
const CYCLE_LIST_MAX_AGE_MS = 60 * 1000;
const CYCLE_DEADLINE_MS = 45 * 1000;
const CYCLE_TEST_TIMEOUT_MS = 5000;
const CYCLE_CANDIDATE_LIMIT = 90;
const CYCLE_CONCURRENCY = 12;
const PROXIFLY_ALL = process.env.MULTIWATCH_PROXIFLY_URL
  || 'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/all/data.json';
const MONOSANS_HTTP = process.env.MULTIWATCH_MONOSANS_HTTP_URL
  || 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt';
const MONOSANS_SOCKS5 = process.env.MULTIWATCH_MONOSANS_SOCKS5_URL
  || 'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt';

function toPort(raw, fallback) {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : fallback;
}

// ── State ──────────────────────────────────────────────────────────────────

function defaultState() {
  return {
    entries: [],
    settings: {
      activeId: null, // entry id | 'tor' | 'direct' | null (unset)
      autoHarvest: true,
      autoSwitch: true,
      warpForCustom: false,
    },
    tor: { port: null, circuits: [], lastRaceAt: null, lastRace: null },
    harvest: { lastAt: null, lastResult: null },
    // screen index (string) -> entry id | 'tor' | 'direct'. Missing = unassigned.
    screens: {},
    // screen index (string) -> { videoKey, lastChangeAt, lastRotateAt, lastReason, attachedAt }.
    // Used by POST /screen/:n/change so the same video never rotates twice.
    screenSignals: {},
    updatedAt: 0,
  };
}

let state = defaultState();
let loaded = false;
let loadingPromise = null;
let saveTimer = null;
let saveChain = Promise.resolve();

// Active tunnels per bridge scope ('shared' or 's<screenIndex>'). Cutting a
// scope's tunnels forces the browser to open fresh connections, so a rotated
// route is really used instead of a pooled keep-alive tunnel through the old
// exit. Only the affected window's connections are cut, never all screens.
const routeTunnels = new Map();

function tunnelScope(screenId) {
  return screenId === null || screenId === undefined ? 'shared' : `s${screenId}`;
}

function trackTunnel(scope, socket) {
  let set = routeTunnels.get(scope);
  if (!set) {
    set = new Set();
    routeTunnels.set(scope, set);
  }
  set.add(socket);
  socket.once('close', () => {
    const current = routeTunnels.get(scope);
    if (!current) return;
    current.delete(socket);
    if (!current.size) routeTunnels.delete(scope);
  });
}

function cutTunnels(scope) {
  const set = routeTunnels.get(scope);
  if (!set) return 0;
  const sockets = [...set];
  routeTunnels.delete(scope);
  for (const socket of sockets) {
    try { socket.destroy(); } catch { /* already closed */ }
  }
  return sockets.length;
}

/** Change the shared wall route and force its open tunnels to reconnect. */
function setActiveRoute(nextId) {
  const previous = state.settings.activeId;
  state.settings.activeId = nextId;
  if (previous !== nextId) cutTunnels('shared');
}

function sanitizeState(data) {
  const base = defaultState();
  if (!data || typeof data !== 'object') return base;

  const rawSettings = data.settings && typeof data.settings === 'object' ? data.settings : {};
  const settings = {
    activeId: typeof rawSettings.activeId === 'string' && rawSettings.activeId ? rawSettings.activeId : null,
    autoHarvest: rawSettings.autoHarvest !== false,
    autoSwitch: rawSettings.autoSwitch !== false,
    warpForCustom: Boolean(rawSettings.warpForCustom),
  };

  const entries = [];
  for (const e of Array.isArray(data.entries) ? data.entries : []) {
    if (!e || typeof e !== 'object') continue;
    if (typeof e.id !== 'string' || !e.id || typeof e.host !== 'string' || !e.host) continue;
    const protocol = ['http', 'https', 'socks5', 'socks4'].includes(e.protocol) ? e.protocol : 'http';
    const port = Number(e.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    entries.push({
      id: e.id,
      origin: e.origin === 'free' ? 'free' : 'custom',
      protocol,
      host: e.host,
      port,
      username: typeof e.username === 'string' ? e.username : null,
      password: typeof e.password === 'string' ? e.password : null,
      country: e.country || null,
      city: e.city || null,
      warp: Boolean(e.warp),
      status: ['ok', 'dead', 'untested'].includes(e.status) ? e.status : 'untested',
      latencyMs: Number.isFinite(e.latencyMs) ? e.latencyMs : null,
      exitIp: e.exitIp || null,
      exitCountry: e.exitCountry || null,
      exitCity: e.exitCity || null,
      error: e.error || null,
      checkedAt: e.checkedAt || null,
      addedAt: e.addedAt || Date.now(),
      failCount: Number(e.failCount) || 0,
    });
  }

  const rawTor = data.tor && typeof data.tor === 'object' ? data.tor : {};
  const tor = {
    port: Number(rawTor.port) || null,
    circuits: (Array.isArray(rawTor.circuits) ? rawTor.circuits : [])
      .filter((c) => c && typeof c.username === 'string' && typeof c.password === 'string' && c.exitIp)
      .map((c) => ({
        username: c.username,
        password: c.password,
        exitIp: c.exitIp,
        latencyMs: Number.isFinite(c.latencyMs) ? c.latencyMs : null,
        checkedAt: c.checkedAt || null,
      })),
    lastRaceAt: rawTor.lastRaceAt || null,
    lastRace: rawTor.lastRace && typeof rawTor.lastRace === 'object' ? rawTor.lastRace : null,
  };

  const rawHarvest = data.harvest && typeof data.harvest === 'object' ? data.harvest : {};
  const harvest = {
    lastAt: rawHarvest.lastAt || null,
    lastResult: rawHarvest.lastResult && typeof rawHarvest.lastResult === 'object' ? rawHarvest.lastResult : null,
  };

  const screens = {};
  const rawScreens = data.screens && typeof data.screens === 'object' ? data.screens : {};
  for (const [key, value] of Object.entries(rawScreens)) {
    const index = Number(key);
    if (!Number.isInteger(index) || index < 0 || index >= MAX_SCREENS) continue;
    if (typeof value === 'string' && value) screens[String(index)] = value;
  }

  const screenSignals = {};
  const rawSignals = data.screenSignals && typeof data.screenSignals === 'object' ? data.screenSignals : {};
  for (const [key, value] of Object.entries(rawSignals)) {
    const index = Number(key);
    if (!Number.isInteger(index) || index < 0 || index >= MAX_SCREENS) continue;
    if (!value || typeof value !== 'object') continue;
    const signal = {
      videoKey: typeof value.videoKey === 'string' && value.videoKey
        ? value.videoKey.slice(0, SCREEN_VIDEO_KEY_MAX)
        : null,
      lastChangeAt: Number.isFinite(value.lastChangeAt) ? value.lastChangeAt : null,
      lastRotateAt: Number.isFinite(value.lastRotateAt) ? value.lastRotateAt : null,
      lastReason: typeof value.lastReason === 'string' ? value.lastReason.slice(0, 64) : null,
      attachedAt: Number.isFinite(value.attachedAt) ? value.attachedAt : null,
    };
    if (signal.videoKey || signal.lastChangeAt || signal.attachedAt) {
      screenSignals[String(index)] = signal;
    }
  }

  return { entries, settings, tor, harvest, screens, screenSignals, updatedAt: data.updatedAt || 0 };
}

export async function initPool() {
  if (loaded) return;
  if (loadingPromise) return loadingPromise;
  loadingPromise = (async () => {
    try {
      const raw = await fs.readFile(POOL_FILE, 'utf8');
      state = sanitizeState(JSON.parse(raw));
    } catch {
      state = defaultState();
    }
    if (
      state.settings.activeId
      && state.settings.activeId !== 'direct'
      && state.settings.activeId !== 'tor'
      && !state.entries.some((e) => e.id === state.settings.activeId)
    ) {
      state.settings.activeId = null;
    }
    for (const [key, id] of Object.entries(state.screens)) {
      const valid = id === 'direct' || id === 'tor' || state.entries.some((e) => e.id === id);
      if (!valid) delete state.screens[key];
    }
    loaded = true;
    ensureActiveSelection();
    const untested = state.entries.filter((e) => e.status === 'untested' && e.origin === 'custom');
    if (untested.length) {
      setTimeout(() => { verifyEntries(untested).catch(() => {}); }, 250).unref?.();
    }
  })();
  try {
    await loadingPromise;
  } finally {
    loadingPromise = null;
  }
}

function saveSoon() {
  if (!loaded) return;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    persist().catch(() => {});
  }, 150);
  saveTimer.unref?.();
}

function persist() {
  const payload = JSON.parse(JSON.stringify({ ...state, updatedAt: Date.now() }));
  saveChain = saveChain
    .then(async () => {
      await fs.mkdir(path.dirname(POOL_FILE), { recursive: true });
      const temp = `${POOL_FILE}.${process.pid}.tmp`;
      await fs.writeFile(temp, JSON.stringify(payload, null, 2), 'utf8');
      await fs.rename(temp, POOL_FILE);
    })
    .catch((err) => {
      console.error(`[proxy-pool] save failed: ${err?.message || err}`);
    });
  return saveChain;
}

export async function flushPool() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  await persist();
}

// ── Small helpers ──────────────────────────────────────────────────────────

function newId(prefix = 'px') {
  return `${prefix}_${randomBytes(4).toString('hex')}`;
}

function describeError(err) {
  if (!err) return 'unknown error';
  const code = err.code ? String(err.code) : '';
  let message = String(err.message || err).replace(/\s+/g, ' ').trim();
  if (code && !message.includes(code)) message = `${code}: ${message}`;
  if (message.length > 150) message = `${message.slice(0, 147)}...`;
  return message || 'unknown error';
}

function protocolLabel(protocol) {
  if (protocol === 'socks5') return 'SOCKS5';
  if (protocol === 'socks4') return 'SOCKS4';
  if (protocol === 'https') return 'HTTPS';
  return 'HTTP';
}

function effectiveWarp(entry) {
  return entry.origin === 'custom' && Boolean(entry.warp);
}

function isFresh(entry) {
  if (entry.origin !== 'free') return true;
  return Boolean(entry.checkedAt) && Date.now() - entry.checkedAt < AUTO_TTL_MS;
}

function isUsable(entry) {
  if (!entry) return false;
  if (entry.status === 'dead') return false;
  if (entry.origin === 'free') return entry.status === 'ok' && isFresh(entry);
  return entry.status === 'ok' || entry.status === 'untested';
}

function scoreEntry(entry) {
  let score = 0;
  if (entry.status === 'ok') score += 100;
  else if (entry.status === 'untested') score += 20;
  if (entry.error) score -= 30;
  if (typeof entry.latencyMs === 'number') score -= Math.min(50, entry.latencyMs / 200);
  if (entry.origin === 'custom') score += 5;
  return score;
}

function entryKey(entry) {
  return `${entry.protocol}:${entry.host}:${entry.port}`;
}

function candidateKey(candidate) {
  return `${candidate.protocol}:${candidate.host}:${candidate.port}`;
}

function hopsForEntry(entry) {
  const hops = [];
  if (effectiveWarp(entry)) {
    hops.push({ protocol: 'socks5', host: '127.0.0.1', port: WARP_PORT, username: null, password: null });
  }
  hops.push({
    protocol: entry.protocol,
    host: entry.host,
    port: entry.port,
    username: entry.username ?? null,
    password: entry.password ?? null,
  });
  return hops;
}

function pickUsable(excludeId = null) {
  const candidates = state.entries.filter((e) => e.id !== excludeId && isUsable(e));
  candidates.sort((a, b) => scoreEntry(b) - scoreEntry(a));
  return candidates[0] || null;
}

function ensureActiveSelection() {
  const id = state.settings.activeId;
  if (id === 'direct' || id === 'tor') return;
  const current = id ? state.entries.find((e) => e.id === id) : null;
  if (current && isUsable(current)) return;
  const next = pickUsable();
  if (next) {
    setActiveRoute(next.id);
    saveSoon();
  } else if (id) {
    setActiveRoute(null);
    saveSoon();
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ── WARP / Tor detection + geo lookup ──────────────────────────────────────

let warpCache = { at: 0, available: false };
async function detectWarp(force = false) {
  if (!force && Date.now() - warpCache.at < 5000) return warpCache;
  let available = false;
  try {
    available = await socks5PortProbe(WARP_PORT, '127.0.0.1', 900);
  } catch {
    available = false;
  }
  warpCache = { at: Date.now(), available, port: WARP_PORT };
  return warpCache;
}

let torCache = { at: 0, available: false, port: null };
async function detectTor(force = false) {
  if (!force && Date.now() - torCache.at < 8000) return torCache;
  let available = false;
  let port = null;
  for (const candidate of TOR_PORTS) {
    try {
      if (await socks5PortProbe(candidate, '127.0.0.1', 700)) {
        available = true;
        port = candidate;
        break;
      }
    } catch { /* keep probing */ }
  }
  torCache = { at: Date.now(), available, port };
  if (available) state.tor.port = port;
  return torCache;
}

const geoCache = new Map();
async function lookupGeo(ip) {
  if (!ip) return { country: null, city: null };
  const cached = geoCache.get(ip);
  if (cached && Date.now() - cached.at < GEO_TTL_MS) return cached.geo;
  const geo = { country: null, city: null };
  try {
    const res = await fetchWithTimeout(`https://ipwho.is/${encodeURIComponent(ip)}`, {
      headers: { Accept: 'application/json' },
    }, 5000);
    if (res.ok) {
      const data = await res.json();
      if (data && data.success !== false) {
        geo.country = data.country_code || null;
        geo.city = data.city || null;
      }
    }
  } catch { /* geo is best-effort */ }
  geoCache.set(ip, { at: Date.now(), geo });
  return geo;
}

// ── Verification ───────────────────────────────────────────────────────────

const testingIds = new Set();

async function verifyEntry(entry, { timeoutMs = 9000 } = {}) {
  testingIds.add(entry.id);
  try {
    if (effectiveWarp(entry)) {
      const warp = await detectWarp(true);
      if (!warp.available) {
        const err = new Error(`Cloudflare WARP local proxy is not reachable on 127.0.0.1:${WARP_PORT}`);
        err.code = 'EWARP';
        throw err;
      }
    }
    const probe = await probeThroughHops(hopsForEntry(entry), { timeoutMs, ...tlsCheck });
    const geo = await lookupGeo(probe.exitIp);
    entry.status = 'ok';
    entry.latencyMs = probe.latencyMs;
    entry.exitIp = probe.exitIp;
    entry.exitCountry = geo.country || entry.exitCountry || null;
    entry.exitCity = geo.city || entry.exitCity || null;
    entry.error = null;
    entry.failCount = 0;
    entry.checkedAt = Date.now();
  } catch (err) {
    entry.status = 'dead';
    entry.error = describeError(err);
    entry.checkedAt = Date.now();
    entry.failCount = (entry.failCount || 0) + 1;
  } finally {
    testingIds.delete(entry.id);
    saveSoon();
  }
  return entry;
}

async function verifyEntries(entries, concurrency = 4) {
  const queue = [...entries];
  const worker = async () => {
    while (queue.length) {
      const entry = queue.shift();
      if (!entry || !state.entries.some((e) => e.id === entry.id)) continue;
      await verifyEntry(entry);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  ensureActiveSelection();
}

export async function testEntry(id) {
  await initPool();
  const entry = state.entries.find((e) => e.id === id);
  if (!entry) throw new Error('proxy not found');
  await verifyEntry(entry, { timeoutMs: 10000 });
  ensureActiveSelection();
  saveSoon();
  return getSnapshot();
}

// ── Custom entries ─────────────────────────────────────────────────────────

export async function addProxies(text, { origin = 'custom', wait = false } = {}) {
  await initPool();
  const { proxies, skipped } = parseProxyText(text, { defaultScheme: 'http' });
  const existing = new Set(state.entries.map(proxyKey));
  const added = [];
  const rejected = [...skipped];

  for (const proxy of proxies) {
    if (state.entries.length >= MAX_ENTRIES) {
      rejected.push({ value: `${proxy.host}:${proxy.port}`, reason: 'pool is full' });
      continue;
    }
    const key = proxyKey(proxy);
    if (existing.has(key)) {
      rejected.push({ value: `${proxy.host}:${proxy.port}`, reason: 'already in pool' });
      continue;
    }
    existing.add(key);
    const entry = {
      id: newId(),
      origin,
      protocol: proxy.protocol,
      host: proxy.host,
      port: proxy.port,
      username: proxy.username ?? null,
      password: proxy.password ?? null,
      country: null,
      city: null,
      warp: origin === 'custom' ? Boolean(state.settings.warpForCustom) : false,
      status: 'untested',
      latencyMs: null,
      exitIp: null,
      exitCountry: null,
      exitCity: null,
      error: null,
      checkedAt: null,
      addedAt: Date.now(),
      failCount: 0,
    };
    state.entries.push(entry);
    added.push(entry);
  }

  if (added.length) {
    saveSoon();
    if (wait) {
      await verifyEntries(added);
    } else {
      verifyEntries(added).catch(() => {});
    }
  }
  return { added: added.map((e) => e.id), skipped: rejected };
}

export async function removeEntry(id) {
  await initPool();
  const before = state.entries.length;
  state.entries = state.entries.filter((e) => e.id !== id);
  if (state.entries.length === before) return false;
  if (state.settings.activeId === id) setActiveRoute(null);
  // Screens that used this proxy move to a different usable one.
  for (const [key, assigned] of Object.entries(state.screens)) {
    if (assigned !== id) continue;
    const index = Number(key);
    const next = pickScreenEntry(index, { excludeIds: [id] });
    if (next) setScreenAssignment(index, next.id, 'removed');
    else delete state.screens[key];
  }
  ensureActiveSelection();
  saveSoon();
  return true;
}

// ── Free proxy harvesting ──────────────────────────────────────────────────

function isPrivateHost(host) {
  if (ALLOW_PRIVATE_FREE) return false;
  if (!net.isIPv4(host)) {
    if (net.isIPv6(host)) {
      const lower = host.toLowerCase();
      return lower === '::1' || lower === '::' || lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd');
    }
    return true; // the free list only contains literal IPs
  }
  const [a, b] = host.split('.').map(Number);
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

const failedCandidates = new Map();
async function fetchProxifly(source) {
  const res = await fetchWithTimeout(source.url, { headers: { Accept: 'application/json' } }, 20000);
  if (!res.ok) throw new Error(`curl ${source.name} failed (HTTP ${res.status})`);
  const raw = await res.json();
  if (!Array.isArray(raw)) throw new Error(`${source.name} response was not an array`);
  const list = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    if (item.anonymity && item.anonymity !== 'elite') continue; // transparent leaks the real IP
    const host = String(item.ip || '').trim();
    const port = Number(item.port);
    const proto = String(item.protocol || '').toLowerCase();
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (!['http', 'https', 'socks5', 'socks4'].includes(proto)) continue;
    if (isPrivateHost(host)) continue;
    list.push({
      host,
      port,
      listProtocol: proto,
      protocol: proto === 'https' ? 'http' : proto,
      supportsHttps: item.https === true || proto === 'https',
      score: Number(item.score) || 0,
      country: item.geolocation?.country || null,
      city: item.geolocation?.city && item.geolocation.city !== 'Unknown' ? item.geolocation.city : null,
    });
  }
  return list;
}

async function fetchPlainText(source) {
  const res = await fetchWithTimeout(source.url, { headers: { Accept: 'text/plain' } }, 20000);
  if (!res.ok) throw new Error(`curl ${source.name} failed (HTTP ${res.status})`);
  const text = await res.text();
  const list = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([^\s:]+):(\d{1,5})(?:\s|$)/.exec(line);
    if (!match) continue;
    const host = match[1];
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    if (isPrivateHost(host)) continue;
    list.push({
      host,
      port,
      listProtocol: source.protocol,
      protocol: source.protocol,
      supportsHttps: false,
      score: 0,
      country: null,
      city: null,
    });
  }
  return list;
}

let candidateCache = { at: 0, list: null, lastErrors: [], sourcesKey: '' };

async function loadFreeList({ force = false, includeProxifly = true, maxAgeMs = HARVEST_CACHE_MS } = {}) {
  const sourcesKey = includeProxifly ? 'all' : 'fast';
  if (
    !force
    && candidateCache.list
    && candidateCache.sourcesKey === sourcesKey
    && Date.now() - candidateCache.at < maxAgeMs
  ) {
    return candidateCache.list;
  }
  const sources = [
    { name: 'monosans-http', kind: 'text', protocol: 'http', url: MONOSANS_HTTP },
    { name: 'monosans-socks5', kind: 'text', protocol: 'socks5', url: MONOSANS_SOCKS5 },
  ];
  if (includeProxifly) {
    sources.push({ name: 'proxifly', kind: 'json', url: PROXIFLY_ALL });
  }

  const fetched = await Promise.allSettled(sources.map((source) => (
    source.kind === 'json' ? fetchProxifly(source) : fetchPlainText(source)
  )));

  const merged = [];
  const lastErrors = [];
  const dedupe = new Set();
  fetched.forEach((result, index) => {
    if (result.status === 'rejected') {
      lastErrors.push(`${sources[index].name}: ${describeError(result.reason)}`);
      return;
    }
    for (const candidate of result.value) {
      const key = `${candidate.protocol}:${candidate.host}:${candidate.port}`;
      if (dedupe.has(key)) continue;
      dedupe.add(key);
      merged.push(candidate);
    }
  });
  if (!merged.length) {
    throw new Error(lastErrors.length ? lastErrors.join('; ') : 'no free proxy sources returned candidates');
  }

  // Spread candidates across hosts (round-robin while preserving source
  // order) so one host exposing many ports does not dominate the test batch;
  // several ports on one host usually share a single exit IP.
  const spread = [];
  const byHost = new Map();
  for (const candidate of merged) {
    const bucket = byHost.get(candidate.host);
    if (bucket) bucket.push(candidate);
    else byHost.set(candidate.host, [candidate]);
  }
  const hostQueues = [...byHost.values()];
  for (let round = 0; spread.length < merged.length; round += 1) {
    let added = false;
    for (const queue of hostQueues) {
      if (round < queue.length) {
        spread.push(queue[round]);
        added = true;
      }
    }
    if (!added) break;
  }

  // Host-spread order still leads with the freshest live sources (Monosans),
  // then Proxifly as the slower fallback, instead of spending the test budget
  // on a random dead sample.
  candidateCache = { at: Date.now(), list: spread, lastErrors, sourcesKey };
  return spread;
}

async function getCandidates(max) {
  const list = await loadFreeList();
  const existing = new Set(state.entries.filter((e) => e.origin === 'free').map(entryKey));
  const now = Date.now();
  const perCountry = new Map();
  const picked = [];
  for (const candidate of list) {
    if (picked.length >= max) break;
    const key = candidateKey(candidate);
    if (existing.has(key)) continue;
    const failedAt = failedCandidates.get(key);
    if (failedAt && now - failedAt < 10 * 60 * 1000) continue;
    const country = candidate.country || null;
    if (country) {
      const count = perCountry.get(country) || 0;
      if (count >= 3) continue;
      perCountry.set(country, count + 1);
    }
    picked.push(candidate);
  }
  return picked;
}

async function testCandidate(candidate, timeoutMs) {
  const attempts = [{ protocol: candidate.protocol }];
  if (candidate.listProtocol === 'https' && candidate.protocol !== 'https') {
    attempts.push({ protocol: 'https' });
  }
  const each = attempts.length > 1 ? Math.max(4000, Math.floor(timeoutMs / attempts.length)) : timeoutMs;
  let lastError = null;
  for (const attempt of attempts) {
    try {
      const probe = await probeThroughHops([{
        protocol: attempt.protocol,
        host: candidate.host,
        port: candidate.port,
        username: null,
        password: null,
      }], { timeoutMs: each, ...tlsCheck });
      return { protocol: attempt.protocol, probe };
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('probe failed');
}

function pruneDeadFreeEntries() {
  const cutoff = Date.now() - 10 * 60 * 1000;
  state.entries = state.entries.filter((e) => !(e.origin === 'free' && e.status === 'dead' && (e.checkedAt || 0) < cutoff));
}

function pruneFreeEntries() {
  const free = state.entries.filter((e) => e.origin === 'free');
  if (free.length <= AUTO_MAX_ENTRIES) return;
  const ranked = [...free].sort((a, b) => scoreEntry(b) - scoreEntry(a) || (b.addedAt || 0) - (a.addedAt || 0));
  const keep = new Set(ranked.slice(0, AUTO_MAX_ENTRIES).map((e) => e.id));
  if (state.settings.activeId && state.settings.activeId !== 'tor' && state.settings.activeId !== 'direct') {
    keep.add(state.settings.activeId);
  }
  state.entries = state.entries.filter((e) => e.origin !== 'free' || keep.has(e.id));
}

function addHarvestedEntry(candidate, result, geo) {
  const key = `${result.protocol}:${candidate.host}:${candidate.port}`;
  if (state.entries.some((e) => e.origin === 'free' && entryKey(e) === key)) return null;
  if (state.entries.length >= MAX_ENTRIES) return null;
  const now = Date.now();
  const entry = {
    id: newId('free'),
    origin: 'free',
    protocol: result.protocol,
    host: candidate.host,
    port: candidate.port,
    username: null,
    password: null,
    country: candidate.country || null,
    city: candidate.city || null,
    warp: false,
    status: 'ok',
    latencyMs: result.probe.latencyMs,
    exitIp: result.probe.exitIp,
    exitCountry: geo?.country || null,
    exitCity: geo?.city || null,
    error: null,
    checkedAt: now,
    addedAt: now,
    failCount: 0,
  };
  state.entries.push(entry);
  pruneFreeEntries();
  return entry;
}

let harvestPromise = null;
let harvestProgress = null;

export function startHarvest(reason = 'manual', options = {}) {
  if (cyclePromise) {
    return Promise.resolve({
      reason,
      skipped: 'proxy switch in progress',
      tested: 0,
      verified: 0,
      added: 0,
      error: null,
    });
  }
  if (harvestPromise) return harvestPromise;
  harvestPromise = runHarvest(reason, options)
    .catch(() => {})
    .finally(() => {
      harvestPromise = null;
    });
  return harvestPromise;
}

export function harvestNow(reason = 'manual', options = {}) {
  return startHarvest(reason, options);
}

async function runHarvest(reason = 'manual', { limit = 5, maxCandidates = 36 } = {}) {
  await initPool();
  const progress = {
    running: true,
    reason,
    startedAt: Date.now(),
    tested: 0,
    total: 0,
    verified: 0,
    added: 0,
    remaining: 0,
    lastError: null,
  };
  harvestProgress = progress;
  state.harvest.lastAt = progress.startedAt;
  let result;

  try {
    const candidates = await getCandidates(maxCandidates);
    progress.total = candidates.length;
    progress.remaining = candidates.length;
    if (!candidates.length) throw new Error('no untried free proxies available in the source list');

    pruneDeadFreeEntries();
    const queue = [...candidates];
    const seenExits = new Set();
    const pendingDuplicates = [];
    let stop = false;

    const worker = async () => {
      while (!stop && queue.length) {
        const candidate = queue.shift();
        progress.remaining = queue.length;
        progress.tested += 1;
        try {
          const tested = await testCandidate(candidate, 8000);
          const exitIp = tested.probe.exitIp || null;
          if (exitIp && !seenExits.has(exitIp)) {
            const geo = await lookupGeo(exitIp);
            if (!stop && !seenExits.has(exitIp)) {
              seenExits.add(exitIp);
              const entry = addHarvestedEntry(candidate, tested, geo);
              if (entry) {
                progress.verified += 1;
                progress.added += 1;
              }
              if (progress.verified >= limit) stop = true;
              continue;
            }
          }
          // Prefer previously unseen exit IPs; keep same-exit verified
          // candidates as overflow in case unique exits run out.
          if (!stop && pendingDuplicates.length < 64) {
            pendingDuplicates.push({ candidate, tested });
          }
        } catch (err) {
          failedCandidates.set(candidateKey(candidate), Date.now());
          progress.lastError = describeError(err);
        }
        if (progress.verified >= limit) stop = true;
      }
    };

    await Promise.all(Array.from({ length: Math.min(6, candidates.length) }, worker));

    // Fill the remainder from verified same-exit candidates only when the
    // source list could not supply `limit` distinct exits.
    if (progress.verified < limit) {
      for (const item of pendingDuplicates) {
        if (progress.verified >= limit) break;
        try {
          const geo = await lookupGeo(item.tested.probe.exitIp);
          const entry = addHarvestedEntry(item.candidate, item.tested, geo);
          if (entry) {
            progress.verified += 1;
            progress.added += 1;
          }
        } catch { /* skip this candidate */ }
      }
    }

    progress.running = false;
    ensureActiveSelection();
    result = {
      reason,
      tested: progress.tested,
      verified: progress.verified,
      added: progress.added,
      remaining: progress.remaining,
      error: progress.verified ? null : (progress.lastError || 'no working free proxies found'),
      endedAt: Date.now(),
    };
  } catch (err) {
    progress.running = false;
    progress.error = describeError(err);
    result = {
      reason,
      tested: progress.tested,
      verified: 0,
      added: 0,
      error: progress.error,
      endedAt: Date.now(),
    };
  } finally {
    state.harvest.lastResult = result || { reason, error: 'harvest did not complete', endedAt: Date.now() };
    harvestProgress = null;
    saveSoon();
  }
  return result;
}

function maybeAutoHarvest(reason, { waitMs = 0 } = {}) {
  if (!state.settings.autoHarvest) return Promise.resolve(false);
  ensureActiveSelection();
  if (pickUsable()) return Promise.resolve(false); // pool still has healthy entries
  if (!harvestPromise) {
    const last = state.harvest.lastAt || 0;
    if (Date.now() - last < HARVEST_MIN_INTERVAL_MS) return Promise.resolve(false);
    state.harvest.lastAt = Date.now();
    saveSoon();
    startHarvest(reason);
  }
  if (!waitMs) return Promise.resolve(true);
  return waitHarvest(waitMs);
}

async function waitHarvest(ms) {
  if (!harvestPromise) return false;
  let timer = null;
  await Promise.race([
    harvestPromise.catch(() => {}),
    new Promise((resolve) => { timer = setTimeout(resolve, Math.max(1, ms)); }),
  ]);
  if (timer) clearTimeout(timer);
  return true;
}

// ── Loop-mode cycle: verify N live proxies and switch egress ───────────────
// Called by the browser loop after a video ends. It never touches custom
// entries; it replaces the auto-free entries with freshly verified ones and
// picks an active exit whose endpoint (and exit IP, when known) differs from
// the one that just played.

let cyclePromise = null;

function candidateLimitFor(count) {
  return Math.max(CYCLE_CANDIDATE_LIMIT, count * 6);
}

async function gatherCycleResults({ count, deadlineAt }) {
  // Prefer proxies that exit from distinct IPs: free lists often contain many
  // ports on the same host/exit, which would give several screens the same IP.
  // Same-exit verified proxies are kept as overflow and only used when the
  // source lists cannot fill `count` with distinct exits.
  const uniqueResults = [];
  const overflowResults = [];
  const seenExits = new Set();
  const tried = new Set();
  let tested = 0;
  let lastError = null;

  async function runList(list) {
    const now = Date.now();
    const queue = [];
    for (const candidate of list) {
      if (queue.length >= candidateLimitFor(count)) break;
      const key = candidateKey(candidate);
      if (tried.has(key)) continue;
      tried.add(key);
      const failedAt = failedCandidates.get(key);
      if (failedAt && now - failedAt < 10 * 60 * 1000) continue;
      queue.push(candidate);
    }
    if (!queue.length) return;

    let stop = false;
    const worker = async () => {
      while (!stop && queue.length && Date.now() < deadlineAt) {
        const candidate = queue.shift();
        tested += 1;
        try {
          const testedResult = await testCandidate(candidate, CYCLE_TEST_TIMEOUT_MS);
          if (stop) continue;
          const exitIp = testedResult.probe.exitIp || null;
          if (exitIp && !seenExits.has(exitIp)) {
            seenExits.add(exitIp);
            uniqueResults.push({ candidate, result: testedResult });
            if (uniqueResults.length >= count) stop = true;
          } else if (overflowResults.length < count * 4) {
            overflowResults.push({ candidate, result: testedResult });
          }
        } catch (err) {
          failedCandidates.set(candidateKey(candidate), Date.now());
          lastError = describeError(err);
        }
      }
    };

    await Promise.all(Array.from(
      { length: Math.min(CYCLE_CONCURRENCY, queue.length) },
      worker,
    ));
  }

  // Fast, live-leading lists first: Monosans HTTP + SOCKS5.
  try {
    const list = await loadFreeList({
      includeProxifly: false,
      maxAgeMs: CYCLE_LIST_MAX_AGE_MS,
    });
    await runList(list);
  } catch (err) {
    lastError = describeError(err);
  }

  // Fallback: add Proxifly's elite list if the fast lists could not fill the
  // batch with distinct exits (or their fetch failed).
  if (uniqueResults.length < count && Date.now() < deadlineAt) {
    try {
      const fallbackList = await loadFreeList({
        includeProxifly: true,
        maxAgeMs: CYCLE_LIST_MAX_AGE_MS,
      });
      await runList(fallbackList);
    } catch (err) {
      lastError = lastError || describeError(err);
    }
  }

  const chosen = uniqueResults.slice(0, count);
  if (chosen.length < count) {
    for (const item of overflowResults) {
      if (chosen.length >= count) break;
      chosen.push(item);
    }
  }

  const results = [];
  for (const item of chosen) {
    const geo = await lookupGeo(item.result.probe.exitIp);
    results.push({ candidate: item.candidate, result: item.result, geo });
  }
  const uniqueExits = new Set(
    results.map((r) => r.result?.probe?.exitIp).filter(Boolean),
  ).size;
  return { results, tested, lastError, uniqueExits };
}

function commitCycle(results, { assignActive = true } = {}) {
  const oldFree = state.entries.filter((e) => e.origin === 'free');
  const custom = state.entries.filter((e) => e.origin !== 'free');
  const now = Date.now();
  const makeFreshEntry = ({ candidate, result, geo }) => ({
    id: newId('free'),
    origin: 'free',
    protocol: result.protocol,
    host: candidate.host,
    port: candidate.port,
    username: null,
    password: null,
    country: candidate.country || null,
    city: candidate.city || null,
    warp: false,
    status: 'ok',
    latencyMs: result.probe.latencyMs,
    exitIp: result.probe.exitIp,
    exitCountry: geo?.country || null,
    exitCity: geo?.city || null,
    error: null,
    checkedAt: now,
    addedAt: now,
    failCount: 0,
  });

  if (!assignActive) {
    // Per-screen cycle: keep existing pool entries (other screens' proxies must
    // stay stable so only the ending screen rotates). Append the freshly
    // verified proxies and prune unassigned spares if the pool is near cap.
    const assignedIds = new Set(
      Object.values(state.screens).filter((id) => typeof id === 'string' && id !== 'direct' && id !== 'tor'),
    );
    const keptFree = oldFree.filter((e) => assignedIds.has(e.id));
    const spareOld = oldFree
      .filter((e) => !assignedIds.has(e.id) && isUsable(e))
      .sort((a, b) => scoreEntry(b) - scoreEntry(a));
    const room = MAX_ENTRIES - custom.length - keptFree.length;
    const freshResults = results.slice(0, Math.max(0, room));
    if (!freshResults.length) return null;
    const freshEntries = freshResults.map(makeFreshEntry);
    const spareRoom = Math.max(0, MAX_ENTRIES - custom.length - keptFree.length - freshEntries.length);
    const spare = spareOld.slice(0, spareRoom);
    state.entries = [...custom, ...keptFree, ...spare, ...freshEntries];
    saveSoon();
    return {
      previousId: state.settings.activeId,
      previousExitIp: null,
      verified: freshEntries.length,
      activeId: state.settings.activeId || null,
      activeTitle: '',
      exitIp: null,
      exitPlace: null,
      latencyMs: null,
      replaced: 0,
      freshIds: freshEntries.map((e) => e.id),
    };
  }

  // Never evict custom entries: if the pool is near the entry cap, cycle as
  // many fresh verified proxies as fit and leave the custom set untouched.
  const room = MAX_ENTRIES - custom.length;
  const freshResults = results.slice(0, Math.max(0, room));
  if (!freshResults.length) return null;

  const previousId = state.settings.activeId;
  const previousEntry = state.entries.find((e) => e.id === previousId) || null;
  const previousKey = previousEntry ? entryKey(previousEntry) : null;
  const previousExitIp = previousEntry?.exitIp || null;
  const freshEntries = freshResults.map(makeFreshEntry);

  // Prefer the fastest new route that is not the endpoint or exit we just used.
  const ordered = [...freshEntries].sort((a, b) => (
    (a.latencyMs ?? Infinity) - (b.latencyMs ?? Infinity)
  ));
  let chosen = ordered.find((e) => e.exitIp !== previousExitIp && entryKey(e) !== previousKey);
  if (!chosen) chosen = ordered.find((e) => entryKey(e) !== previousKey);
  if (!chosen) chosen = ordered[0];

  const replacedIds = new Set(oldFree.map((e) => e.id));
  state.entries = [...custom, ...freshEntries];
  if (assignActive) setActiveRoute(chosen.id);
  // Screens that pointed at a replaced free proxy get a new one, never a dud.
  if (replacedIds.size) remapScreensAfterReplace(replacedIds);
  saveSoon();

  const activeNow = state.settings.activeId
    ? state.entries.find((e) => e.id === state.settings.activeId) || null
    : null;
  return {
    previousId,
    previousExitIp,
    verified: freshEntries.length,
    activeId: state.settings.activeId || null,
    activeTitle: activeNow
      ? `${activeNow.origin === 'free' ? 'Free' : 'Custom'} ${protocolLabel(activeNow.protocol)}`
      : (state.settings.activeId ? String(state.settings.activeId) : 'Direct (no proxy)'),
    exitIp: activeNow?.exitIp || null,
    exitPlace: activeNow?.exitCity || activeNow?.exitCountry || null,
    latencyMs: activeNow?.latencyMs || null,
    replaced: replacedIds.size,
    chosenId: chosen.id,
    chosenExitIp: chosen.exitIp || null,
    chosenPlace: chosen.exitCity || chosen.exitCountry || null,
    freshIds: freshEntries.map((e) => e.id),
  };
}

async function runCycle({ count = CYCLE_RESULTS_DEFAULT } = {}, commitOptions = {}) {
  await initPool();
  const wanted = Math.max(1, Math.min(CYCLE_MAX_RESULTS, Math.round(Number(count) || CYCLE_RESULTS_DEFAULT)));
  const startedAt = Date.now();
  const deadlineAt = startedAt + CYCLE_DEADLINE_MS;
  const progress = {
    running: true,
    count: wanted,
    tested: 0,
    verified: 0,
  };

  try {
    const { results, tested, lastError, uniqueExits } = await gatherCycleResults({ count: wanted, deadlineAt });
    progress.tested = tested;
    progress.verified = results.length;

    if (!results.length) {
      return {
        ok: false,
        requested: wanted,
        verified: 0,
        uniqueExits: 0,
        tested,
        elapsedMs: Date.now() - startedAt,
        error: lastError || 'no working free proxies verified',
      };
    }

    const committed = commitCycle(results, commitOptions);
    if (!committed) {
      return {
        ok: false,
        requested: wanted,
        verified: 0,
        uniqueExits: 0,
        tested,
        elapsedMs: Date.now() - startedAt,
        error: 'pool is full of custom proxies; cycle needs room for verified free entries',
      };
    }

    return {
      ok: true,
      requested: wanted,
      verified: results.length,
      uniqueExits: uniqueExits ?? null,
      tested,
      elapsedMs: Date.now() - startedAt,
      error: null,
      ...committed,
    };
  } catch (err) {
    return {
      ok: false,
      requested: wanted,
      verified: 0,
      uniqueExits: 0,
      tested: progress.tested,
      elapsedMs: Date.now() - startedAt,
      error: describeError(err),
    };
  } finally {
    progress.running = false;
  }
}

function runSharedCycle(options, commitOptions) {
  if (cyclePromise) return cyclePromise;
  cyclePromise = (async () => {
    if (harvestPromise) await harvestPromise.catch(() => {});
    return runCycle(options, commitOptions);
  })().finally(() => {
    cyclePromise = null;
  });
  return cyclePromise;
}

export async function cycleProxies(options = {}) {
  const result = await runSharedCycle(options, { assignActive: true });
  if (result?.ok) return result;

  // Free-list verification can fail while the pool already holds usable custom
  // (or still-fresh) proxies. A 24/7 end-of-video cycle must still move the
  // shared route to a different proxy rather than stall forever.
  const beforeId = state.settings.activeId;
  if (beforeId === 'direct' || beforeId === 'tor') return result;
  const beforeEntry = state.entries.find((e) => e.id === beforeId) || null;
  const usable = state.entries.filter(isUsable);
  if (!usable.some((e) => e.id !== beforeId)) return result;

  const snap = await rotateEgress('cycle-fallback');
  const activeId = state.settings.activeId;
  if (!activeId || activeId === beforeId || !snap) return result;
  const entry = state.entries.find((e) => e.id === activeId) || null;
  if (!entry) return result;
  const previousExitIp = beforeEntry?.exitIp || null;
  return {
    ...result,
    ok: true,
    verified: 0,
    activeId: entry.id,
    activeTitle: `${entry.origin === 'free' ? 'Free' : 'Custom'} ${protocolLabel(entry.protocol)}`,
    active: describeActive(),
    exitIp: entry.exitIp || null,
    exitPlace: entry.exitCity || entry.exitCountry || null,
    previousExitIp,
    exitChanged: Boolean(entry.exitIp && entry.exitIp !== previousExitIp),
    fallback: 'existing-pool',
    error: null,
  };
}

/**
 * Per-screen cycle: refresh the verified free proxies without moving the
 * shared (wall) active route, then move one screen to a fresh proxy whose
 * exit differs from the one that screen was using. Used when a screen's video
 * changes (or on demand), so only that window gets a new exit IP.
 *
 * At most one cycle runs at a time; concurrent calls share the in-flight run.
 */
export async function cycleScreenEgress(index, { count = CYCLE_RESULTS_DEFAULT } = {}) {
  const screen = normalizeScreenIndex(index);
  if (screen === null) throw new Error(`screen index must be 0..${MAX_SCREENS - 1}`);
  await initPool();
  return runScreenOp(screen, () => doCycleScreenEgress(screen, count));
}

async function doCycleScreenEgress(screen, count = CYCLE_RESULTS_DEFAULT) {
  const before = screenAssignmentInfo(screen);
  const excludeExitIp = before.entry?.exitIp || null;
  const cycle = await runSharedCycle({ count }, { assignActive: false });
  const fresh = Boolean(cycle && cycle.ok && cycle.verified > 0);
  const elapsedBefore = Date.now();
  // Fresh proxies (if any) were committed above; rotate over what is usable.
  // The pick/assign step is locked so concurrent screen ends cannot both
  // read the same "other screens" set and land on the same exit.
  const picked = await withScreenAllocLock(() => {
    const freshIds = Array.isArray(cycle?.freshIds) ? cycle.freshIds : [];
    if (fresh && freshIds.length) {
      // Pick from the freshly verified batch, preferring a different exit IP
      // from the one this screen just used. Other screens' entries were kept
      // in the pool by commitCycle so they are untouched by this rotation.
      const next = pickScreenEntry(screen, {
        excludeIds: [before.id],
        excludeExitIp,
        onlyIds: freshIds,
      });
      if (next) {
        setScreenAssignment(screen, next.id, 'video-change');
        return {
          screen: screen + 1,
          changed: next.id !== before.id,
          exitChanged: (next.exitIp || null) !== excludeExitIp,
          reason: 'video-change',
          from: { id: before.id ?? null, exitIp: excludeExitIp },
          to: {
            id: next.id,
            exitIp: next.exitIp || null,
            exitPlace: next.exitCity || next.exitCountry || null,
          },
          entry: next,
          entryCard: entryCard(next),
        };
      }
    }
    // Fresh verification yielded nothing usable with a different exit (or no
    // fresh batch at all): rotate over whatever usable entries remain.
    return rotateScreen(screen, {
      reason: fresh ? 'video-change-partial' : 'video-change',
      excludeExitIp,
    });
  });
  const pickedEntry = picked?.entry || null;
  // A cycle is only successful when this screen really moved to a usable proxy
  // (fresh if verification succeeded, otherwise an existing pool entry). A
  // pinned direct/Tor route or an empty/single-entry pool stays failed so the
  // loop retries instead of remounting the same route forever.
  const rotated = Boolean(pickedEntry && picked?.changed && picked?.reason !== 'fixed-route');
  const freshUsed = Boolean(fresh && rotated);
  const activeTitle = pickedEntry
    ? `Screen ${screen + 1}: ${pickedEntry.origin === 'free' ? 'Free' : 'Custom'} ${protocolLabel(pickedEntry.protocol)}`
    : (picked?.reason === 'fixed-route'
      ? `Screen ${screen + 1}: ${before.id === 'tor' ? 'Tor' : 'Direct'}`
      : 'Direct (no proxy)');
  const failure = !rotated
    ? (picked?.reason === 'fixed-route'
      ? `Screen ${screen + 1} is pinned to ${before.id === 'tor' ? 'Tor' : 'Direct'}; choose a pool proxy to rotate it.`
      : picked?.reason === 'no-alternative'
        ? 'No alternative usable proxy in the pool.'
        : (cycle?.error || 'No working proxy available.'))
    : null;
  return {
    ...(cycle || { ok: false }),
    ok: rotated,
    requested: cycle?.requested ?? count,
    verified: freshUsed ? (Number(cycle?.verified) || 0) : 0,
    uniqueExits: freshUsed ? (cycle?.uniqueExits ?? null) : null,
    tested: cycle?.tested ?? 0,
    elapsedMs: Math.max(Number(cycle?.elapsedMs) || 0, Date.now() - elapsedBefore),
    error: failure,
    fallback: rotated && !freshUsed ? 'existing-pool' : null,
    rotated,
    // Per-screen callers read these as "the route this screen now uses".
    activeId: pickedEntry?.id || before.id || null,
    activeTitle,
    exitIp: pickedEntry?.exitIp || null,
    exitPlace: pickedEntry?.exitCity || pickedEntry?.exitCountry || null,
    latencyMs: pickedEntry?.latencyMs ?? null,
    previousExitIp: excludeExitIp,
    exitChanged: Boolean(pickedEntry && pickedEntry.exitIp && pickedEntry.exitIp !== excludeExitIp),
    screen: screen + 1,
    screenActive: picked,
    screens: screensSummary(),
  };
}

// ── Tor stream-isolated circuits ───────────────────────────────────────────

let torRacePromise = null;

export function raceTorCircuits({ count = 4, timeoutMs = 25000 } = {}) {
  if (torRacePromise) return torRacePromise;
  torRacePromise = runTorRace(count, timeoutMs).finally(() => {
    torRacePromise = null;
  });
  return torRacePromise;
}

async function runTorRace(count, timeoutMs) {
  await initPool();
  const tor = await detectTor(true);
  if (!tor.available) {
    const err = new Error(`Tor SOCKS5 is not listening on 127.0.0.1:${TOR_PORTS.join(' or ')}`);
    err.code = 'ETOR';
    throw err;
  }
  state.tor.port = tor.port;
  const startedAt = Date.now();

  const tasks = [];
  for (let i = 0; i < count; i++) {
    const username = `mw-${randomBytes(6).toString('hex')}`;
    const password = randomBytes(8).toString('hex');
    const hop = { protocol: 'socks5', host: '127.0.0.1', port: tor.port, username, password };
    tasks.push((async () => {
      try {
        const probe = await probeThroughHops([hop], { timeoutMs, ...tlsCheck });
        return { ok: true, username, password, exitIp: probe.exitIp, latencyMs: probe.latencyMs, checkedAt: Date.now() };
      } catch (err) {
        return { ok: false, username, password, error: describeError(err) };
      }
    })());
  }

  const settled = await Promise.all(tasks);
  const circuits = settled
    .filter((r) => r.ok)
    .map((r) => ({ username: r.username, password: r.password, exitIp: r.exitIp, latencyMs: r.latencyMs, checkedAt: r.checkedAt }))
    .sort((a, b) => (a.latencyMs || 0) - (b.latencyMs || 0));

  state.tor.circuits = circuits;
  state.tor.lastRaceAt = Date.now();
  state.tor.lastRace = {
    at: state.tor.lastRaceAt,
    elapsedMs: Date.now() - startedAt,
    requested: count,
    ok: circuits.length,
    results: settled.map((r, i) => (r.ok
      ? { index: i + 1, ok: true, exitIp: r.exitIp, latencyMs: r.latencyMs }
      : { index: i + 1, ok: false, error: r.error })),
  };
  saveSoon();
  return state.tor.lastRace;
}

// ── Selection / rotation / settings ────────────────────────────────────────

export async function selectEgress(id) {
  await initPool();
  if (id === 'tor') {
    const tor = await detectTor(true);
    if (!tor.available) {
      throw new Error(`Tor SOCKS5 is not listening on 127.0.0.1:${TOR_PORTS.join(' or ')}`);
    }
    setActiveRoute('tor');
    saveSoon();
    if (!state.tor.circuits.length && !torRacePromise) {
      raceTorCircuits().catch(() => {});
    }
    return getSnapshot();
  }
  if (id === 'direct' || id === null || id === '') {
    setActiveRoute('direct');
    saveSoon();
    return getSnapshot();
  }
  const entry = state.entries.find((e) => e.id === id);
  if (!entry) throw new Error('proxy not found');
  setActiveRoute(entry.id);
  saveSoon();
  return getSnapshot();
}

export async function rotateEgress(reason = 'manual') {
  await initPool();
  const id = state.settings.activeId;
  if (id === 'direct') return getSnapshot();

  if (id === 'tor') {
    const tor = await detectTor();
    if (tor.available && !torRacePromise) raceTorCircuits().catch(() => {});
    return getSnapshot();
  }

  const usable = state.entries.filter(isUsable);
  if (!usable.length) {
    if (state.settings.autoHarvest) maybeAutoHarvest('exhausted');
    if (id !== 'direct') {
      setActiveRoute(null);
      saveSoon();
    }
    return getSnapshot();
  }

  const index = usable.findIndex((e) => e.id === id);
  const next = usable[(index + 1 + usable.length) % usable.length];
  setActiveRoute(next.id);
  saveSoon();
  return getSnapshot();
}

export async function updateSettings(patch = {}) {
  await initPool();
  let changed = false;

  if (typeof patch.autoHarvest === 'boolean' && patch.autoHarvest !== state.settings.autoHarvest) {
    state.settings.autoHarvest = patch.autoHarvest;
    changed = true;
  }
  if (typeof patch.autoSwitch === 'boolean' && patch.autoSwitch !== state.settings.autoSwitch) {
    state.settings.autoSwitch = patch.autoSwitch;
    changed = true;
  }
  if (typeof patch.warpForCustom === 'boolean' && patch.warpForCustom !== state.settings.warpForCustom) {
    state.settings.warpForCustom = patch.warpForCustom;
    changed = true;
    const toRetest = [];
    for (const entry of state.entries) {
      if (entry.origin !== 'custom') continue;
      entry.warp = patch.warpForCustom;
      entry.status = 'untested';
      entry.error = null;
      entry.failCount = 0;
      toRetest.push(entry);
    }
    if (toRetest.length) verifyEntries(toRetest).catch(() => {});
  }

  if (changed) saveSoon();
  if (state.settings.autoHarvest && !pickUsable()) maybeAutoHarvest('setting');
  return getSnapshot();
}

// ── Per-screen proxies ─────────────────────────────────────────────────────
// Each screen index (0..MAX_SCREENS-1) owns one pool entry and one dedicated
// bridge port. The browser window for that screen is launched with
// `--proxy-server=http://127.0.0.1:<base+index>`, so its YouTube traffic exits
// through that entry only. Rotating a screen's entry never touches the shared
// wall route (settings.activeId) or another screen's entry.

// `screenLog` is a small ring of assignment changes for the proxy panel.
let screenLog = [];

function normalizeScreenIndex(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n >= MAX_SCREENS) return null;
  return n;
}

function screenBridgePort(index) {
  return SCREEN_BRIDGE_BASE + index;
}

/** Public bridge port for a 0-based screen index (SHARED with background.js). */
export function getScreenBridgePort(index) {
  return screenBridgePort(index);
}

/**
 * Start a screen's private bridge now. Background Chromium workers are
 * launched with --proxy-server pointing at this port, so it must be
 * listening before the browser opens its first page; otherwise Chromium
 * shows ERR_PROXY_CONNECTION_FAILED and the worker page never runs.
 */
export async function startScreenBridge(index) {
  const screen = normalizeScreenIndex(index);
  if (screen === null) throw new Error(`screen index must be 0..${MAX_SCREENS - 1}`);
  await initPool();
  const status = await ensureScreenBridge(screen);
  if (!status.running) {
    throw new Error(status.error || `screen ${screen + 1} proxy bridge failed to start on port ${status.port}`);
  }
  return status;
}

function screenEntryCandidates(excludeIds = [], onlyIds = null) {
  const skip = new Set(excludeIds.filter(Boolean));
  const allow = Array.isArray(onlyIds) && onlyIds.length ? new Set(onlyIds) : null;
  return state.entries
    .filter((e) => !skip.has(e.id) && isUsable(e) && (!allow || allow.has(e.id)))
    .sort((a, b) => scoreEntry(b) - scoreEntry(a));
}

/**
 * Choose the best usable entry for a screen, preferring one no other screen
 * uses. Within the same tier, spread exits (skip the screen's own last exit)
 * and then walk the ranked list by `cursor` so repeated rotations move on.
 */
function pickScreenEntry(index, { excludeIds = [], excludeExitIp = null, onlyIds = null } = {}) {
  const candidates = screenEntryCandidates(excludeIds, onlyIds);
  if (!candidates.length) return null;
  const usedByOthers = new Set();
  const exitsByOthers = new Set();
  for (const [key, id] of Object.entries(state.screens)) {
    if (Number(key) === index || typeof id !== 'string' || id === 'direct' || id === 'tor') continue;
    usedByOthers.add(id);
    const entry = state.entries.find((e) => e.id === id);
    if (entry?.exitIp) exitsByOthers.add(entry.exitIp);
  }
  const notExcludedExit = (e) => !excludeExitIp || e.exitIp !== excludeExitIp;
  const unused = candidates.filter((e) => !usedByOthers.has(e.id));
  const freshExits = candidates.filter((e) => !exitsByOthers.has(e.exitIp));
  const slices = [
    // Distinct proxy AND distinct exit IP from every other screen.
    unused.filter((e) => !exitsByOthers.has(e.exitIp) && notExcludedExit(e)),
    unused.filter((e) => !exitsByOthers.has(e.exitIp)),
    unused.filter((e) => notExcludedExit(e)),
    // Never share a proxy entry between screens while an unused one exists.
    unused,
    // Only when the pool has fewer entries than screens: still avoid a shared
    // exit IP if possible.
    freshExits.filter((e) => notExcludedExit(e)),
    freshExits,
    candidates.filter((e) => notExcludedExit(e)),
    candidates,
  ];
  const pool = slices.find((t) => t.length) || candidates;
  return pool[Math.abs(index) % pool.length];
}

function setScreenAssignment(index, id, reason = null) {
  const key = String(index);
  const previous = state.screens[key] ?? null;
  if (!id || id === 'direct') {
    // 'direct' is an explicit assignment; null deletes.
    if (id === 'direct') state.screens[key] = 'direct';
    else delete state.screens[key];
  } else {
    state.screens[key] = id;
  }
  const current = state.screens[key] ?? null;
  if (current !== previous) {
    // The route changed: drop this screen's old tunnels so the next request
    // opens a fresh connection through the new proxy.
    cutTunnels(`s${index}`);
  }
  if (reason) {
    screenLog.push({
      at: Date.now(),
      screen: index + 1,
      from: previous,
      to: current,
      reason,
    });
    if (screenLog.length > 40) screenLog.splice(0, screenLog.length - 40);
  }
  saveSoon();
}

function screenAssignmentCard(info) {
  return {
    screen: info.screen,
    index: info.index,
    bridgePort: info.bridgePort,
    bridgeRunning: info.bridgeRunning,
    kind: info.kind,
    id: info.id,
    exitIp: info.entry?.exitIp || null,
    exitPlace: info.entry ? (info.entry.exitCity || info.entry.exitCountry || null) : null,
    entry: info.entry ? entryCard(info.entry) : null,
  };
}

function screenAssignmentInfo(index) {
  const key = String(index);
  const id = state.screens[key] ?? null;
  let entry = null;
  let kind = 'unassigned';
  if (id === 'direct') kind = 'direct';
  else if (id === 'tor') kind = 'tor';
  else if (id) {
    entry = state.entries.find((e) => e.id === id) || null;
    kind = entry ? 'entry' : 'missing';
  }
  return {
    screen: index + 1,
    index,
    bridgePort: screenBridgePort(index),
    bridgeRunning: screenBridgeRunning(index),
    id,
    kind,
    entry,
  };
}

function screenSignalCard(index) {
  const signal = state.screenSignals[String(index)];
  if (!signal) {
    return { videoKey: null, lastChangeAt: null, lastRotateAt: null, lastReason: null, attachedAt: null };
  }
  return {
    videoKey: signal.videoKey ?? null,
    lastChangeAt: signal.lastChangeAt ?? null,
    lastRotateAt: signal.lastRotateAt ?? null,
    lastReason: signal.lastReason ?? null,
    attachedAt: signal.attachedAt ?? null,
  };
}

function screenSignalFor(index) {
  const key = String(index);
  let signal = state.screenSignals[key];
  if (!signal) {
    signal = {
      videoKey: null,
      lastChangeAt: null,
      lastRotateAt: null,
      lastReason: null,
      attachedAt: null,
    };
    state.screenSignals[key] = signal;
  }
  return signal;
}

function normalizeVideoKey(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, SCREEN_VIDEO_KEY_MAX);
}

function screensSummary() {
  const list = [];
  let assigned = 0;
  for (let i = 0; i < MAX_SCREENS; i++) {
    const info = screenAssignmentInfo(i);
    if (info.kind === 'entry' || info.kind === 'direct' || info.kind === 'tor') assigned += 1;
    const card = screenAssignmentCard(info);
    card.signal = screenSignalCard(i);
    list.push(card);
  }
  return { assigned, used: withEntriesAssigned(), list };
}

function withEntriesAssigned() {
  const set = new Set();
  for (const id of Object.values(state.screens)) {
    if (typeof id === 'string' && id !== 'direct' && id !== 'tor') set.add(id);
  }
  return set.size;
}

function sameExit(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.exitIp && b.exitIp) return a.exitIp === b.exitIp;
  return entryKey(a) === entryKey(b);
}

function screenNeedsRotation(index, excludeExitIp = null) {
  const info = screenAssignmentInfo(index);
  if (info.kind === 'unassigned' || info.kind === 'missing') return true;
  if (['direct', 'tor'].includes(info.id)) return false;
  if (!info.entry || !isUsable(info.entry)) return true;
  if (excludeExitIp && info.entry.exitIp && info.entry.exitIp === excludeExitIp) return true;
  return false;
}

/** Move one screen to a different usable proxy. Never touches other screens. */
function rotateScreen(index, { reason = 'manual', excludeExitIp = null, excludeIds = [], onlyIds = null } = {}) {
  const before = screenAssignmentInfo(index);
  const beforeExit = before.entry?.exitIp || null;
  if (before.kind === 'direct' || before.kind === 'tor') {
    // Explicit non-pool routes stay put unless asked to move off them.
    return {
      screen: index + 1, changed: false, reason: 'fixed-route',
      from: { id: before.id, exitIp: null }, to: { id: before.id, exitIp: null },
      entry: null, pinned: before.id,
    };
  }
  // Prefer an entry whose endpoint and exit differ from the current one.
  const exclude = [...excludeIds, before.id].filter(Boolean);
  let next = null;
  let skipExit = excludeExitIp ?? beforeExit;
  if (skipExit) {
    next = pickScreenEntry(index, { excludeIds: exclude, excludeExitIp: skipExit, onlyIds });
  }
  if (!next) next = pickScreenEntry(index, { excludeIds: exclude, onlyIds });
  if (!next) {
    // Only the current entry is usable: keep it rather than going direct.
    if (before.entry && isUsable(before.entry)) {
      return {
        screen: index + 1, changed: false, reason: 'no-alternative',
        from: { id: before.id, exitIp: beforeExit }, to: { id: before.id, exitIp: beforeExit },
        entry: before.entry,
      };
    }
    setScreenAssignment(index, null, reason);
    return {
      screen: index + 1, changed: true, reason,
      from: { id: before.id, exitIp: beforeExit }, to: { id: null, exitIp: null }, entry: null,
    };
  }
  setScreenAssignment(index, next.id, reason);
  return {
    screen: index + 1,
    changed: next.id !== before.id,
    exitChanged: (next.exitIp || null) !== (beforeExit || null),
    reason,
    from: { id: before.id, exitIp: beforeExit },
    to: { id: next.id, exitIp: next.exitIp || null, exitPlace: next.exitCity || next.exitCountry || null },
    entry: next,
    entryCard: entryCard(next),
  };
}

function remapScreensAfterReplace(replacedIds) {
  let changed = 0;
  for (let i = 0; i < MAX_SCREENS; i++) {
    const id = state.screens[String(i)];
    if (!id || !replacedIds.has(id)) continue;
    // Replaced entries are already gone from state.entries; pick from the
    // fresh set, preferring an entry no other screen uses.
    const next = pickScreenEntry(i);
    if (next) setScreenAssignment(i, next.id, 'cycle-replaced');
    else setScreenAssignment(i, null, 'cycle-replaced');
    changed += 1;
  }
  return changed;
}

/**
 * Called by a screen window's manual rotate button. Always moves the screen
 * to another usable pool entry (unless it is pinned to direct/Tor).
 */
export async function rotateScreenEgress(index, { reason = 'video-change', excludeExitIp = null } = {}) {
  const screen = normalizeScreenIndex(index);
  if (screen === null) throw new Error(`screen index must be 0..${MAX_SCREENS - 1}`);
  await initPool();
  return runScreenOp(screen, async () => {
    const picked = await withScreenAllocLock(() => rotateScreen(screen, { reason, excludeExitIp }));
    return {
      screen: screen + 1,
      skipped: picked.reason === 'fixed-route',
      ...picked,
      assignment: screenAssignmentCard(screenAssignmentInfo(screen)),
      screens: screensSummary(),
    };
  });
}

// One serialized queue per screen: a window and the API can race, and the
// same-video check must see the previous change's result before deciding.
const screenOpChains = new Map();

function runScreenOp(index, task) {
  const key = String(index);
  const previous = screenOpChains.get(key) || Promise.resolve();
  const run = previous.catch(() => {}).then(task);
  const tail = run.catch(() => {}).finally(() => {
    if (screenOpChains.get(key) === tail) screenOpChains.delete(key);
  });
  screenOpChains.set(key, tail);
  return run;
}

// Screen assignment is global state: two screens attaching or rotating at the
// same moment must not pick the same entry/exit. Every read-modify-write of
// state.screens goes through this short lock (proxy probes and cycles do NOT
// hold it).
let screenAllocLock = Promise.resolve();
function withScreenAllocLock(task) {
  const run = screenAllocLock.catch(() => {}).then(task);
  screenAllocLock = run.catch(() => {});
  return run;
}

/**
 * A dedicated screen window calls this when it opens: starts its own bridge
 * on SCREEN_BRIDGE_BASE + index, gives it a proxy if it has none, and seeds
 * the current video key WITHOUT rotating (a reload of the same video must not
 * restart the player or count as a new change). The response tells the window
 * which local bridge port to use.
 */
export async function attachScreen(index, { videoKey = null } = {}) {
  const screen = normalizeScreenIndex(index);
  if (screen === null) throw new Error(`screen index must be 0..${MAX_SCREENS - 1}`);
  await initPool();
  return runScreenOp(screen, async () => {
    const bridge = await ensureScreenBridge(screen);
    const signal = screenSignalFor(screen);
    signal.attachedAt = Date.now();
    const key = normalizeVideoKey(videoKey);
    // Seed the current video key without rotating (a reload of the same video
    // must not restart the player or count as a new change). If the server
    // already knows a DIFFERENT key - e.g. the video was changed and the
    // window reloaded before its change signal landed - keep the old key so
    // the client's normal change signal performs the rotation.
    if (key && !signal.videoKey) signal.videoKey = key;
    const pendingChange = Boolean(key && signal.videoKey && key !== signal.videoKey);
    await withScreenAllocLock(() => {
      if (!state.screens[String(screen)]) {
        const next = pickScreenEntry(screen);
        if (next) setScreenAssignment(screen, next.id, 'attach');
        else if (state.settings.autoHarvest) maybeAutoHarvest('empty');
      }
      saveSoon();
    });
    return {
      screen: screen + 1,
      index: screen,
      videoKey: signal.videoKey || null,
      pendingChange,
      rotated: false,
      reason: pendingChange ? 'pending-change' : 'attached',
      bridge,
      assignment: screenAssignmentCard(screenAssignmentInfo(screen)),
    };
  });
}

/**
 * Client signaling: "this screen is now showing video `videoKey`".
 *
 * Guard rails against spamming watch time / views:
 *   - the same videoKey never rotates twice (page reloads, iframe remounts,
 *     retries and double signals are no-ops);
 *   - at most one rotation per screen per SCREEN_CHANGE_COOLDOWN_MS;
 *   - the shared wall route and other screens' proxies are never touched;
 *   - only the changed screen's open tunnels are cut so its next request uses
 *     the new proxy exactly once (the new player load, no extra reload).
 *
 * mode: 'rotate' (default, fast, picks another already-verified entry) or
 *       'cycle'  (verifies fresh free proxies first, like loop mode; slow).
 */
export async function signalScreenVideoChange(index, { videoKey, mode = 'rotate', count } = {}) {
  const screen = normalizeScreenIndex(index);
  if (screen === null) throw new Error(`screen index must be 0..${MAX_SCREENS - 1}`);
  const key = normalizeVideoKey(videoKey);
  if (!key) {
    const err = new Error('videoKey is required');
    err.statusCode = 400;
    throw err;
  }
  await initPool();
  return runScreenOp(screen, async () => {
    const signal = screenSignalFor(screen);
    if (signal.videoKey === key) {
      return {
        screen: screen + 1,
        index: screen,
        videoKey: key,
        rotated: false,
        changed: false,
        exitChanged: false,
        reason: 'same-video',
        from: screenAssignmentInfo(screen).id ?? null,
        to: null,
        entry: null,
        assignment: screenAssignmentCard(screenAssignmentInfo(screen)),
      };
    }

    const now = Date.now();
    signal.videoKey = key;
    signal.lastChangeAt = now;
    const tooSoon = Boolean(signal.lastRotateAt)
      && now - signal.lastRotateAt < SCREEN_CHANGE_COOLDOWN_MS;

    let result;
    let cycleResult = null;
    if (tooSoon) {
      result = { changed: false, exitChanged: false, reason: 'cooldown', from: null, to: null, entry: null };
    } else if (mode === 'cycle') {
      cycleResult = await doCycleScreenEgress(screen, count);
      const picked = cycleResult?.screenActive || {};
      result = {
        changed: Boolean(picked.changed),
        exitChanged: Boolean(picked.exitChanged),
        reason: picked.reason || 'video-change',
        from: picked.from || null,
        to: picked.to || null,
        entry: picked.entryCard || null,
      };
    } else {
      const picked = await withScreenAllocLock(() => rotateScreen(screen, { reason: 'video-change' }));
      result = {
        changed: Boolean(picked.changed),
        exitChanged: Boolean(picked.exitChanged),
        reason: picked.reason || 'video-change',
        from: picked.from || null,
        to: picked.to || null,
        entry: picked.entryCard || null,
      };
    }

    if (result.changed) signal.lastRotateAt = Date.now();
    signal.lastReason = result.reason;
    saveSoon();

    return {
      screen: screen + 1,
      index: screen,
      videoKey: key,
      rotated: Boolean(result.changed),
      ...result,
      ...(cycleResult ? { cycle: cycleResult } : {}),
      assignment: screenAssignmentCard(screenAssignmentInfo(screen)),
    };
  });
}

export async function selectScreenEgress(index, id) {
  const screen = normalizeScreenIndex(index);
  if (screen === null) throw new Error(`screen index must be 0..${MAX_SCREENS - 1}`);
  await initPool();
  return runScreenOp(screen, async () => {
    if (id === null || id === undefined || id === '' || id === 'direct' || id === 'tor') {
      setScreenAssignment(screen, id === 'tor' ? 'tor' : (id === 'direct' ? 'direct' : null), 'manual');
      saveSoon();
      return getSnapshot();
    }
    const entry = state.entries.find((e) => e.id === id);
    if (!entry) throw new Error('proxy not found');
    setScreenAssignment(screen, entry.id, 'manual');
    saveSoon();
    return getSnapshot();
  });
}

/**
 * Lightweight view of one screen's current route (no warp/Tor detection, no
 * harvest) for the background playback engine's state API.
 */
export async function getScreenEgress(index) {
  const screen = normalizeScreenIndex(index);
  if (screen === null) throw new Error(`screen index must be 0..${MAX_SCREENS - 1}`);
  await initPool();
  const card = screenAssignmentCard(screenAssignmentInfo(screen));
  return {
    ...card,
    title: card.entry?.title || (card.kind === 'direct' ? 'Direct (no proxy)' : card.kind === 'tor' ? 'Tor' : null),
    protocol: card.entry?.protocolLabel || null,
    activeId: card.id || null,
  };
}

/** Usable distinct pool exits, used by the background engine's preflight. */
export async function getPoolCapacity() {
  await initPool();
  const usable = state.entries.filter(isUsable);
  const exits = new Set(usable.map((e) => e.exitIp).filter(Boolean));
  return { usable: usable.length, uniqueExits: exits.size };
}

// ── Snapshot ───────────────────────────────────────────────────────────────

function entryCard(entry) {
  const warp = effectiveWarp(entry);
  const protocol = protocolLabel(entry.protocol);
  const originLabel = entry.origin === 'free' ? 'Free' : 'Custom';
  return {
    id: entry.id,
    origin: entry.origin,
    sourceLabel: entry.origin === 'free' ? 'Auto-Free' : 'Custom',
    protocol: entry.protocol,
    protocolLabel: protocol,
    title: `${warp ? 'WARP -> ' : ''}${originLabel} ${protocol}`,
    host: entry.host,
    port: entry.port,
    country: entry.country || entry.exitCountry || null,
    city: entry.city || null,
    warp,
    status: testingIds.has(entry.id) ? 'testing' : entry.status,
    latencyMs: entry.latencyMs,
    exitIp: entry.exitIp,
    exitCountry: entry.exitCountry,
    exitCity: entry.exitCity,
    exitPlace: entry.exitCity || entry.exitCountry || entry.city || entry.country || null,
    error: entry.error || null,
    failCount: entry.failCount || 0,
    checkedAt: entry.checkedAt,
    addedAt: entry.addedAt,
    hasAuth: entry.username !== null && entry.username !== undefined,
    active: state.settings.activeId === entry.id,
    stale: entry.origin === 'free' && entry.status === 'ok' && !isFresh(entry),
  };
}

function describeActive() {
  const id = state.settings.activeId;
  if (id === 'tor') {
    const best = state.tor.circuits[0] || null;
    return {
      kind: 'tor',
      id: 'tor',
      title: 'Tor SOCKS5 Circuit',
      exitIp: best?.exitIp || null,
      latencyMs: best?.latencyMs || null,
      detail: best ? `${state.tor.circuits.length} isolated circuit${state.tor.circuits.length === 1 ? '' : 's'}` : 'no circuits yet',
    };
  }
  if (id && id !== 'direct') {
    const entry = state.entries.find((e) => e.id === id);
    if (entry) return { kind: 'entry', ...entryCard(entry) };
  }
  if (id === 'direct') {
    return { kind: 'direct', id: 'direct', title: 'Direct (no proxy)' };
  }
  return { kind: 'direct', id: null, title: 'Direct (no proxy)' };
}

export async function getSnapshot({ auto = false } = {}) {
  await initPool();
  const [warp, tor] = await Promise.all([detectWarp(), detectTor()]);
  if (auto) maybeAutoHarvest('empty');

  return {
    available: true,
    bridge: bridgeInfo(),
    activeId: state.settings.activeId || null,
    active: describeActive(),
    screens: screensSummary(),
    screenLog: screenLog.slice(),
    settings: { ...state.settings },
    warp: { available: warp.available, port: WARP_PORT },
    tor: {
      available: tor.available,
      port: tor.port || state.tor.port || null,
      ports: TOR_PORTS,
      circuits: state.tor.circuits.map((c, i) => ({
        index: i + 1,
        exitIp: c.exitIp,
        latencyMs: c.latencyMs,
        checkedAt: c.checkedAt,
      })),
      best: state.tor.circuits[0]
        ? { exitIp: state.tor.circuits[0].exitIp, latencyMs: state.tor.circuits[0].latencyMs }
        : null,
      racing: Boolean(torRacePromise),
      lastRaceAt: state.tor.lastRaceAt,
      lastRace: state.tor.lastRace,
    },
    harvest: {
      running: Boolean(harvestPromise),
      progress: harvestProgress ? { ...harvestProgress } : null,
      lastAt: state.harvest.lastAt,
      lastResult: state.harvest.lastResult,
    },
    entries: state.entries.map(entryCard),
    verifying: testingIds.size,
    updatedAt: state.updatedAt,
  };
}

// ── Local bridge ───────────────────────────────────────────────────────────
// Chrome's --proxy-server cannot carry credentials and cannot chain hops, so
// every browser connection lands here (HTTP proxy protocol) and the bridge
// dials the selected pool entry, WARP chain or Tor circuit for it.

const bridgeStats = {
  startedAt: null,
  connections: 0,
  requests: 0,
  tunnels: 0,
  lastAt: null,
  lastError: null,
};
let bridgeServer = null;
let bridgeListening = false;
let bridgeError = null;
let bridgeRetryTimer = null;
const screenBridgeServers = new Array(MAX_SCREENS).fill(null);
const screenBridgeStarting = new Array(MAX_SCREENS).fill(null);
const screenBridgeErrors = {};
let torCursor = 0;

/** True when a bridge listens on this local port for screen `index`. */
function screenBridgeRunning(index) {
  return Boolean(screenBridgeServers[index]);
}

function screenBridgeStatus(index) {
  const port = screenBridgePort(index);
  return {
    index,
    screen: index + 1,
    host: BRIDGE_HOST,
    port,
    url: `http://${BRIDGE_HOST}:${port}`,
    running: Boolean(screenBridgeServers[index]),
    error: screenBridgeErrors[index] || null,
  };
}

/**
 * Start the screen's private bridge on first use. Started lazily (when its
 * window attaches) so a 1-window loop deployment does not open 60 listeners.
 */
async function ensureScreenBridge(index) {
  if (screenBridgeServers[index]) return screenBridgeStatus(index);
  const port = screenBridgePort(index);
  if (port === BRIDGE_PORT) {
    screenBridgeErrors[index] = `screen bridge port conflicts with main bridge (${BRIDGE_PORT})`;
    return screenBridgeStatus(index);
  }
  if (!screenBridgeStarting[index]) {
    screenBridgeStarting[index] = new Promise((resolve) => {
      const server = net.createServer((client) => {
        handleBridgeClient(client, String(index)).catch(() => {
          try {
            client.destroy();
          } catch { /* already closed */ }
        });
      });
      server.on('error', (err) => {
        screenBridgeErrors[index] = err?.code === 'EADDRINUSE'
          ? `port ${port} is already in use`
          : describeError(err);
        resolve();
      });
      server.listen(port, BRIDGE_HOST, () => {
        screenBridgeServers[index] = server;
        delete screenBridgeErrors[index];
        resolve();
      });
    }).finally(() => {
      screenBridgeStarting[index] = null;
    });
  }
  await screenBridgeStarting[index];
  return screenBridgeStatus(index);
}

function bridgeInfo() {
  const screenBridges = [];
  for (let i = 0; i < MAX_SCREENS; i++) {
    screenBridges.push(screenBridgeStatus(i));
  }
  return {
    running: bridgeListening,
    host: BRIDGE_HOST,
    port: BRIDGE_PORT,
    url: `http://${BRIDGE_HOST}:${BRIDGE_PORT}`,
    error: bridgeError,
    connections: bridgeStats.connections,
    tunnels: bridgeStats.tunnels,
    lastError: bridgeStats.lastError,
    screenBasePort: SCREEN_BRIDGE_BASE,
    screenCount: MAX_SCREENS,
    screenBridges,
  };
}

function noteBridgeFailure(entry, err, screenId = null) {
  const message = describeError(err);
  bridgeStats.lastError = { at: Date.now(), message, entryId: entry?.id || null, screen: screenId };
  if (!entry) return;
  entry.error = message;
  entry.failCount = (entry.failCount || 0) + 1;
  if (!state.settings.autoSwitch) {
    // Manual mode: record the error but keep the chosen route in place.
    saveSoon();
    return;
  }
  if (entry.failCount >= FAIL_THRESHOLD) entry.status = 'dead';
  if (screenId !== null) {
    // A screen only ever rotates its own proxy; never the shared wall route.
    if (state.screens[screenId] === entry.id) {
      const index = Number(screenId);
      const next = pickScreenEntry(index, { excludeIds: [entry.id] });
      if (next) {
        setScreenAssignment(index, next.id, 'failover');
      } else if (entry.status === 'dead') {
        setScreenAssignment(index, null, 'failover');
        if (state.settings.autoHarvest && !state.entries.some(isUsable)) maybeAutoHarvest('exhausted');
      }
    }
    saveSoon();
    return;
  }
  if (state.settings.activeId === entry.id) {
    const next = pickUsable(entry.id);
    if (next) {
      setActiveRoute(next.id);
    } else if (entry.status === 'dead') {
      setActiveRoute(null);
      if (state.settings.autoHarvest) maybeAutoHarvest('exhausted');
    }
  }
  saveSoon();
}

async function torRoute() {
  const tor = await detectTor(true);
  if (!tor.available) {
    throw new Error(`Tor SOCKS5 is not listening on 127.0.0.1:${TOR_PORTS.join(' or ')}`);
  }
  let circuits = state.tor.circuits.filter((c) => c.exitIp);
  if (!circuits.length) {
    await raceTorCircuits().catch(() => {});
    circuits = state.tor.circuits.filter((c) => c.exitIp);
    if (!circuits.length) throw new Error('Tor circuits failed to build; check the Tor log.');
  }
  // torCursor advances per connection, so two screens on Tor use different
  // stream-isolated circuits (different exit IPs).
  const circuit = circuits[torCursor++ % circuits.length];
  return {
    hops: [{
      protocol: 'socks5',
      host: '127.0.0.1',
      port: tor.port,
      username: circuit.username,
      password: circuit.password,
    }],
    label: 'Tor',
    entry: null,
  };
}

/** Route for one screen's bridge port. Missing assignment = Direct. */
async function resolveScreenRoute(screenId) {
  const index = Number(screenId);
  const id = state.screens[screenId] || null;
  if (id === 'direct') return { hops: [], label: 'direct', entry: null };
  if (id === 'tor') return torRoute();

  let entry = id ? state.entries.find((e) => e.id === id) || null : null;
  if (!entry || (!isUsable(entry) && state.settings.autoSwitch)) {
    let next = pickScreenEntry(index, { excludeIds: entry ? [entry.id] : [] });
    if (!next && state.settings.autoHarvest) {
      await maybeAutoHarvest('exhausted', { waitMs: 6000 });
      next = pickScreenEntry(index, { excludeIds: entry ? [entry.id] : [] });
    }
    if (next) {
      setScreenAssignment(index, next.id, 'auto-fallback');
      saveSoon();
      entry = next;
    } else {
      entry = null;
    }
  }
  if (!entry) return { hops: [], label: 'direct', entry: null };

  const short = `Screen ${index + 1}: ${entry.origin === 'free' ? 'Free' : 'Custom'} ${protocolLabel(entry.protocol)} ${entry.host}:${entry.port}`;
  return { hops: hopsForEntry(entry), label: short, entry };
}

async function resolveBridgeRoute(screenId = null) {
  await initPool();
  if (screenId !== null) return resolveScreenRoute(screenId);
  const id = state.settings.activeId;
  if (id === 'direct') return { hops: [], label: 'direct', entry: null };
  if (id === 'tor') return torRoute();

  let entry = id ? state.entries.find((e) => e.id === id) || null : null;
  if (!entry || (!isUsable(entry) && state.settings.autoSwitch)) {
    let next = pickUsable(entry?.id ?? null);
    if (!next && state.settings.autoHarvest) {
      await maybeAutoHarvest('exhausted', { waitMs: 6000 });
      next = pickUsable(entry?.id ?? null);
    }
    if (next) {
      setActiveRoute(next.id);
      saveSoon();
      entry = next;
    } else {
      entry = null;
    }
  }
  if (!entry) return { hops: [], label: 'direct', entry: null };

  const short = `${entry.origin === 'free' ? 'Free' : 'Custom'} ${protocolLabel(entry.protocol)} ${entry.host}:${entry.port}`;
  return { hops: hopsForEntry(entry), label: short, entry };
}

function dialDirect(host, port, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`direct connect to ${host}:${port} timed out`));
    }, timeoutMs);
    socket.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.pause();
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function openRouteTunnel(host, port, screenId = null) {
  const route = await resolveBridgeRoute(screenId);
  try {
    // Direct means "no proxy hops": dial the target itself.
    const tunnel = route.hops.length
      ? await openChain(route.hops, host, port, { timeoutMs: 20000 })
      : await dialDirect(host, port, 15000);
    trackTunnel(tunnelScope(screenId), tunnel);
    // A successful tunnel resets the consecutive-failure counter for the entry.
    if (route.entry && (route.entry.failCount || route.entry.error)) {
      route.entry.failCount = 0;
      route.entry.error = null;
      saveSoon();
    }
    return { tunnel, route };
  } catch (err) {
    noteBridgeFailure(route.entry || null, err, screenId);
    const wrapped = new Error(`Proxy pool (${route.label}): ${describeError(err)}`);
    wrapped.statusCode = 502;
    throw wrapped;
  }
}

function writeHttpError(client, status, message) {
  if (client.destroyed) return;
  const reasons = { 400: 'Bad Request', 502: 'Bad Gateway', 504: 'Gateway Timeout' };
  const reason = reasons[status] || 'Error';
  const body = `${String(message || 'Proxy error').replace(/\s+/g, ' ').trim()}\n`;
  try {
    client.end(
      `HTTP/1.1 ${status} ${reason}\r\n`
      + 'Content-Type: text/plain; charset=utf-8\r\n'
      + `Content-Length: ${Buffer.byteLength(body)}\r\n`
      + 'Connection: close\r\n\r\n'
      + body,
    );
  } catch {
    client.destroy();
  }
}

function readHttpHead(socket, maxBytes, timeoutMs) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (chunk) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      const index = buffer.indexOf('\r\n\r\n');
      if (index !== -1) {
        socket.pause();
        finish(null, {
          head: buffer.subarray(0, index),
          rest: buffer.subarray(index + 4),
        });
      } else if (buffer.length > maxBytes) {
        finish(new Error('request header too large'));
      }
    };
    const onError = (err) => finish(err);
    const onClose = () => finish(new Error('client closed before sending a request'));
    const timer = setTimeout(() => finish(new Error('timed out waiting for request')), timeoutMs);

    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

function splitHostPort(value, defaultPort) {
  const text = String(value || '').trim();
  if (!text) return null;
  if (text.startsWith('[')) {
    const close = text.indexOf(']');
    if (close === -1) return null;
    const host = text.slice(1, close);
    const tail = text.slice(close + 1);
    const port = tail.startsWith(':') ? Number(tail.slice(1)) : defaultPort;
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port };
  }
  const colon = text.lastIndexOf(':');
  if (colon === -1) return { host: text, port: defaultPort };
  const host = text.slice(0, colon);
  const port = Number(text.slice(colon + 1));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

function headerValue(lines, name) {
  const wanted = name.toLowerCase();
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    if (line.slice(0, colon).trim().toLowerCase() === wanted) {
      return line.slice(colon + 1).trim();
    }
  }
  return '';
}

function pipeSockets(a, b) {
  const kill = () => {
    a.destroy();
    b.destroy();
  };
  a.on('error', kill);
  b.on('error', kill);
  a.on('close', () => b.destroy());
  b.on('close', () => a.destroy());
  a.pipe(b);
  b.pipe(a);
}

async function handleBridgeClient(client, screenId = null) {
  client.on('error', () => {});
  client.setNoDelay?.(true);
  bridgeStats.connections += 1;

  let first;
  try {
    first = await readHttpHead(client, 32 * 1024, 10000);
  } catch {
    client.destroy();
    return;
  }

  const lines = first.head.toString('latin1').split('\r\n');
  const requestLine = lines[0] || '';
  const match = /^([A-Z]+)\s+(\S+)\s+HTTP\/(\d(?:\.\d)?)$/.exec(requestLine);
  if (!match) {
    writeHttpError(client, 400, 'Malformed proxy request.');
    return;
  }
  const method = match[1];
  const target = match[2];
  const version = `HTTP/${match[3]}`;
  bridgeStats.requests += 1;

  if (method === 'CONNECT') {
    const hp = splitHostPort(target, 443);
    if (!hp) {
      writeHttpError(client, 400, 'Malformed CONNECT target.');
      return;
    }
    let routed;
    try {
      routed = await openRouteTunnel(hp.host, hp.port, screenId);
    } catch (err) {
      writeHttpError(client, err.statusCode || 502, err.message || 'Proxy pool could not reach the target.');
      return;
    }
    bridgeStats.tunnels += 1;
    bridgeStats.lastAt = Date.now();
    client.write('HTTP/1.1 200 Connection Established\r\nProxy-Agent: Multiwatch-ProxyPool\r\n\r\n');
    if (first.rest.length) routed.tunnel.write(first.rest);
    pipeSockets(client, routed.tunnel);
    return;
  }

  // Plain HTTP forwarding: request line is absolute-form (proxy protocol).
  let url;
  try {
    url = new URL(target);
    if (url.protocol !== 'http:') throw new Error('unsupported protocol');
  } catch {
    const hostHeader = headerValue(lines, 'host');
    try {
      const pathPart = target.startsWith('/') ? target : `/${target}`;
      url = new URL(`http://${hostHeader}${pathPart}`);
    } catch {
      writeHttpError(client, 400, 'Malformed proxy target.');
      return;
    }
  }

  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = Number(url.port) || 80;

  const outLines = [`${method} ${url.pathname || '/'}${url.search || ''} ${version}`];
  let hasHost = false;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    if (name === 'proxy-connection' || name === 'proxy-authorization') continue;
    if (name === 'connection' || name === 'keep-alive') continue;
    if (name === 'host') hasHost = true;
    outLines.push(line);
  }
  if (!hasHost) outLines.push(`Host: ${url.host}`);
  outLines.push('Connection: close');
  const headOut = Buffer.from(`${outLines.join('\r\n')}\r\n\r\n`, 'latin1');

  let routed;
  try {
    routed = await openRouteTunnel(host, port, screenId);
  } catch (err) {
    writeHttpError(client, err.statusCode || 502, err.message || 'Proxy pool could not reach the target.');
    return;
  }
  bridgeStats.tunnels += 1;
  bridgeStats.lastAt = Date.now();
  routed.tunnel.write(headOut);
  if (first.rest.length) routed.tunnel.write(first.rest);
  pipeSockets(client, routed.tunnel);
}

export async function startBridge() {
  await initPool();
  if (bridgeServer) return bridgeInfo();
  await new Promise((resolve) => {
    const server = net.createServer((client) => {
      handleBridgeClient(client).catch(() => {
        try {
          client.destroy();
        } catch { /* already closed */ }
      });
    });
    server.on('error', (err) => {
      bridgeError = err?.code === 'EADDRINUSE'
        ? `port ${BRIDGE_PORT} is already in use`
        : describeError(err);
      bridgeListening = false;
      bridgeServer = null;
      // A transient bind failure (port still held by the previous container
      // process, slow network namespace, etc.) must not leave the pool
      // "offline" until a manual restart: retry in the background.
      scheduleBridgeRetry();
      resolve();
    });
    server.listen(BRIDGE_PORT, BRIDGE_HOST, () => {
      bridgeServer = server;
      bridgeListening = true;
      bridgeError = null;
      bridgeStats.startedAt = Date.now();
      resolve();
    });
  });
  // Screen bridges are started on demand by attachScreen().
  return bridgeInfo();
}

function scheduleBridgeRetry() {
  if (bridgeRetryTimer || bridgeServer) return;
  bridgeRetryTimer = setTimeout(() => {
    bridgeRetryTimer = null;
    if (bridgeServer) return;
    startBridge().catch(() => {});
  }, 5000);
  bridgeRetryTimer.unref?.();
}

export async function stopBridge() {
  if (bridgeRetryTimer) {
    clearTimeout(bridgeRetryTimer);
    bridgeRetryTimer = null;
  }
  await Promise.all(screenBridgeStarting.filter(Boolean));
  const servers = [];
  if (bridgeServer) servers.push(bridgeServer);
  bridgeServer = null;
  bridgeListening = false;
  for (let i = 0; i < MAX_SCREENS; i++) {
    if (screenBridgeServers[i]) {
      servers.push(screenBridgeServers[i]);
      screenBridgeServers[i] = null;
    }
    delete screenBridgeErrors[i];
  }
  for (const scope of [...routeTunnels.keys()]) cutTunnels(scope);
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(() => resolve()))));
}

export function getBridgeInfo() {
  return bridgeInfo();
}
