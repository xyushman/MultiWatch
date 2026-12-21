import { ref } from 'vue';

/**
 * Client for the proxy pool API (/api/proxies).
 *
 * Served by the bundled Node server (`npm run serve` or Docker):
 *   * On the same machine / container the pool is open (local loopback).
 *   * On a remote deployment (Fly, VPS, Docker port) same-origin browsers
 *     manage the pool directly with no token. If the server sets
 *     MULTIWATCH_ADMIN_TOKEN, Settings -> Proxy pool asks for that token and
 *     exchanges it for an HttpOnly, SameSite=Strict session cookie; the token
 *     is never stored in the page.
 *   * Serverless/static deployments have no API: the pool reports "unavailable"
 *     rather than pretending to route traffic.
 *
 * While the proxy panel is open the snapshot is polled every 1.5s so harvest
 * progress, verification results and auto-switch changes appear live.
 */

const API = '/api/proxies';
const AUTH_API = '/api/auth';
const POLL_MS = 1500;

const emptyAuth = () => ({
  configured: false,
  authenticated: false,
  local: false,
  access: false,
  loaded: false,
});

const snapshot = ref(null);
const status = ref('idle'); // idle | loading | ready | auth | locked | unavailable | error
const error = ref(null);
const busy = ref('');
const auth = ref(emptyAuth());

const pollers = new Set();
let pollTimer = null;
let pollInFlight = false;
let refreshSeq = 0;

function poolError(message, extra = {}) {
  return Object.assign(new Error(message), extra);
}

async function parseJson(response) {
  const contentType = response.headers.get('content-type') || '';
  if (!contentType.includes('json')) return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function api(path, { method = 'GET', body } = {}) {
  let response;
  try {
    response = await fetch(`${API}${path}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: 'no-store',
      credentials: 'same-origin',
    });
  } catch {
    throw poolError('Proxy server is not reachable. Start it with `npm run serve` or check the deployment.', { unavailable: true });
  }

  const data = await parseJson(response);

  if (!response.ok) {
    if (response.status === 404 || response.status === 501) {
      throw poolError('Proxy pool is not available on this deployment. Run the bundled server (`npm run serve` or Docker) to use proxy routing.', { unavailable: true });
    }
    if (response.status === 401) {
      throw poolError(data?.error || 'Admin sign-in required to manage the proxy pool.', {
        unauthorized: true,
        code: data?.code || 'admin_required',
      });
    }
    if (response.status === 403 && data?.code === 'local_only') {
      throw poolError(data.error || 'Proxy pool access was blocked for this origin.', { localOnly: true, code: 'local_only' });
    }
    if (response.status === 403 && data?.code === 'admin_not_configured') {
      throw poolError(data.error || 'Proxy pool access was blocked by server configuration.', { notConfigured: true, code: 'admin_not_configured' });
    }
    if (response.status === 403 && data?.code === 'cross_site_blocked') {
      throw poolError(data.error || 'Request blocked: sign in again from this site.', { crossSite: true, code: 'cross_site_blocked' });
    }
    throw poolError(data?.error || `Proxy pool request failed (HTTP ${response.status}).`, {
      status: response.status,
      code: data?.code,
      retryAfterSeconds: data?.retryAfterSeconds,
    });
  }
  if (!data || data.available !== true) {
    throw poolError('Proxy pool is not available on this deployment. Run the bundled server (`npm run serve` or Docker) to use proxy routing.', { unavailable: true });
  }
  return data;
}

function applyAuthFailure(err) {
  if (err?.localOnly) {
    snapshot.value = null;
    status.value = 'locked';
    auth.value = { ...emptyAuth(), configured: false, loaded: true };
    return true;
  }
  if (err?.unauthorized) {
    snapshot.value = null;
    status.value = 'auth';
    auth.value = { configured: true, authenticated: false, local: false, access: false, loaded: true };
    return true;
  }
  if (err?.notConfigured) {
    snapshot.value = null;
    status.value = 'locked';
    auth.value = { ...emptyAuth(), loaded: true };
    return true;
  }
  if (err?.crossSite) {
    snapshot.value = null;
    status.value = 'auth';
    auth.value = { ...auth.value, authenticated: false, access: false, configured: true, loaded: true };
    return true;
  }
  return false;
}

async function checkAuth() {
  try {
    const response = await fetch(`${AUTH_API}/status`, {
      cache: 'no-store',
      credentials: 'same-origin',
    });
    if (!response.ok) {
      auth.value = { ...emptyAuth(), loaded: true };
      return auth.value;
    }
    const data = await parseJson(response);
    auth.value = { ...emptyAuth(), ...(data || {}), loaded: true };
  } catch {
    auth.value = { ...emptyAuth(), loaded: true };
  }
  return auth.value;
}

async function refresh({ auto = false } = {}) {
  if (!snapshot.value && status.value !== 'auth' && status.value !== 'locked') {
    status.value = 'loading';
  }
  const seq = ++refreshSeq;
  try {
    if (!auth.value.loaded) await checkAuth();
    const data = await api(auto ? '?auto=1' : '');
    if (seq !== refreshSeq) return snapshot.value;
    snapshot.value = data;
    status.value = 'ready';
    error.value = null;
    if (!auth.value.local && !auth.value.authenticated) {
      // Local loopback requests succeed without a session; remember that so
      // the modal can still offer Sign out when an admin token is configured.
      auth.value = { ...auth.value, access: true, loaded: true };
    }
  } catch (err) {
    if (seq !== refreshSeq) return snapshot.value;
    error.value = err?.message || String(err);
    if (applyAuthFailure(err)) return null;
    status.value = err?.unavailable ? 'unavailable' : 'error';
    if (err?.unavailable) snapshot.value = snapshot.value || null;
  }
  return snapshot.value;
}

async function login(token) {
  let response;
  try {
    response = await fetch(`${AUTH_API}/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
      cache: 'no-store',
      credentials: 'same-origin',
    });
  } catch {
    throw poolError('Server is not reachable. Check the deployment and try again.', { unavailable: true });
  }
  const data = await parseJson(response);
  if (!response.ok) {
    throw poolError(data?.error || `Sign-in failed (HTTP ${response.status}).`, {
      status: response.status,
      code: data?.code,
      retryAfterSeconds: data?.retryAfterSeconds,
    });
  }
  auth.value = {
    configured: true,
    authenticated: true,
    local: Boolean(data?.local),
    access: true,
    loaded: true,
  };
  error.value = null;
  await refresh();
  return data;
}

async function logout() {
  try {
    await fetch(`${AUTH_API}/logout`, {
      method: 'POST',
      cache: 'no-store',
      credentials: 'same-origin',
    });
  } catch { /* already signed out / unreachable */ }
  snapshot.value = null;
  pollInFlight = false;
  await checkAuth();
  if (auth.value.access) {
    status.value = 'idle';
    await refresh();
  } else {
    status.value = auth.value.configured ? 'auth' : 'locked';
  }
}

// Reference-counted so the settings modal and the pool modal (both alive
// during the hand-off) do not stop each other's timer.
function startPolling(owner = 'default') {
  pollers.add(owner);
  if (pollTimer) return;
  pollTimer = setInterval(() => {
    if (pollInFlight || busy.value) return;
    if (status.value === 'auth' || status.value === 'locked') return;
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
    if (!applyAuthFailure(err) && err?.unavailable) {
      status.value = 'unavailable';
    }
    error.value = err?.message || String(err);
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
    auth,
    refresh,
    checkAuth,
    login,
    logout,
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
