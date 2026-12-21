import { ref } from 'vue';
import { getScreenNumber } from './useScreenProxy.js';

/**
 * Client half of server-side background playback.
 *
 * Two modes, chosen from the page URL:
 *   * normal client tab/window:
 *       fetches GET /api/playback before the wall mounts. When a panel mirrors
 *       a background worker's video, the iframe is created with the worker's
 *       live position (`start=`) and remounted whenever the server replays
 *       after a per-screen proxy cycle. Closing this tab has no effect on the
 *       worker; opening it again attaches to the current position.
 *   * background worker page (`?bg=1&bgSession=...&screen=N&resumeAt=S`):
 *       does not poll; VideoPanel starts at `resumeAt` and the separate worker
 *       reporter posts live position/phase to /api/playback/report.
 *
 * If the server does not expose /api/playback (Vercel/serverless, older
 * server, network failure) every helper degrades to "not managed" and the app
 * behaves exactly like before.
 */

function readPlaybackParams() {
  const empty = { worker: false, screen: null, session: '', resumeAt: 0 };
  if (typeof window === 'undefined') return empty;
  try {
    const params = new URLSearchParams(window.location.search);
    if (params.get('bg') !== '1') return empty;
    const screen = Number(params.get('screen'));
    const session = String(params.get('bgSession') || '').trim().slice(0, 64);
    const resumeAt = Math.max(0, Math.min(24 * 3600, Math.floor(Number(params.get('resumeAt')) || 0)));
    if (!Number.isInteger(screen) || screen < 1 || screen > 60 || !session) return empty;
    return { worker: true, screen, session, resumeAt };
  } catch {
    return empty;
  }
}

const playbackParams = readPlaybackParams();
const isWorker = playbackParams.worker;

// Client-visible server state (module-level so every component shares it).
const ready = ref(isWorker);
const available = ref(false);
const serverEnabled = ref(false);
const serverVideo = ref(null); // { type, sourceId, key }
const serverScreens = ref([]); // worker records from GET /api/playback
const serverEpoch = ref(0);
const fetchedAt = ref(0);
const lastError = ref(null);
const serverSnapshot = ref(null);

let storeRef = null;
let started = false;
let inFlight = null;
let pollTimer = null;
let visibilityBound = false;
let lastSyncKey = '';
let syncInFlight = null;

function applySnapshotData(data) {
  if (!data || typeof data !== 'object') return;
  available.value = true;
  lastError.value = null;
  serverSnapshot.value = data;
  serverEnabled.value = data.enabled === true
    && data.configured !== false
    && Boolean(data.video?.key)
    && data.browser?.available !== false;
  serverVideo.value = data.video && typeof data.video === 'object'
    ? { type: data.video.type || 'youtube', sourceId: data.video.sourceId || '', key: data.video.key || '' }
    : null;
  serverScreens.value = Array.isArray(data.workers) ? data.workers : [];
  serverEpoch.value = Math.max(0, Math.round(Number(data.replayEpoch) || 0));
  fetchedAt.value = Date.now();
}

function resetSnapshotData() {
  available.value = false;
  serverEnabled.value = false;
  serverVideo.value = null;
  serverScreens.value = [];
  serverSnapshot.value = null;
  serverEpoch.value = 0;
}

function videoKeyOf(videoOrKey) {
  if (typeof videoOrKey === 'string') return videoOrKey;
  const v = videoOrKey;
  if (!v || typeof v !== 'object') return '';
  const type = typeof v.type === 'string' ? v.type : '';
  const sourceId = v.sourceId ?? v.id ?? '';
  if (!type || !sourceId) return '';
  return `${type}:${sourceId}`;
}

/**
 * Background workers always use screen N's dedicated bridge. A normal client
 * on the multi-panel wall maps panel 0 -> worker 1, panel 1 -> worker 2, ...
 * A dedicated `?screen=N` window maps its only panel to worker N.
 */
function mappedScreenIndex(panelIndex) {
  const dedicated = getScreenNumber();
  if (dedicated) return dedicated - 1;
  const i = Number(panelIndex);
  return Number.isInteger(i) && i >= 0 ? i : 0;
}

function screenCardAt(screenIndex) {
  return serverScreens.value.find((s) => s && s.index === screenIndex) || null;
}

async function refresh({ initial = false } = {}) {
  if (isWorker) {
    ready.value = true;
    return;
  }
  if (inFlight) return inFlight;
  inFlight = (async () => {
    const controller = new AbortController();
    const timeoutMs = initial ? 2500 : 4000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch('/api/playback', {
        method: 'GET',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`playback API returned ${response.status}`);
      const data = await response.json();
      if (!data || typeof data !== 'object') throw new Error('invalid playback snapshot');
      applySnapshotData(data);
    } catch (err) {
      lastError.value = err?.name === 'AbortError' ? 'playback API timed out' : (err?.message || String(err));
      if (initial) resetSnapshotData();
    } finally {
      clearTimeout(timer);
      ready.value = true;
      inFlight = null;
    }
  })();
  return inFlight;
}

