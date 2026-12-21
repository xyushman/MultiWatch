import { computed, ref, watch } from 'vue';
import { getScreenNumber } from './useScreenProxy.js';
import { isCurrentViewManaged, syncBackgroundForStore } from './useBackgroundSync.js';

/**
 * 24/7 loop mode.
 *
 * Plays the wall's single video. When the YouTube player reports the video
 * finished (playerState 0 / onStateChange 0), the page asks the local proxy
 * pool to verify `proxyCount` fresh live proxies and switch egress to a
 * different exit (`POST /api/proxies/cycle`). On success the player iframe is
 * remounted and the video plays again through the new route. On failure the
 * cycle is retried after `retrySeconds` (with backoff) until it succeeds.
 *
 * Requires the bundled Node server (`npm run serve` or `npm run wall:pool`)
 * for the proxy pool API and localhost bridge. Headless/VPS launch
 * instructions live in deploy/altare.md + Loop mode settings.
 *
 * Enabled/params persist in localStorage and can be forced from a URL:
 *   ?loop=1&loopProxies=15&loopRetry=15
 */

const STORAGE_KEY = 'multiwatch_loop';
const MAX_LOG = 40;
const LOOP_PARAM = 'loop';
const PROXIES_PARAM = 'loopProxies';
const RETRY_PARAM = 'loopRetry';

function clampInt(value, min, max, fallback) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function loadConfig() {
  const defaults = { enabled: false, proxyCount: 15, retrySeconds: 15 };
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    if (!raw || typeof raw !== 'object') return defaults;
    return {
      enabled: raw.enabled === true,
      proxyCount: clampInt(raw.proxyCount, 1, 25, defaults.proxyCount),
      retrySeconds: clampInt(raw.retrySeconds, 5, 600, defaults.retrySeconds),
    };
  } catch {
    return defaults;
  }
}

function persistConfig(cfg) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  } catch { /* storage unavailable */ }
}

function readUrlOverrides() {
  if (typeof window === 'undefined') return {};
  try {
    const params = new URLSearchParams(window.location.search);
    const out = {};
    if (params.get(LOOP_PARAM) === '1') out.enabled = true;
    if (params.get(LOOP_PARAM) === '0') out.enabled = false;
    if (params.has(PROXIES_PARAM)) out.proxyCount = clampInt(params.get(PROXIES_PARAM), 1, 25, 15);
    if (params.has(RETRY_PARAM)) out.retrySeconds = clampInt(params.get(RETRY_PARAM), 5, 600, 15);
    return out;
  } catch {
    return {};
  }
}

const saved = loadConfig();
const enabled = ref(saved.enabled);
const proxyCount = ref(saved.proxyCount);
const retrySeconds = ref(saved.retrySeconds);

// Runtime state (in-memory per page load).
const phase = ref('idle'); // idle | waiting | cycling | retrying | unsupported
const detail = ref('Loop mode is off.');
const loopEpoch = ref(0); // bumped after each successful proxy switch to remount the player
const cycles = ref(0);
const failures = ref(0);
const lastCycleAt = ref(null);
const lastResult = ref(null);
const log = ref([]);
// Latest player telemetry reported by the YouTube iframe API. The background
// worker reporter forwards this so reopened tabs can resume at the live
// position. Kept as a plain object ref (not per-field) to avoid flooding.
const playerInfo = ref({ currentTime: 0, duration: 0, playerState: null, at: 0 });

let initialized = false;
let storeRef = null;
let attachTimer = null;
let retryTimer = null;
let running = false;
let awaitingReplay = false;
let awaitingReplaySince = 0;
// A remounted player must actually start playing through the new proxy; if it
// stays on YouTube's initial unstarted state, rotate again instead of hanging.
const REPLAY_START_TIMEOUT_MS = 30_000;
const INITIAL_START_TIMEOUT_MS = 30_000;
// Once the video has started, a dead proxy or a stuck YouTube stream can leave
// the player frozen (playerState -1/3 or a currentTime that never advances).
// Treat that like a failed replay and rotate instead of hanging forever.
const STALL_TIMEOUT_MS = 30_000;
let playerWaitSince = Date.now();
let lastProgressTime = -1;
let lastProgressAt = Date.now();
let currentIframe = null;
let frameKey = '';
let frameHeard = false;
let seenPlaying = false;
let messageBound = false;
let lastEventAt = 0;

