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
    updatedAt: 0,
  };
}

let state = defaultState();
let loaded = false;
let loadingPromise = null;
let saveTimer = null;
let saveChain = Promise.resolve();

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

  return { entries, settings, tor, harvest, updatedAt: data.updatedAt || 0 };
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
    state.settings.activeId = next.id;
    saveSoon();
  } else if (id) {
    state.settings.activeId = null;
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
    const probe = await probeThroughHops(hopsForEntry(entry), { timeoutMs });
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
  if (state.settings.activeId === id) state.settings.activeId = null;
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

  // Keep source order (Monosans lists lead with the freshest live entries;
  // Proxifly is the slower fallback), so the harvest verifies live candidates
  // first instead of spending its budget on a random dead sample.
  candidateCache = { at: Date.now(), list: merged, lastErrors, sourcesKey };
  return merged;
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
      }], { timeoutMs: each });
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
    let stop = false;

    const worker = async () => {
      while (!stop && queue.length) {
        const candidate = queue.shift();
        progress.remaining = queue.length;
        progress.tested += 1;
        try {
          const tested = await testCandidate(candidate, 8000);
          if (!stop) {
            const geo = await lookupGeo(tested.probe.exitIp);
            if (!stop) {
              const entry = addHarvestedEntry(candidate, tested, geo);
              if (entry) {
                progress.verified += 1;
                progress.added += 1;
              }
            }
          }
        } catch (err) {
          failedCandidates.set(candidateKey(candidate), Date.now());
          progress.lastError = describeError(err);
        }
        if (progress.verified >= limit) stop = true;
      }
    };

    await Promise.all(Array.from({ length: Math.min(6, candidates.length) }, worker));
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
  const results = [];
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

    let stop = false;
    const worker = async () => {
      while (!stop && queue.length && Date.now() < deadlineAt) {
        const candidate = queue.shift();
        tested += 1;
        try {
          const testedResult = await testCandidate(candidate, CYCLE_TEST_TIMEOUT_MS);
          if (stop || results.length >= count) continue;
          const geo = await lookupGeo(testedResult.probe.exitIp);
          if (stop || results.length >= count) continue;
          results.push({ candidate, result: testedResult, geo });
          if (results.length >= count) stop = true;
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
  // batch (or their fetch failed).
  if (results.length < count && Date.now() < deadlineAt) {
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

  return { results: results.slice(0, count), tested, lastError };
}

function commitCycle(results) {
  const oldFree = state.entries.filter((e) => e.origin === 'free');
  const custom = state.entries.filter((e) => e.origin !== 'free');
  // Never evict custom entries: if the pool is near the entry cap, cycle as
  // many fresh verified proxies as fit and leave the custom set untouched.
  const room = MAX_ENTRIES - custom.length;
  const freshResults = results.slice(0, Math.max(0, room));
  if (!freshResults.length) return null;

  const previousId = state.settings.activeId;
  const previousEntry = state.entries.find((e) => e.id === previousId) || null;
  const previousKey = previousEntry ? entryKey(previousEntry) : null;
  const previousExitIp = previousEntry?.exitIp || null;
  const now = Date.now();

  const freshEntries = freshResults.map(({ candidate, result, geo }) => ({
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
  }));

  // Prefer the fastest new route that is not the endpoint or exit we just used.
  const ordered = [...freshEntries].sort((a, b) => (
    (a.latencyMs ?? Infinity) - (b.latencyMs ?? Infinity)
  ));
  let chosen = ordered.find((e) => e.exitIp !== previousExitIp && entryKey(e) !== previousKey);
  if (!chosen) chosen = ordered.find((e) => entryKey(e) !== previousKey);
  if (!chosen) chosen = ordered[0];

  const replacedIds = new Set(oldFree.map((e) => e.id));
  state.entries = [...custom, ...freshEntries];
  state.settings.activeId = chosen.id;
  saveSoon();

  return {
    previousId,
    previousExitIp,
    verified: freshEntries.length,
    activeId: chosen.id,
    activeTitle: `${chosen.origin === 'free' ? 'Free' : 'Custom'} ${protocolLabel(chosen.protocol)}`,
    exitIp: chosen.exitIp || null,
    exitPlace: chosen.exitCity || chosen.exitCountry || null,
    latencyMs: chosen.latencyMs || null,
    replaced: replacedIds.size,
  };
}

async function runCycle({ count = CYCLE_RESULTS_DEFAULT } = {}) {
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
    const { results, tested, lastError } = await gatherCycleResults({ count: wanted, deadlineAt });
    progress.tested = tested;
    progress.verified = results.length;

    if (!results.length) {
      return {
        ok: false,
        requested: wanted,
        verified: 0,
        tested,
        elapsedMs: Date.now() - startedAt,
        error: lastError || 'no working free proxies verified',
      };
    }

    const committed = commitCycle(results);
    if (!committed) {
      return {
        ok: false,
        requested: wanted,
        verified: 0,
        tested,
        elapsedMs: Date.now() - startedAt,
        error: 'pool is full of custom proxies; cycle needs room for verified free entries',
      };
    }

    return {
      ok: true,
      requested: wanted,
      verified: results.length,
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
      tested: progress.tested,
      elapsedMs: Date.now() - startedAt,
      error: describeError(err),
    };
  } finally {
    progress.running = false;
  }
}

export function cycleProxies(options = {}) {
  if (cyclePromise) return cyclePromise;
  cyclePromise = (async () => {
    if (harvestPromise) await harvestPromise.catch(() => {});
    return runCycle(options);
  })().finally(() => {
    cyclePromise = null;
  });
  return cyclePromise;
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
        const probe = await probeThroughHops([hop], { timeoutMs });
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
    state.settings.activeId = 'tor';
    saveSoon();
    if (!state.tor.circuits.length && !torRacePromise) {
      raceTorCircuits().catch(() => {});
    }
    return getSnapshot();
  }
  if (id === 'direct' || id === null || id === '') {
    state.settings.activeId = 'direct';
    saveSoon();
    return getSnapshot();
  }
  const entry = state.entries.find((e) => e.id === id);
  if (!entry) throw new Error('proxy not found');
  state.settings.activeId = entry.id;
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
      state.settings.activeId = null;
      saveSoon();
    }
    return getSnapshot();
  }

  const index = usable.findIndex((e) => e.id === id);
  const next = usable[(index + 1 + usable.length) % usable.length];
  state.settings.activeId = next.id;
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
let torCursor = 0;

