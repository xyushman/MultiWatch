import { computed, ref, watch } from 'vue';

/**
 * Per-screen proxy client for dedicated single-video browser windows.
 *
 * Launch a window with `?screen=N` (1..60), e.g.
 *   http://127.0.0.1:8787/?v=yt:VIDEO_ID&screens=1&screen=3
 * and start Chrome/Edge for that window with its own proxy bridge port:
 *   --proxy-server=http://127.0.0.1:(8900 + N - 1) --user-data-dir=<per-window>
 * (scripts/start-multiwatch.ps1 -ScreenWindows N does this for you).
 *
 * Lifecycle:
 *   attach  -> POST /api/proxies/screen/N/attach  { videoKey }
 *              starts that window's private bridge, assigns a pool proxy, and
 *              seeds the current video key WITHOUT rotating.
 *   change  -> POST /api/proxies/screen/N/change  { videoKey }
 *              sent only when this window's video really changes. The server
 *              ignores the same key, enforces a short cooldown per screen and
 *              rotates only this screen's proxy. The response releases the
 *              iframe gate so the new video loads once, through the new
 *              proxy - no double loads and no rotation on reloads.
 *
 * Watch-time guard: nothing here rotates on a reload, on pausing, on a
 * rotation timer tick or on an iframe remount. Only a new video key does.
 */

const MAX_SCREENS = 60;

function readScreenNumber() {
  if (typeof window === 'undefined') return null;
  try {
    const raw = new URL(window.location.href).searchParams.get('screen');
    if (raw === null || raw === '') return null;
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 1 && n <= MAX_SCREENS) return n;
    return null;
  } catch {
    return null;
  }
}

function readScreenMode() {
  if (typeof window === 'undefined') return 'rotate';
  try {
    const raw = new URL(window.location.href).searchParams.get('screenMode');
    return raw === 'cycle' ? 'cycle' : 'rotate';
  } catch {
    return 'rotate';
  }
}

export function videoKeyFor(video) {
  if (!video || typeof video !== 'object') return '';
  const type = typeof video.type === 'string' ? video.type : '';
  const subtype = video.subtype ? `:${video.subtype}` : '';
  const id = video.sourceId ?? video.id ?? '';
  if (!type && !id) return '';
  return `${type}${subtype}:${id}`;
}

function windowKeyFor(store) {
  const list = store?.videos || [];
  if (!list.length) return '';
  const keys = [...new Set(list.map(videoKeyFor).filter(Boolean))].sort();
  return keys.join('|').slice(0, 200);
}

const screenNumber = ref(readScreenNumber());
const screenMode = ref(readScreenMode());

const status = ref(screenNumber.value ? 'idle' : 'inactive');
// idle | attaching | attached | unavailable | error | inactive
const error = ref(null);
const bridge = ref(null);
const assignment = ref(null);
const lastChange = ref(null);
const log = ref([]);
const rotatingNow = ref(false);

// Gate: while false (or while activeKey still names the previous video) the
// panel shows "Switching proxy…" instead of mounting an iframe through the
// wrong route. A pool failure always opens the gate - playback never blocks
// on the proxy API.
const gateReady = ref(!screenNumber.value);
const activeKey = ref('');
const singleVideo = ref(true);

let storeRef = null;
let lastServerKey = '';
let started = false;
let flushPromise = null;
let queuedKey = null;
let watcherBound = false;
let lastLoggedError = '';

function poolError(message, extra = {}) {
  return Object.assign(new Error(message), extra);
}

function pushLog(message, kind = 'info') {
  log.value.unshift({ at: Date.now(), message, kind });
  if (log.value.length > 20) log.value.length = 20;
}