function pushLog(text, level = 'info') {
  log.value = [...log.value.slice(-(MAX_LOG - 1)), { at: Date.now(), level, text }];
}

function setWaiting(detailText) {
  if (!enabled.value) return;
  phase.value = 'waiting';
  detail.value = detailText;
}

function evaluateTarget() {
  if (!enabled.value) {
    phase.value = 'idle';
    detail.value = 'Loop mode is off.';
    return false;
  }
  const list = storeRef?.videos || [];
  if (!list.length) {
    phase.value = 'waiting';
    detail.value = 'Waiting for a video to be attached.';
    return false;
  }
  if (list.length !== 1) {
    phase.value = 'unsupported';
    detail.value = `Loop mode needs a single video (currently ${list.length}).`;
    return false;
  }
  if (list[0].type !== 'youtube') {
    phase.value = 'unsupported';
    detail.value = 'End-of-video detection is available for YouTube embeds only.';
    return false;
  }
  if (phase.value === 'unsupported') {
    phase.value = 'waiting';
    detail.value = 'Waiting for the video to end…';
  } else if (phase.value === 'idle') {
    phase.value = 'waiting';
    detail.value = 'Waiting for the video to end…';
  }
  return true;
}

async function callCycle() {
  const screen = getScreenNumber();
  const endpoint = screen
    ? `/api/proxies/screen/${screen}/cycle`
    : '/api/proxies/cycle';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 90000);
  try {
    let response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ count: proxyCount.value }),
        cache: 'no-store',
        credentials: 'same-origin',
        signal: controller.signal,
      });
    } catch {
      throw new Error('Proxy server is not reachable — check the deployment or run `npm run serve`.');
    }
    let data = null;
    try {
      data = await response.json();
    } catch { /* non-JSON */ }
    if (!response.ok) {
      if (response.status === 401) {
        throw new Error('Admin sign-in required — open Settings → Proxy pool and sign in, then retry.');
      }
      if (response.status === 403 && data?.code === 'cross_site_blocked') {
        throw new Error('Request blocked: open the deployed app URL and retry from there.');
      }
      if (response.status === 403 && data?.code === 'local_only') {
        throw new Error('Proxy pool access was blocked for this origin.');
      }
      throw new Error(data?.error || `Proxy switch failed (HTTP ${response.status}).`);
    }
    const result = screen ? data?.screenCycle : data?.cycle;
    if (!result || result.ok !== true) {
      throw new Error(result?.error || 'No working free proxies were verified.');
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}

function scheduleRetry(message) {
  failures.value += 1;
  phase.value = 'retrying';
  detail.value = message;
  pushLog(`Proxy switch failed: ${message}`, 'error');

  const delayMs = Math.min(120000, retrySeconds.value * 1000 * Math.min(4, failures.value));
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    if (!enabled.value || running) return;
    startCycle('retry');
  }, delayMs);
}