function onVisibility() {
  if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
    refresh().catch(() => {});
  }
}

function startPolling() {
  if (started) return;
  started = true;
  pollTimer = setInterval(() => { refresh().catch(() => {}); }, 2000);
  if (typeof document !== 'undefined' && !visibilityBound) {
    document.addEventListener('visibilitychange', onVisibility);
    visibilityBound = true;
  }
}

/**
 * Call once from App.vue onMounted, before the video grid mounts. For a normal
 * client this waits for the first playback snapshot (bounded to ~2.5s).
 */
export async function initBackgroundSync(store) {
  storeRef = store || storeRef;
  if (isWorker) {
    ready.value = true;
    return { worker: true, available: false, enabled: false };
  }
  await refresh({ initial: true });
  startPolling();
  return { worker: false, available: available.value, enabled: serverEnabled.value };
}

/** True when this panel should mirror a background worker for its video. */
export function isManagedBackgroundView(panelIndex, videoOrKey) {
  if (isWorker) return false;
  if (!serverEnabled.value || !serverVideo.value) return false;
  const key = videoKeyOf(videoOrKey);
  if (!key || key !== serverVideo.value.key) return false;
  const idx = mappedScreenIndex(panelIndex);
  if (idx < 0) return false;
  return Boolean(screenCardAt(idx));
}

/** True while the first background snapshot is still being fetched. */
export function isBackgroundViewWaiting(_panelIndex, _videoOrKey) {
  if (isWorker) return false;
  return !ready.value;
}

/**
 * Whole-second start offset for a freshly created iframe.
 *   * worker page: URL `resumeAt` on the first mount only (loopEpoch 0)
 *   * client mirroring background: worker's live position right now
 */
export function backgroundStartAt(panelIndex, videoOrKey, { workerFirst = false } = {}) {
  if (isWorker) {
    if (!workerFirst) return 0;
    const idx = mappedScreenIndex(panelIndex);
    if (idx !== playbackParams.screen - 1) return 0;
    return playbackParams.resumeAt > 0 ? playbackParams.resumeAt : 0;
  }
  if (!isManagedBackgroundView(panelIndex, videoOrKey)) return 0;
  const card = screenCardAt(mappedScreenIndex(panelIndex));
  const pb = card?.playback;
  if (!pb) return 0;
  let position = Number.isFinite(Number(pb.position)) ? Number(pb.position) : 0;
  const playing = pb.playerState === 1 && pb.phase !== 'cycling' && pb.phase !== 'retrying';
  if (playing) {
    const age = Math.max(0, (Date.now() - fetchedAt.value) / 1000);
    position += Math.min(age, 5);
  }
  if (pb.duration > 0) position = Math.min(position, pb.duration);
  if (position < 1) return 0;
  // Never request a start at/after the end: the player would open finished.
  if (pb.duration > 0 && position >= pb.duration - 0.5) {
    return Math.max(0, Math.floor(pb.duration - 1));
  }
  return Math.max(1, Math.floor(position));
}

/** Replay epoch for a mirrored panel; bumps after that worker's proxy cycle. */
export function backgroundEpochFor(panelIndex, videoOrKey) {
  if (isWorker) return 0;
  if (!isManagedBackgroundView(panelIndex, videoOrKey)) return 0;
  const card = screenCardAt(mappedScreenIndex(panelIndex));
  // The global epoch covers video/config changes; screenEpoch covers this
  // worker's own replay so one screen rotating never remounts the others.
  return `${serverEpoch.value}.${Number(card?.screenEpoch) || 0}`;
}

/**
 * Adopt the wall that the server's background workers are actually playing.
 * A newly opened tab (empty localStorage, another device, or after the
 * operator set MW_VIDEO) then shows one mirrored panel per worker, each
 * attaching to that worker's live position instead of a blank or stale wall.
 * Returns true when the local store changed.
 */
export function adoptBackgroundVideo(store) {
  if (isWorker || !store || !serverEnabled.value || !serverVideo.value || !serverSnapshot.value) return false;
  const id = serverVideo.value.sourceId;
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(id)) return false;
  const screens = Math.max(1, Math.min(60, Math.round(Number(serverSnapshot.value.screens) || 1)));
  const videos = Array.isArray(store.videos) ? store.videos : [];
  const source = { type: 'youtube', sourceId: id, subtype: null };
  const already = store.mirrorMode === true
    && store.screenCount === screens
    && store.mirrorSource?.type === 'youtube'
    && store.mirrorSource?.sourceId === id
    && videos.length === screens
    && videos.every((v) => v.type === 'youtube' && v.sourceId === id);
  if (already) return false;
  return Boolean(store.adoptBackgroundVideo?.(source, screens));
}

