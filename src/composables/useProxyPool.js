import { ref } from 'vue';

/**
 * Client for the local proxy pool API (/api/proxies).
 *
 * This is served by the bundled Node server only (`npm run serve` or
 * `npm run wall`). On serverless deployments the endpoint does not exist and
 * the pool reports "unavailable" rather than pretending to route traffic.
 *
 * While the proxy panel is open the snapshot is polled every 1.5s so harvest
 * progress, verification results and auto-switch changes appear live.
 */

const API = '/api/proxies';
const POLL_MS = 1500;

const snapshot = ref(null);
const status = ref('idle'); // idle | loading | ready | unavailable | error
const error = ref(null);
const busy = ref('');

const pollers = new Set();
let pollTimer = null;
let pollInFlight = false;
let refreshSeq = 0;

function poolError(message, extra = {}) {
  return Object.assign(new Error(message), extra);
}

async function api(path, { method = 'GET', body } = {}) {
  let response;
  try {
    response = await fetch(`${API}${path}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
  } catch {
    throw poolError('Local server is not reachable. Start it with `npm run serve` or `npm run wall`.', { unavailable: true });
  }

  const contentType = response.headers.get('content-type') || '';
  let data = null;
  if (contentType.includes('json')) {
    try {
      data = await response.json();
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    if (response.status === 404 || response.status === 501) {
      throw poolError('Proxy pool is not available on this deployment. Run `npm run serve` or `npm run wall` locally.', { unavailable: true });
    }
    throw poolError(data?.error || `Proxy pool request failed (HTTP ${response.status}).`);
  }
  if (!data || data.available !== true) {
    throw poolError('Proxy pool is not available on this deployment. Run `npm run serve` or `npm run wall` locally.', { unavailable: true });
  }
  return data;
}

async function refresh({ auto = false } = {}) {
  if (!snapshot.value) status.value = 'loading';
  const seq = ++refreshSeq;
  try {
    const data = await api(auto ? '?auto=1' : '');
    if (seq !== refreshSeq) return snapshot.value;
    snapshot.value = data;
    status.value = 'ready';
    error.value = null;
  } catch (err) {
    if (seq !== refreshSeq) return snapshot.value;
    error.value = err?.message || String(err);
    status.value = err?.unavailable ? 'unavailable' : 'error';
  }
  return snapshot.value;
}

// Reference-counted so the settings modal and the pool modal (both alive
// during the hand-off) do not stop each other's timer.
function startPolling(owner = 'default') {
  pollers.add(owner);
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    if (pollInFlight || busy.value) return;
    pollInFlight = true;
    refresh().finally(() => { pollInFlight = false; });
  }, POLL_MS);
}

function stopPolling(owner = 'default') {
  pollers.delete(owner);
  if (pollers.size) return;
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

async function mutate(key, path, options) {
  busy.value = key;
  try {
    const data = await api(path, options);
    snapshot.value = data;
    status.value = 'ready';
    error.value = null;
    return data;
  } catch (err) {
    if (err?.unavailable) {
      status.value = 'unavailable';
      error.value = err.message;
    }
    throw err;
  } finally {
    if (busy.value === key) busy.value = '';
  }
}

function addProxies(text) {
  return mutate('add', '/add', { method: 'POST', body: { text } });
}
function harvest() {
  return mutate('harvest', '/harvest', { method: 'POST', body: {} });
}
function rotate() {
  return mutate('rotate', '/rotate', { method: 'POST', body: {} });
}
function select(id) {
  return mutate(`select:${id ?? 'direct'}`, '/select', { method: 'POST', body: { id } });
}
function testEntry(id) {
  return mutate(`test:${id}`, `/${encodeURIComponent(id)}/test`, { method: 'POST', body: {} });
}
function removeEntry(id) {
  return mutate(`remove:${id}`, `/${encodeURIComponent(id)}`, { method: 'DELETE' });
}
function raceTor() {
  return mutate('tor', '/tor/race', { method: 'POST', body: {} });
}
function updateSettings(patch) {
  return mutate('settings', '/settings', { method: 'POST', body: patch });
}

export function useProxyPool() {
  return {
    snapshot,
    status,
    error,
    busy,
    refresh,
    startPolling,
    stopPolling,
    addProxies,
    harvest,
    rotate,
    select,
    testEntry,
    removeEntry,
    raceTor,
    updateSettings,
  };
}