async function startCycle(trigger = 'ended') {
  if (!enabled.value || running) return;
  clearTimeout(retryTimer);
  retryTimer = null;

  const target = storeRef?.videos || [];
  if (target.length !== 1) {
    evaluateTarget();
    return;
  }

  running = true;
  playerWaitSince = 0;
  phase.value = 'cycling';
  detail.value = `Verifying ${proxyCount.value} fresh proxies and switching ${getScreenNumber() ? `screen ${getScreenNumber()}'s` : ''} exit…`;
  if (trigger === 'ended') {
    pushLog('Video ended — fetching fresh verified proxies…');
  } else if (trigger === 'stalled') {
    pushLog('Playback stalled — rotating proxy and replaying…');
  } else {
    pushLog('Retrying proxy switch…');
  }

  try {
    const result = await callCycle();
    cycles.value += 1;
    failures.value = 0;
    lastCycleAt.value = Date.now();
    lastResult.value = {
      ok: true,
      verified: result.verified,
      tested: result.tested,
      elapsedMs: result.elapsedMs,
      exitIp: result.exitIp || null,
      exitPlace: result.exitPlace || null,
      activeTitle: result.activeTitle || null,
      previousExitIp: result.previousExitIp || null,
      at: lastCycleAt.value,
    };
    pushLog(
      `Switched to ${result.activeTitle || 'new proxy'} — exit ${result.exitIp || 'unknown'}`
      + `${result.exitPlace ? ` (${result.exitPlace})` : ''} · ${result.verified} verified in ${(result.elapsedMs / 1000).toFixed(1)}s`,
    );
    awaitingReplay = true;
    awaitingReplaySince = Date.now();
    playerWaitSince = 0;
    phase.value = 'waiting';
    detail.value = `Replaying through ${result.activeTitle || 'new proxy'} · exit ${result.exitIp || 'unknown'}`;
    loopEpoch.value += 1; // remounts the player iframe so it loads through the new route
    // On the main wall the server background workers are the playback
    // authority: keep their config (video/screens/counts) aligned when the
    // operator starts or reconfigures loop mode from this tab.
    if (!getScreenNumber() && storeRef) {
      syncBackgroundForStore(storeRef, { enabled: true, proxyCount: proxyCount.value, retrySeconds: retrySeconds.value })
        .catch(() => {});
    }
  } catch (err) {
    const message = err?.message || String(err);
    const failed = {
      ok: false,
      error: message,
      at: Date.now(),
    };
    lastResult.value = failed;
    scheduleRetry(message);
  } finally {
    running = false;
  }
}

function onEnded(source) {
  if (!enabled.value) return;
  // The server's background worker owns proxy rotation for this screen. A
  // client mirroring it must not run a second cycle, otherwise a viewer tab
  // would rotate the proxy twice per end.
  if (isCurrentViewManaged()) return;
  if (phase.value !== 'waiting') return;
  if (awaitingReplay) return;
  if (!evaluateTarget()) return;
  pushLog(`Video ended (${source}).`);
  startCycle('ended');
}

function youtubeOrigin() {
  return 'https://www.youtube.com';
}

function sendListening(iframe) {
  const win = iframe?.contentWindow;
  if (!win) return;
  const id = 'multiwatch-loop';
  const post = (payload) => {
    try {
      win.postMessage(JSON.stringify(payload), youtubeOrigin());
    } catch { /* iframe navigating */ }
  };
  post({ event: 'listening', id, channel: 'widget' });
}

function handleMessage(event) {
  if (!enabled.value) return;
  if (currentIframe && event.source !== currentIframe.contentWindow) return;
  if (!currentIframe) return;

  let data = event.data;
  if (typeof data === 'string') {
    try {
      data = JSON.parse(data);
    } catch {
      return;
    }
  }
  if (!data || typeof data !== 'object') return;

  // Any message from the player proves the listener is received; if YouTube
  // never says hello, sendListening is retried by the attach tick.
  frameHeard = true;
  lastEventAt = Date.now();

  let state = null;
  if (data.event === 'onStateChange' && Number.isFinite(data.info)) state = data.info;
  else if (data.event === 'infoDelivery' && data.info && Number.isFinite(data.info.playerState)) {
    state = data.info.playerState;
  }
  if (data.event === 'infoDelivery' && data.info && typeof data.info === 'object') {
    const next = { ...playerInfo.value, at: Date.now() };
    const cur = Number(data.info.currentTime);
    const dur = Number(data.info.duration);
    if (Number.isFinite(cur) && cur >= 0) {
      next.currentTime = cur;
      // Track real forward progress; a remount/seek backwards also counts as
      // movement so the stall watchdog restarts its timer.
      if (cur > lastProgressTime + 0.25 || cur < lastProgressTime - 1) {
        lastProgressTime = cur;
        lastProgressAt = Date.now();
      }
    }
    if (Number.isFinite(dur) && dur >= 0) next.duration = dur;
    if (state !== null) next.playerState = state;
    playerInfo.value = next;
  } else if (state !== null) {
    playerInfo.value = { ...playerInfo.value, playerState: state, at: Date.now() };
  }
  if (state === null) return;

  if (state === 1 || state === 3) {
    if (state === 1) {
      seenPlaying = true;
      playerWaitSince = 0;
    }
    if (awaitingReplay && state === 1) {
      awaitingReplay = false;
      awaitingReplaySince = 0;
      detail.value = 'Playing — waiting for the video to end…';
    }
    return;
  }
  if (state === 0) {
    // Only trust an ended state after this iframe actually played, so the
    // initial unstarted state of a freshly loaded player cannot trigger it.
    if (!seenPlaying) return;
    seenPlaying = false;
    onEnded('state 0');
  }
}