function bridgeInfo() {
  return {
    running: bridgeListening,
    host: BRIDGE_HOST,
    port: BRIDGE_PORT,
    url: `http://${BRIDGE_HOST}:${BRIDGE_PORT}`,
    error: bridgeError,
    connections: bridgeStats.connections,
    tunnels: bridgeStats.tunnels,
    lastError: bridgeStats.lastError,
  };
}

function noteBridgeFailure(entry, err) {
  const message = describeError(err);
  bridgeStats.lastError = { at: Date.now(), message, entryId: entry?.id || null };
  if (!entry) return;
  entry.error = message;
  entry.failCount = (entry.failCount || 0) + 1;
  if (!state.settings.autoSwitch) {
    // Manual mode: record the error but keep the chosen route in place.
    saveSoon();
    return;
  }
  if (entry.failCount >= FAIL_THRESHOLD) entry.status = 'dead';
  if (state.settings.activeId === entry.id) {
    const next = pickUsable(entry.id);
    if (next) {
      state.settings.activeId = next.id;
    } else if (entry.status === 'dead') {
      state.settings.activeId = null;
      if (state.settings.autoHarvest) maybeAutoHarvest('exhausted');
    }
  }
  saveSoon();
}

async function resolveBridgeRoute() {
  await initPool();
  const id = state.settings.activeId;
  if (id === 'direct') return { hops: [], label: 'direct', entry: null };

  if (id === 'tor') {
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

  let entry = id ? state.entries.find((e) => e.id === id) || null : null;
  if (!entry || (!isUsable(entry) && state.settings.autoSwitch)) {
    let next = pickUsable(entry?.id ?? null);
    if (!next && state.settings.autoHarvest) {
      await maybeAutoHarvest('exhausted', { waitMs: 6000 });
      next = pickUsable(entry?.id ?? null);
    }
    if (next) {
      state.settings.activeId = next.id;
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

async function openRouteTunnel(host, port) {
  const route = await resolveBridgeRoute();
  try {
    const tunnel = await openChain(route.hops, host, port, {
      timeoutMs: route.hops.length ? 20000 : 15000,
    });
    // A successful tunnel resets the consecutive-failure counter for the entry.
    if (route.entry && (route.entry.failCount || route.entry.error)) {
      route.entry.failCount = 0;
      route.entry.error = null;
      saveSoon();
    }
    return { tunnel, route };
  } catch (err) {
    noteBridgeFailure(route.entry || null, err);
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
  a.pipe(b);
  b.pipe(a);
}

async function handleBridgeClient(client) {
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
      routed = await openRouteTunnel(hp.host, hp.port);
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
    routed = await openRouteTunnel(host, port);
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
  return bridgeInfo();
}

export async function stopBridge() {
  if (!bridgeServer) return;
  const server = bridgeServer;
  bridgeServer = null;
  bridgeListening = false;
  await new Promise((resolve) => server.close(() => resolve()));
}

export function getBridgeInfo() {
  return bridgeInfo();
}