async function postScreen(action, body, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response;
    try {
      response = await fetch(`/api/proxies/screen/${screenNumber.value}/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body || {}),
        cache: 'no-store',
        credentials: 'same-origin',
        signal: controller.signal,
      });
    } catch (err) {
      if (err?.name === 'AbortError') {
        throw poolError(`Proxy API timed out (${Math.round(timeoutMs / 1000)}s).`, { timeout: true });
      }
      throw poolError('Proxy server is not reachable.', { unavailable: true });
    }
    let data = null;
    try {
      data = await response.json();
    } catch { /* non-JSON */ }
    if (!response.ok) {
      const blocked = response.status === 401
        || (response.status === 403 && ['local_only', 'admin_not_configured'].includes(data?.code));
      let message = data?.error || `Proxy API failed (HTTP ${response.status}).`;
      if (response.status === 401) {
        message = 'Admin sign-in required — open Settings → Proxy pool and sign in to use a pool proxy.';
      } else if (blocked) {
        message = 'Proxy pool is locked to the server (set MULTIWATCH_ADMIN_TOKEN to manage it remotely).';
      }
      const extra = {};
      if (response.status === 404 || response.status === 501 || blocked) extra.unavailable = true;
      if (blocked) extra.authRequired = true;
      throw poolError(message, extra);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

function screenAssignment() {
  return assignment.value || null;
}

function assignmentLabel(card = screenAssignment()) {
  if (!card) return 'unassigned';
  if (card.kind === 'direct') return 'direct';
  if (card.kind === 'tor') return 'Tor';
  const entry = card.entry || {};
  if (entry.exitIp) return `exit ${entry.exitIp}`;
  if (entry.title) return entry.title;
  if (card.id) return card.id;
  return 'unassigned';
}

function markFailure(err, { logMessage = true } = {}) {
  const message = err?.message || String(err);
  error.value = message;
  if (err?.unavailable) {
    status.value = 'unavailable';
  } else {
    status.value = 'error';
  }
  if (logMessage && message !== lastLoggedError) {
    lastLoggedError = message;
    pushLog(`Screen proxy: ${message}`, 'error');
  }
}

function settleKey(key) {
  activeKey.value = key;
}

function applyAssignment(card) {
  if (card && typeof card === 'object') assignment.value = card;
}

function bindWatcher() {
  if (watcherBound || !storeRef) return;
  watcherBound = true;
  watch(
    () => windowKeyFor(storeRef),
    (next, prev) => {
      singleVideo.value = (storeRef?.videos?.length || 0) <= 1;
      if (!next) {
        // Video removed: nothing to route and nothing to rotate.
        queuedKey = null;
        activeKey.value = '';
        return;
      }
      if (next === prev) return;
      if (status.value === 'unavailable') {
        // Static/cloud deployment: let the new video play without a pool.
        settleKey(next);
        return;
      }
      // Hold the iframe gate on the previous key while the server rotates this
      // screen's proxy, then release it for the new video.
      queueChange(next);
    },
  );
}

function queueChange(key) {
  queuedKey = key;
  if (flushPromise) return flushPromise;
  flushPromise = (async () => {
    try {
      while (queuedKey) {
        const next = queuedKey;
        queuedKey = null;
        if (!next) continue;
        if (next === lastServerKey) {
          settleKey(next);
          continue;
        }
        await sendChange(next);
      }
    } finally {
      flushPromise = null;
      if (queuedKey) queueChange(queuedKey);
    }
  })();
  return flushPromise;
}

async function sendChange(key) {
  try {
    const data = await postScreen('change', { videoKey: key, mode: screenMode.value }, 45000);
    const change = data?.change || {};
    lastChange.value = change;
    lastServerKey = change.videoKey || key;
    applyAssignment(change.assignment);
    status.value = 'attached';
    error.value = null;
    lastLoggedError = '';

    if (change.rotated) {
      const ip = change.to?.exitIp || change.assignment?.exitIp || null;
      const place = change.to?.exitPlace ? ` (${change.to.exitPlace})` : '';
      pushLog(`Video changed → new proxy${ip ? `, exit ${ip}` : ''}${place}`);
      if (change.exitChanged === false) {
        pushLog('New endpoint shares the previous exit IP (free pool overlap).');
      }
    } else if (change.reason === 'cooldown') {
      pushLog('Video changed quickly — kept current proxy (rate guard).');
    } else if (change.reason === 'fixed-route') {
      pushLog('Video changed — screen proxy is pinned, not rotated.');
    } else if (change.reason === 'no-alternative') {
      pushLog('Video changed — no other usable proxy in the pool.');
    } else if (change.reason && change.reason !== 'same-video') {
      pushLog(`Video changed — proxy not rotated (${change.reason}).`);
    }
  } catch (err) {
    markFailure(err);
    // Never leave the window blank because the pool is unreachable.
    lastServerKey = key;
  } finally {
    settleKey(key);
  }
}

/**
 * Attach this window (if it is a `?screen=N` window). Safe to call once from
 * App.vue onMounted; a no-op for the normal multi-panel wall.
 */
async function initScreenProxy(store) {
  if (!screenNumber.value || started) return false;
  started = true;
  storeRef = store;
  singleVideo.value = (store?.videos?.length || 0) <= 1;
  const initial = windowKeyFor(store);
  activeKey.value = initial;
  status.value = 'attaching';

  try {
    const data = await postScreen('attach', { videoKey: initial || null }, 12000);
    const attach = data?.attach || {};
    bridge.value = attach.bridge || null;
    applyAssignment(attach.assignment || data?.screens?.list?.[screenNumber.value - 1]);
    lastServerKey = attach.videoKey ?? initial;
    // If the server still has a different key, keep the gate closed until the
    // change signal rotates this screen's proxy for the new video.
    if (attach.videoKey) activeKey.value = attach.videoKey;
    status.value = 'attached';
    error.value = null;
    gateReady.value = true;
    pushLog(
      `Screen ${screenNumber.value} attached · ${assignmentLabel()}`
      + `${bridge.value?.port ? ` · bridge :${bridge.value.port}` : ''}`,
    );
    bindWatcher();
    const nowKey = windowKeyFor(store);
    if (nowKey && nowKey !== lastServerKey) queueChange(nowKey);
    return true;
  } catch (err) {
    markFailure(err);
    gateReady.value = true; // pool missing: let the video play anyway
    activeKey.value = windowKeyFor(store);
    if (!err?.unavailable) bindWatcher();
    return false;
  }
}

/** Manual / rotation-timer rotation for this screen only. */
async function rotateScreenNow(reason = 'manual') {
  if (!screenNumber.value || rotatingNow.value) return null;
  rotatingNow.value = true;
  try {
    const data = await postScreen('rotate', { reason }, 15000);
    const rotation = data?.rotation || {};
    applyAssignment(rotation.assignment || data?.screens?.list?.[screenNumber.value - 1]);
    if (rotation.changed) {
      const ip = rotation.to?.exitIp || rotation.assignment?.exitIp || null;
      pushLog(`Proxy rotated${ip ? ` → exit ${ip}` : ''}${reason ? ` (${reason})` : ''}`);
    } else if (rotation.reason === 'fixed-route') {
      pushLog('Proxy is pinned (direct/Tor); not rotated.');
    } else if (rotation.reason === 'no-alternative') {
      pushLog('No other usable proxy in the pool.');
    }
    status.value = 'attached';
    error.value = null;
    return rotation;
  } catch (err) {
    markFailure(err);
    return null;
  } finally {
    rotatingNow.value = false;
  }
}

const isScreenWindow = computed(() => screenNumber.value !== null);
const statusLabel = computed(() => {
  if (!screenNumber.value) return 'Wall';
  if (status.value === 'idle' || status.value === 'attaching') return 'Attaching proxy…';
  if (status.value === 'unavailable') return 'Proxy pool unavailable';
  if (status.value === 'error') return `Proxy error: ${error.value || 'unknown'}`;
  return `Screen ${screenNumber.value} · ${assignmentLabel()}`;
});

export function useScreenProxy() {
  return {
    screenNumber,
    screenMode,
    status,
    error,
    bridge,
    assignment,
    lastChange,
    log,
    rotatingNow,
    gateReady,
    activeKey,
    singleVideo,
    isScreenWindow,
    statusLabel,
    init: initScreenProxy,
    rotateNow: rotateScreenNow,
  };
}

/** 1-based screen number for `?screen=N` windows, otherwise null. */
export function getScreenNumber() {
  return screenNumber.value;
}