function tickAttach() {
  if (!enabled.value) return;
  if (!evaluateTarget()) return;

  const iframe = document.querySelector('.video-panel__iframe');
  if (iframe !== currentIframe) {
    currentIframe = iframe || null;
    frameKey = '';
    frameHeard = false;
    seenPlaying = false;
    lastProgressTime = -1;
    lastProgressAt = Date.now();
    playerInfo.value = { currentTime: 0, duration: 0, playerState: null, at: Date.now() };
    if (iframe) {
      iframe.addEventListener('load', () => {
        if (iframe === currentIframe && enabled.value) {
          frameHeard = false;
          sendListening(iframe);
        }
      }, { passive: true });
    }
  }
  if (!currentIframe) return;

  const key = `${loopEpoch.value}|${currentIframe.src}`;
  if (key !== frameKey) {
    frameKey = key;
    frameHeard = false;
    seenPlaying = false;
    lastProgressTime = -1;
    lastProgressAt = Date.now();
    // Keep awaitingReplay set across a loop-mode remount so handleMessage can
    // clear it when the new player starts, or the watchdog below can retry.
    playerInfo.value = { currentTime: 0, duration: 0, playerState: null, at: Date.now() };
    sendListening(currentIframe);
    return;
  }

  if (awaitingReplay && awaitingReplaySince && Date.now() - awaitingReplaySince > REPLAY_START_TIMEOUT_MS) {
    awaitingReplay = false;
    awaitingReplaySince = 0;
    scheduleRetry('Replay through the new proxy did not start within 30s.');
  } else if (!seenPlaying && !awaitingReplay && phase.value === 'waiting'
    && playerWaitSince && Date.now() - playerWaitSince > INITIAL_START_TIMEOUT_MS) {
    playerWaitSince = 0;
    scheduleRetry('The video did not start through the current proxy within 30s.');
  } else if (seenPlaying && !awaitingReplay && phase.value === 'waiting'
    && playerInfo.value.playerState !== 0
    && Date.now() - lastProgressAt > STALL_TIMEOUT_MS) {
    // The player was running but stopped advancing (dead proxy, stalled
    // stream, or a YouTube error state). Rotate the proxy and remount.
    lastProgressAt = Date.now();
    pushLog('Playback stalled — rotating proxy and replaying.', 'error');
    startCycle('stalled');
  }

  // If the iframe never acknowledges (e.g. the postMessage was sent while the
  // player was still booting), re-send the listen handshake every 2 seconds.
  if (!frameHeard && Date.now() - lastEventAt > 2000) {
    lastEventAt = Date.now();
    sendListening(currentIframe);
  }
}