function backgroundTargetFor(store) {
  if (!store) return null;
  const videos = Array.isArray(store.videos) ? store.videos : [];
  if (videos.length === 0) return null;
  const count = Math.max(1, Math.round(Number(store.screenCount) || 1));
  const first = videos[0];
  if (first.type !== 'youtube') return null;
  if (store.mirrorMode) {
    if (videos.length !== count) return null;
    if (videos.some((v) => v.type !== 'youtube' || v.sourceId !== first.sourceId)) return null;
  } else if (videos.length !== 1) {
    return null;
  }
  return {
    video: `youtube:${first.sourceId}`,
    screens: store.mirrorMode ? count : 1,
  };
}

async function playbackPost(pathname, body) {
  const response = await fetch(pathname, {
    method: 'POST',
    cache: 'no-store',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  let data = null;
  try { data = await response.json(); } catch { /* non-JSON */ }
  if (!response.ok) {
    const err = new Error(data?.error || `playback API returned ${response.status}`);
    err.status = response.status;
    throw err;
  }
  return data;
}

/**
 * Push the local loop wall to the server so background workers start/update,
 * or adopt the server's wall when it is already enabled. Loop mode on the
 * main wall (or a single-video URL with loop=1) owns background config; a
 * dedicated ?screen=N window only consumes it.
 */
export async function syncBackgroundForStore(store, loopState, { adopt = true, push = true } = {}) {
  if (isWorker || !store) return false;
  const loop = loopState || {};
  const enabled = Boolean(loop.enabled);
  if (getScreenNumber() !== null) {
    if (adopt) adoptBackgroundVideo(store);
    return false;
  }
  if (!enabled) {
    if (adopt) adoptBackgroundVideo(store);
    return false;
  }
  const target = backgroundTargetFor(store);
  if (!target) return false;
  const proxyCount = Math.max(1, Math.min(25, Math.round(Number(loop.proxyCount) || 15)));
  const retrySeconds = Math.max(5, Math.min(600, Math.round(Number(loop.retrySeconds) || 15)));
  const snap = serverSnapshot.value;
  if (serverEnabled.value && snap
    && snap.video?.key === target.video
    && snap.screens === target.screens
    && snap.proxyCount === proxyCount
    && snap.retrySeconds === retrySeconds) {
    return false;
  }
  if (!push) return false;
  const key = [target.video, target.screens, proxyCount, retrySeconds].join('|');
  if (key === lastSyncKey && syncInFlight) return syncInFlight;
  lastSyncKey = key;
  syncInFlight = (async () => {
    try {
      const data = await playbackPost('/api/playback/config', {
        enabled: true,
        video: target.video,
        screens: target.screens,
        proxyCount,
        retrySeconds,
      });
      applySnapshotData(data);
      return true;
    } catch (err) {
      lastSyncKey = '';
      // A missing playback API (Vercel/serverless) or a required admin
      // sign-in is not a local wall failure; battery-free local playback stays.
      if (err?.status && err.status !== 404 && err.status !== 401) {
        lastError.value = err.message;
      }
      return false;
    } finally {
      syncInFlight = null;
    }
  })();
  return syncInFlight;
}

/**
 * Turn server background playback off (Clear All, or loop mode switched off)
 * only when this page owns the wall. Dedicated ?screen=N windows leave the
 * server wall alone.
 */
export async function disableBackgroundPlayback() {
  if (isWorker || getScreenNumber() !== null) return false;
  if (!serverEnabled.value) return false;
  try {
    const data = await playbackPost('/api/playback/config', { enabled: false });
    applySnapshotData(data);
    lastSyncKey = '';
    return true;
  } catch (err) {
    if (err?.status && err.status !== 404 && err.status !== 401) lastError.value = err.message;
    return false;
  }
}

/**
 * Used by useLoopMode to avoid double-cycling when the server background
 * worker already owns rotation for this page's video.
 */
export function isCurrentViewManaged() {
  if (isWorker) return false;
  const video = storeRef?.videos?.[0];
  if (!video) return false;
  return isManagedBackgroundView(0, video);
}

export function getWorkerParams() {
  return { ...playbackParams };
}

export function isBackgroundWorkerPage() {
  return isWorker;
}

export function useBackgroundSync() {
  return {
    isWorker,
    ready,
    available,
    enabled: serverEnabled,
    video: serverVideo,
    screens: serverScreens,
    snapshot: serverSnapshot,
    epoch: serverEpoch,
    fetchedAt,
    lastError,
    refresh,
    isManagedView: isManagedBackgroundView,
    isViewWaiting: isBackgroundViewWaiting,
    startAt: backgroundStartAt,
    epochFor: backgroundEpochFor,
    isCurrentViewManaged,
    workerParams: playbackParams,
  };
}