export function initLoopMode(store) {
  if (initialized) return;
  initialized = true;
  storeRef = store;

  // URL overrides (for VPS launch links) win over saved config. In a
  // `?screen=N` window the URL is authoritative: don't overwrite the shared
  // localStorage config from a dedicated screen window.
  const screenWindow = getScreenNumber() !== null;
  const overrides = readUrlOverrides();
  if (overrides.enabled !== undefined) enabled.value = overrides.enabled;
  if (overrides.proxyCount !== undefined) proxyCount.value = overrides.proxyCount;
  if (overrides.retrySeconds !== undefined) retrySeconds.value = overrides.retrySeconds;
  // URL overrides may have just enabled loop mode; arm the initial-start
  // watchdog after applying them (localStorage may still say loop is off).
  playerWaitSince = enabled.value ? Date.now() : 0;
  lastProgressTime = -1;
  lastProgressAt = Date.now();
  if (!screenWindow) {
    persistConfig({ enabled: enabled.value, proxyCount: proxyCount.value, retrySeconds: retrySeconds.value });
  }

  watch([enabled, proxyCount, retrySeconds], () => {
    if (screenWindow) return;
    persistConfig({ enabled: enabled.value, proxyCount: proxyCount.value, retrySeconds: retrySeconds.value });
  });

  if (typeof window !== 'undefined' && !messageBound) {
    window.addEventListener('message', handleMessage);
    messageBound = true;
  }

  watch(() => store.videos.length, () => {
    if (!enabled.value) return;
    evaluateTarget();
  });

  attachTimer = setInterval(tickAttach, 500);
  tickAttach();

  if (enabled.value) {
    pushLog(`Loop mode armed — ${proxyCount.value} proxies per cycle, retry every ${retrySeconds.value}s.`);
    if (!evaluateTarget()) pushLog(detail.value, 'error');
  }
}

export function teardownLoopMode() {
  if (attachTimer) clearInterval(attachTimer);
  attachTimer = null;
  awaitingReplay = false;
  awaitingReplaySince = 0;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  if (typeof window !== 'undefined' && messageBound) {
    window.removeEventListener('message', handleMessage);
    messageBound = false;
  }
  initialized = false;
}

export function setLoopEnabled(value) {
  const next = !!value;
  if (enabled.value === next) return;
  enabled.value = next;
  clearTimeout(retryTimer);
  retryTimer = null;
  if (next) {
    failures.value = 0;
    playerWaitSince = Date.now();
    phase.value = 'idle';
    detail.value = 'Waiting for the video to end…';
    pushLog(`Loop mode enabled — ${proxyCount.value} proxies per cycle.`);
    evaluateTarget();
  } else {
    phase.value = 'idle';
    detail.value = 'Loop mode is off.';
    awaitingReplay = false;
    awaitingReplaySince = 0;
    pushLog('Loop mode disabled.');
  }
}

export function setLoopProxyCount(value) {
  proxyCount.value = clampInt(value, 1, 25, 15);
}

export function setLoopRetrySeconds(value) {
  retrySeconds.value = clampInt(value, 5, 600, 15);
}

export function useLoopMode() {
  const isEnabled = computed(() => enabled.value);
  const running = computed(() => phase.value === 'cycling' || phase.value === 'retrying');
  const statusLabel = computed(() => {
    if (!enabled.value) return 'Loop off';
    if (phase.value === 'cycling') return `Switching ${proxyCount.value} proxies…`;
    if (phase.value === 'retrying') return 'Retrying proxy switch…';
    if (phase.value === 'unsupported') return 'Loop unsupported';
    return 'Loop waiting for end';
  });

  return {
    enabled,
    proxyCount,
    retrySeconds,
    phase,
    detail,
    loopEpoch,
    cycles,
    failures,
    lastCycleAt,
    lastResult,
    log,
    playerInfo,
    isEnabled,
    running,
    statusLabel,
    init: initLoopMode,
    teardown: teardownLoopMode,
    setEnabled: setLoopEnabled,
    setProxyCount: setLoopProxyCount,
    setRetrySeconds: setLoopRetrySeconds,
    startCycle: () => startCycle('manual'),
  };
}
